import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

const token = /\{\{([^{}]+)\}\}/g;
const MAX_CANDIDATES = 7;
export type ModelStep = { id: string; model: string; modelId: string; system: string; user: string; temperature: number | null };
export type ConfiguredSlot = {
  mixId: string; position: number; chainId: string; chainVersion: number;
  style: { id: string; slug: string; name: string };
  steps: { generate: string; validate: string; format: string };
  reviewStep: string;
  draft: ModelStep; review: ModelStep;
};

type StoredStep = {
  id: string; position: number; name: string; kind: string; provider_key: string | null;
  model_identifier: string | null; system_prompt_template: string | null; user_prompt_template: string | null;
  input_type: string; output_type: string; configured_temperature: number | null;
};

const expectedSteps = [
  ["Generate itinerary draft", "llm", "text", "json"],
  ["Review and refine itinerary", "llm", "text", "json"],
  ["Parse and validate itinerary", "code", "text", "json"],
  ["Format draft", "code", "json", "text"],
] as const;

export class InvalidItineraryMix extends Error {}

function invalid(message: string): never {
  throw new InvalidItineraryMix(message);
}

function templates(step: StoredStep, review: boolean) {
  const system = step.system_prompt_template;
  const user = step.user_prompt_template;
  if (!system?.trim() || !user?.trim()) return invalid("Both stored prompts are required for each LLM step.");
  const allowed = review ? ["user_request", "constraints", "style_name", "draft_response"] : ["user_request", "constraints", "style_name"];
  const userTokens = [...user.matchAll(token)].map((match) => match[1].trim());
  if (userTokens.some((key) => !allowed.includes(key)) || [...system.matchAll(token)].some((match) => match[1].trim() !== "style_name") ||
      !userTokens.includes("user_request") || !userTokens.includes("constraints") || (review && !userTokens.includes("draft_response"))) {
    return invalid("Stored prompts must use supported placeholders and include the request, constraints, and review draft where required.");
  }
  return { system, user };
}

export function renderItineraryPrompt(template: string, values: Record<string, string>) {
  // A callback substitutes tokens once. Tokens or dollar signs inside user data stay literal.
  return template.replace(token, (_, key: string) => values[key.trim()] ?? "");
}

export async function loadActiveItineraryMix(db: SupabaseClient) {
  const deadline = AbortSignal.timeout(5000);
  const { data: active, error: activeError } = await db.from("active_prompt_chain_mix")
    .select("mix_id,revision").eq("singleton", true).abortSignal(deadline).single()
    .overrideTypes<{ mix_id: string; revision: number }, { merge: false }>();
  if (activeError || !active || !Number.isSafeInteger(active.revision) || active.revision < 1) {
    return invalid("The active mix pointer is unavailable.");
  }

  const mixId = active.mix_id;
  const { data: mix, error } = await db.from("prompt_chain_mixes").select("id,slug,version")
    .eq("id", mixId).abortSignal(deadline).single()
    .overrideTypes<{ id: string; slug: string; version: number }, { merge: false }>();
  if (error || !mix || !Number.isInteger(mix.version) || mix.version < 1) {
    return invalid("The active mix revision is unavailable.");
  }

  const [slotsResult, entriesResult] = await Promise.all([
    db.from("prompt_chain_mix_slots").select("position,chain_id,chain:prompt_chains(slug,name,version)")
      .eq("mix_id", mixId).order("position").limit(MAX_CANDIDATES + 1).abortSignal(deadline)
      .overrideTypes<{ position: number; chain_id: string; chain: { slug: string; name: string; version: number } }[], { merge: false }>(),
    db.from("itinerary_mix_entries").select("style_id,chain_id,itinerary_count,style:itinerary_styles(slug,archived_at)")
      .eq("mix_id", mixId).limit(MAX_CANDIDATES + 1).abortSignal(deadline)
      .overrideTypes<{ style_id: string; chain_id: string; itinerary_count: number; style: { slug: string; archived_at: string | null } }[], { merge: false }>(),
  ]);
  if (slotsResult.error || entriesResult.error || !slotsResult.data || !entriesResult.data) throw new Error("Active mix slots could not be read.");
  const slots = slotsResult.data, entries = entriesResult.data;
  if (!slots.length || slots.length > MAX_CANDIDATES) return invalid(`The active mix must contain between 1 and ${MAX_CANDIDATES} candidate slots.`);
  const entriesByChain = new Map(entries.map((entry) => [entry.chain_id, entry]));
  if (entriesByChain.size !== entries.length || new Set(entries.map((entry) => entry.style_id)).size !== entries.length ||
      slots.some((slot, index) => slot.position !== index + 1 || !entriesByChain.has(slot.chain_id)) ||
      entries.some((entry) => !entry.style || entry.style.archived_at || !Number.isInteger(entry.itinerary_count) || entry.itinerary_count < 1 ||
        slots.filter((slot) => slot.chain_id === entry.chain_id).length !== entry.itinerary_count)) {
    return invalid("The mix entries and ordered candidate slots do not agree.");
  }

  const configurations = await Promise.all([...entriesByChain.keys()].map(async (chainId) => {
    const { data, error: stepError } = await db.from("prompt_chain_steps")
      .select("id,position,name,kind,provider_key,model_identifier,system_prompt_template,user_prompt_template,input_type,output_type,configured_temperature")
      .eq("chain_id", chainId).order("position").limit(5).abortSignal(deadline).overrideTypes<StoredStep[], { merge: false }>();
    if (stepError || !data) throw new Error("Pinned steps could not be read.");
    if (data.length !== 4 || data.some((step, index) => {
      const [name, kind, input, output] = expectedSteps[index];
      return step.position !== index + 1 || step.name !== name || step.kind !== kind || step.input_type !== input || step.output_type !== output ||
        (kind === "llm" ? step.provider_key !== "google" || !step.model_identifier
          : Boolean(step.model_identifier || step.provider_key || step.system_prompt_template || step.user_prompt_template || step.configured_temperature !== null));
    })) return invalid("A pinned chain does not use the supported four-step itinerary sequence.");
    return [chainId, data] as const;
  }));
  const modelIdentifiers = [...new Set(configurations.flatMap(([, steps]) => steps.slice(0, 2).map((step) => step.model_identifier!)))];
  const { data: registry, error: registryError } = await db.from("llm_models")
    .select("id,provider_model_id,supports_temperature,provider:llm_providers(provider_key)")
    .in("provider_model_id", modelIdentifiers).abortSignal(deadline)
    .overrideTypes<{ id: string; provider_model_id: string; supports_temperature: boolean | null; provider: { provider_key: string } }[], { merge: false }>();
  if (registryError || !registry) throw new Error("Registered models could not be read.");
  function modelStep(step: StoredStep, review: boolean): ModelStep {
    const model = registry!.find((row) => row.provider?.provider_key === "google" && row.provider_model_id === step.model_identifier);
    if (!model || !step.model_identifier) return invalid("A pinned step uses an unregistered Gemini model.");
    const temperature = step.configured_temperature;
    if (temperature !== null && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2 || !model.supports_temperature)) {
      return invalid("A pinned step has an unsupported temperature.");
    }
    return { id: step.id, model: step.model_identifier, modelId: model.id, temperature, ...templates(step, review) };
  }
  const byChain = new Map(configurations);
  const workflows: ConfiguredSlot[] = slots.map((slot) => {
    const entry = entriesByChain.get(slot.chain_id)!;
    if (!slot.chain || slot.chain.slug !== `itinerary-style-${entry.style_id}` || !Number.isInteger(slot.chain.version) || slot.chain.version < 1) {
      return invalid("A pinned chain is not owned by its recorded itinerary style.");
    }
    const [draft, review, validate, format] = byChain.get(slot.chain_id)!;
    return {
      mixId, position: slot.position, chainId: slot.chain_id, chainVersion: slot.chain.version,
      style: { id: entry.style_id, slug: entry.style.slug, name: slot.chain.name },
      steps: { generate: draft.id, validate: validate.id, format: format.id }, reviewStep: review.id,
      draft: modelStep(draft, false), review: modelStep(review, true),
    };
  });
  return { mix, revision: active.revision, workflows };
}

export async function executeOrderedCandidates<T, U>(slots: T[], execute: (slot: T) => Promise<U>) {
  const results: U[] = [];
  for (let offset = 0; offset < slots.length; offset += 2) {
    results.push(...await Promise.all(slots.slice(offset, offset + 2).map(execute)));
  }
  return results;
}
