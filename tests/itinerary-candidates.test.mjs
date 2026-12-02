import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const root = new URL("../", import.meta.url);
const mocks = {};
globalThis.sidequestFixtures = mocks;
const stubs = {
  "server-only": "",
  "@/lib/sidequest/wikimedia-cover": "export const lookupSideQuestPhoto = (...args) => globalThis.sidequestFixtures.lookupCover(...args);",
  "@/lib/supabase-server": "export const createClient = async () => globalThis.sidequestFixtures.session();",
  "@supabase/supabase-js": "export const createClient = (...args) => globalThis.sidequestFixtures.privileged(...args);",
  "@google/genai": "export class GoogleGenAI { constructor(options) { globalThis.sidequestFixtures.geminiOptions = options; this.models = { generateContent: (...args) => globalThis.sidequestFixtures.generate(...args) }; } }",
  "next/server": "export const NextResponse = Response;",
};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (Object.hasOwn(stubs, specifier)) {
      return { url: "data:text/javascript," + encodeURIComponent(stubs[specifier]), shortCircuit: true };
    }
    if (specifier.startsWith("@/")) return next(new URL(specifier.slice(2) + ".ts", root).href, context);
    if (specifier.startsWith(".") && context.parentURL?.endsWith(".ts")) return next(specifier + ".ts", context);
    return next(specifier, context);
  },
});
const { POST: generate } = await import("../app/api/sidequest/candidates/route.ts");
const { POST: save } = await import("../app/api/sidequest/candidates/save/route.ts");
const { POST: legacy } = await import("../app/api/sidequest/generate/route.ts");
const { POST: savePhoto } = await import("../app/api/sidequest/photo/save/route.ts");
const { POST: publish } = await import("../app/api/sidequest/publish/route.ts");
const { POST: vote } = await import("../app/api/sidequest/vote/route.ts");
const { executeOrderedCandidates } = await import("../lib/itinerary/configuration.ts");
hooks.deregister();

const outing = "Find a walk in NYC for 45 minutes under $20";
const actor = "fixture-user";
const photo = {
  place: "Old Pier", url: "https://upload.wikimedia.org/example.jpg", credit: "Photographer",
  license: "CC BY-SA 4.0", sourceUrl: "https://commons.wikimedia.org/wiki/File:Example.jpg",
};
const stopsFor = (slot) => ["Old Pier", "Brick Garden"].map((place, index) => ({
  place: place + " " + slot, neighborhood: "Test Village",
  activity: "Look for historic details along the path and take a few photographs of the surrounding area.",
  durationMinutes: 15, estimatedCostUsd: 0, walkMinutesToNext: index ? 0 : 5,
}));
const itinerary = (slot = 1) => ({ title: "Test walk " + slot, tagline: "Walk the water", stops: stopsFor(slot) });

function post(handler, body) {
  return handler(new Request("http://localhost/test", { method: "POST", body: JSON.stringify(body) }));
}

const env = {
  SIDEQUEST_CONSUMER_CANDIDATES: "1",
  NEXT_PUBLIC_SUPABASE_URL: "https://fixture.invalid",
  SUPABASE_SECRET_KEY: "fixture",
  SUPABASE_SERVICE_ROLE_KEY: "fixture",
  GEMINI_API_KEY: "fixture",
};
const originalEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));

function fixture(styles = ["Hidden Gems"]) {
  Object.assign(process.env, env);
  const calls = [];
  const saved = new Map();
  const preexisting = { id: "historical-row", user_id: "other-user", is_published: true, generated_guide: "Old guide" };
  const rows = {
    sidequests: [structuredClone(preexisting)],
    sidequest_generation_prompts: [],
    sidequest_votes: [],
    generation_requests: [], prompt_chain_runs: [], prompt_chain_step_runs: [],
    llm_responses: [], generated_outputs: [],
  };
  let id = 0;
  const nextId = () => "12345678-aaaa-bbbb-cccc-" + String(++id).padStart(12, "0");
  const mix = { id: "fixture-mix", slug: "fixture-active", version: 4 };
  const entries = [...new Set(styles)].map((name, index) => ({
    style_id: "style-" + index, chain_id: "chain-" + index,
    itinerary_count: styles.filter((style) => style === name).length,
    style: { slug: name.toLowerCase().replaceAll(/[^a-z]+/g, "-"), archived_at: null },
  }));
  const slots = styles.map((name, index) => {
    const entry = entries.find((row) => row.style.slug === name.toLowerCase().replaceAll(/[^a-z]+/g, "-"));
    return { position: index + 1, chain_id: entry.chain_id, chain: { slug: "itinerary-style-" + entry.style_id, name, version: 7 } };
  });
  const steps = (chain) => [
    ["Generate itinerary draft", "llm", "fixture-draft", "text", "json"],
    ["Review and refine itinerary", "llm", "fixture-review", "text", "json"],
    ["Parse and validate itinerary", "code", null, "text", "json"],
    ["Format draft", "code", null, "json", "text"],
  ].map(([name, kind, model, input, output], index) => ({
    id: chain + "-step-" + index, position: index + 1, name, kind, model_identifier: model,
    provider_key: model ? "google" : null, configured_temperature: model ? 0.4 : null,
    input_type: input, output_type: output,
    system_prompt_template: model ? name + " in {{style_name}}" : null,
    user_prompt_template: model ? name + ": {{user_request}} {{constraints}}" + (index === 1 ? " Draft: {{draft_response}}" : "") : null,
  }));
  const configs = {
    active_prompt_chain_mix: { mix_id: mix.id, revision: 9 },
    prompt_chain_mixes: mix,
    prompt_chain_mix_slots: slots,
    itinerary_mix_entries: entries,
    prompt_chain_steps: (filters) => steps(filters.chain_id),
    llm_models: ["fixture-draft", "fixture-review"].map((model) => ({
      id: model + "-id", provider_model_id: model,
      supports_temperature: true, provider: { provider_key: "google" },
    })),
  };
  const db = {
    from(table) {
      const query = { table, filters: {}, action: "read" };
      calls.push(query);
      const builder = {
        select() { return this; }, single() { this.one = true; return this; }, maybeSingle() { return this.single(); },
        order() { return this; }, limit(count) { query.limit = count; return this; }, overrideTypes() { return this; }, abortSignal() { return this; },
        eq(key, val) { query.filters[key] = val; return this; },
        is(key, val) { return this.eq(key, val); },
        in(key, val) { query.filters[key] = val; return this; },
        insert(data) { Object.assign(query, { action: "insert", data }); return this; },
        update(data) { Object.assign(query, { action: "update", data }); return this; },
        upsert(data) { Object.assign(query, { action: "upsert", data }); return this; },
        then(resolve) {
          let data = configs[table];
          if (typeof data === "function") data = data(query.filters);
          if (Array.isArray(data) && query.limit !== undefined) data = data.slice(0, query.limit);
          const records = rows[table];
          if (query.action === "insert" || query.action === "upsert") {
            data = { id: nextId(), status: "running", photo: null, ...query.data };
            records.push(data);
          } else if (table === "generated_outputs") {
            const output = records.find((row) => row.id === query.filters.id);
            const run = rows.prompt_chain_runs.find((row) => row.id === output?.chain_run_id);
            const request = rows.generation_requests.find((row) => row.id === run?.request_id);
            if (request && run.status === query.filters["run.status"] &&
                request.requester_id === query.filters["run.request.requester_id"] &&
                request.request_constraints.mode === query.filters["run.request.request_constraints->>mode"] &&
                query.filters["run.request.status"].includes(request.status)) {
              data = { itinerary: output.itinerary, sidequest_id: output.sidequest_id, run: { request } };
            }
          } else if (records) {
            const matches = records.filter((row) => Object.entries(query.filters).every(([key, val]) => row[key] === val));
            if (query.action === "update") matches.forEach((row) => Object.assign(row, query.data));
            data = this.one ? matches[0] : matches;
          }
          return resolve({ data: data ?? null, error: null });
        },
      };
      return builder;
    },
    rpc(name, data) {
      calls.push({ name, data });
      return {
        abortSignal() { return this; }, single() { return this; }, overrideTypes() { return this; },
        then(resolve) {
          const output = rows.generated_outputs.find((row) => row.id === data.candidate_id);
          const run = rows.prompt_chain_runs.find((row) => row.id === output?.chain_run_id);
          const request = rows.generation_requests.find((row) => row.id === run?.request_id);
          if (request?.requester_id !== data.actor_id) return resolve({ data: null, error: { code: "P0002" } });
          if (!saved.has(output.id)) {
            const row = {
              id: nextId(), user_id: data.actor_id, title: data.edited_title,
              generated_guide: data.edited_guide, is_published: false, photo: data.cover_photo,
            };
            saved.set(output.id, row);
            output.sidequest_id = row.id;
            rows.sidequests.push(row);
          }
          const row = saved.get(output.id);
          return resolve({ data: { ...row, sidequest_id: row.id, guide: row.generated_guide }, error: null });
        },
      };
    },
  };
  mocks.user = actor;
  mocks.lookupCover = async () => photo;
  mocks.session = () => ({ ...db, auth: { getUser: async () => ({ data: { user: mocks.user ? { id: mocks.user } : null } }) } });
  mocks.privileged = () => {
    calls.push({ action: "create-privileged" });
    return db;
  };
  const conversations = [];
  mocks.generate = async (params) => {
    conversations.push(params);
    const slot = Number(params.contents.match(/Candidate slot (\d)/)?.[1] ??
      params.contents.match(/"title":"Test walk (\d)/)?.[1] ?? 1);
    return { text: JSON.stringify(itinerary(slot)) };
  };
  return { db, calls, conversations, rows, configs, preexisting };
}

test.after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  delete globalThis.sidequestFixtures;
});

test("default-off and signed-out requests never access privileged configuration", async () => {
  const { calls } = fixture();
  delete process.env.SIDEQUEST_CONSUMER_CANDIDATES;
  assert.equal((await post(generate, { request: outing })).status, 404);
  assert.equal((await post(save, {})).status, 404);
  process.env.SIDEQUEST_CONSUMER_CANDIDATES = "1";
  mocks.user = null;
  assert.equal((await post(generate, { request: outing })).status, 401);
  assert.equal((await post(save, {})).status, 401);
  assert.deepEqual(calls, []);
});

test("missing Supabase server configuration returns 503 before accessing the mix", async () => {
  const { calls, conversations } = fixture();
  delete process.env.SUPABASE_SECRET_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  const response = await post(generate, { request: outing });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "Itinerary generation is missing server configuration." });
  assert.deepEqual(calls, []);
  assert.deepEqual(conversations, []);
});

test("client mix IDs and invalid stored configurations never call Gemini or create traces", async () => {
  const { calls, rows, conversations, configs } = fixture();
  assert.equal((await post(generate, { request: outing, mixId: "other-mix" })).status, 400);
  assert.equal(calls.some((call) => call.table), false);
  const valid = configs.prompt_chain_steps;
  configs.prompt_chain_steps = (filters) => valid(filters).map((step, i) =>
    i === 1 ? { ...step, user_prompt_template: "missing the draft, {{user_request}} {{constraints}}" } : step);
  assert.equal((await post(generate, { request: outing })).status, 503);
  assert.equal(rows.generation_requests.length, 0);
  assert.equal(conversations.length, 0);
  const oversized = fixture(Array(8).fill("Food & Coffee"));
  assert.equal((await post(generate, { request: outing })).status, 503);
  assert.equal(oversized.conversations.length, 0);
  assert.equal(oversized.rows.generation_requests.length, 0);
});

const sevenStyles = [
  "Food & Coffee", "Food & Coffee", "Arts & Culture", "Parks & Outdoors",
  "Hidden Gems", "Budget-Friendly Adventures", "Shopping & Markets",
];

for (const styles of [
  ["Food & Coffee"], ["Hidden Gems", "Hidden Gems"], ["Food & Coffee", "Shopping & Markets"],
  ["Budget-Friendly Adventures", "Arts & Culture", "Parks & Outdoors"],
  sevenStyles.slice(0, 4), sevenStyles.slice(0, 5), sevenStyles,
]) {
  test("runs pinned configured slots for " + styles.join(", "), async () => {
    const { rows, conversations, calls, preexisting } = fixture(styles);
    const response = await post(generate, { request: outing });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.status, "succeeded");
    assert.deepEqual(result.candidates.map((candidate) => candidate.style.name), styles);
    assert.deepEqual(result.candidates.map((candidate) => candidate.slot), styles.map((_, index) => index + 1));
    assert.equal(new Set(result.candidates.map((candidate) => candidate.outputId)).size, styles.length);
    assert.equal(new Set(result.candidates.map((candidate) => candidate.draft.guide)).size, styles.length);
    assert.ok(result.candidates.every((candidate) => candidate.chainVersion === 7 && !("prompt" in candidate.draft)));
    assert.equal(calls.filter((call) => call.table === "active_prompt_chain_mix").length, 1);
    assert.equal(rows.generation_requests[0].request_constraints.mixRevision, 9);
    assert.equal(rows.generation_requests[0].requester_id, actor);
    assert.equal(rows.prompt_chain_runs.length, styles.length);
    assert.equal(rows.prompt_chain_step_runs.length, styles.length * 4);
    assert.equal(rows.llm_responses.length, styles.length * 2);
    assert.equal(rows.generated_outputs.length, styles.length);
    for (const [index, run] of rows.prompt_chain_runs.entries()) {
      assert.equal(run.mix_position, index + 1);
      assert.equal(rows.llm_responses.filter((attempt) => attempt.chain_run_id === run.id).length, 2);
    }
    assert.equal(mocks.geminiOptions.httpOptions.retryOptions.attempts, 1);
    for (const [index, style] of styles.entries()) {
      const draft = conversations.find((call) => call.contents.includes("Candidate slot " + (index + 1)));
      const review = conversations.find((call) => call.contents.endsWith(JSON.stringify(itinerary(index + 1))));
      assert.equal(draft.model, "fixture-draft");
      assert.equal(review.model, "fixture-review");
      assert.match(draft.config.systemInstruction, new RegExp(style));
      for (const call of [draft, review]) {
        assert.match(call.config.systemInstruction, /tagline of one to six words/);
        assert.match(call.config.systemInstruction, /activity description of 12 to 25 words/);
        assert.match(call.config.systemInstruction, /at or below 45 minutes/);
        assert.match(call.config.systemInstruction, /spending below \$20/);
      }
      assert.ok(review.contents.includes(outing));
      assert.equal(review.config.temperature, 0.4);
      assert.match(result.candidates[index].draft.guide, /35 min · ~\$0 estimated\n\n1\. Old Pier/);
    }
    assert.deepEqual(rows.sidequests, [preexisting]);
    assert.deepEqual(rows.sidequest_generation_prompts, []);
  });
}

test("reads the pointer again on the next request and uses the newly pinned mix", async () => {
  const { calls, configs, rows } = fixture(sevenStyles.slice(0, 4));
  assert.equal((await (await post(generate, { request: outing })).json()).mix.version, 4);
  configs.active_prompt_chain_mix = { mix_id: "next-mix", revision: 10 };
  configs.prompt_chain_mixes = { id: "next-mix", slug: "fixture-active", version: 5 };
  assert.equal((await (await post(generate, { request: outing })).json()).mix.version, 5);
  assert.deepEqual(rows.generation_requests.map((row) => [row.mix_id, row.request_constraints.mixRevision]),
    [["fixture-mix", 9], ["next-mix", 10]]);
  assert.deepEqual(calls.filter((call) => call.table === "prompt_chain_mix_slots").map((call) => call.filters.mix_id),
    ["fixture-mix", "next-mix"]);
});

test("stops starting model calls at the request deadline and returns all slots with explicit outcomes", async (t) => {
  const controller = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms) => ms === 240_000 ? controller.signal : timeout(ms));
  const { rows } = fixture(sevenStyles);
  const generateFixture = mocks.generate;
  mocks.generate = async (params) => {
    if (params.contents.includes("Candidate slot 3")) controller.abort();
    params.config.abortSignal.throwIfAborted();
    return generateFixture(params);
  };
  const { status, candidates } = await (await post(generate, { request: outing })).json();
  assert.equal(status, "partially_succeeded");
  assert.equal(candidates.length, 7);
  assert.deepEqual(candidates.slice(0, 2).map((candidate) => candidate.status), ["succeeded", "succeeded"]);
  assert.ok(candidates.slice(2).every((candidate) => candidate.status === "failed" && /ran out of time/.test(candidate.error)));
  assert.equal(rows.prompt_chain_runs.length, 7);
  assert.equal(rows.llm_responses.filter((attempt) => attempt.status === "accepted").length, 4);
  assert.equal(rows.generated_outputs.length, 2);
});

test("caps concurrent candidate work at two and preserves slot order", async () => {
  let running = 0;
  let peak = 0;
  const slots = await executeOrderedCandidates([1, 2, 3], async (slot) => {
    peak = Math.max(peak, ++running);
    await new Promise((resolve) => setTimeout(resolve, slot === 1 ? 10 : 1));
    running--;
    return slot;
  });
  assert.equal(peak, 2);
  assert.deepEqual(slots, [1, 2, 3]);
});

test("records real invalid output, strict-budget, duration and provider failures with bounded attempts", async () => {
  const { rows } = fixture(["Hidden Gems", "Food & Coffee"]);
  let draftAttempts = 0;
  let reviewAttempts = 0;
  mocks.generate = async (params) => {
    if (params.contents.includes("Candidate slot 2")) throw { status: 503 };
    if (params.model === "fixture-draft") {
      return { text: ++draftAttempts === 1 ? "{" : JSON.stringify(itinerary()) };
    }
    assert.ok(params.contents.includes(JSON.stringify(itinerary())));
    const refined = itinerary();
    reviewAttempts++;
    if (reviewAttempts === 1) refined.stops[0].estimatedCostUsd = 20;
    if (reviewAttempts === 2) refined.stops[0].durationMinutes = 41;
    return { text: JSON.stringify(refined) };
  };
  const result = await (await post(generate, { request: outing })).json();
  assert.equal(result.status, "partially_succeeded");
  assert.deepEqual(result.candidates.map((candidate) => candidate.status), ["succeeded", "failed"]);
  assert.equal(rows.generated_outputs.length, 1);
  assert.equal(rows.llm_responses.filter((response) => response.status === "provider_error").length, 1);
  assert.equal(rows.llm_responses.filter((response) => response.status === "parse_error").length, 1);
  assert.equal(rows.llm_responses.filter((response) => response.status === "validation_error").length, 2);
  assert.equal(reviewAttempts, 3);
  assert.equal(draftAttempts, 2);
  assert.equal(rows.generation_requests[0].status, "partially_succeeded");
});

test("all rejected drafts end in a failed envelope without outputs", async () => {
  const { rows } = fixture();
  mocks.generate = async () => ({ text: "{}" });
  const response = await post(generate, { request: outing });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, "failed");
  assert.equal(rows.llm_responses.length, 3);
  assert.equal(rows.generated_outputs.length, 0);
  assert.equal(rows.prompt_chain_runs[0].status, "failed");
});

test("selected-output save checks ownership and valid edits, then reuses the saved ID for photo, publish and vote", async () => {
  const { rows, calls, preexisting } = fixture(sevenStyles);
  const { candidates } = await (await post(generate, { request: outing })).json();
  const choice = candidates[6];
  const input = { outputId: choice.outputId, title: "My edited outing", guide: choice.draft.guide.replace("Walk the water", "A waterfront outing") };
  mocks.user = "another-user";
  assert.equal((await post(save, input)).status, 404);
  assert.equal(calls.some((call) => call.name === "save_consumer_sidequest_candidate_with_cover"), false);
  mocks.user = actor;
  assert.equal((await post(save, { ...input, guide: input.guide.replace("35 min", "5 min") })).status, 422);
  mocks.lookupCover = async () => null;
  assert.equal((await post(save, input)).status, 422);
  assert.equal(calls.some((call) => call.name === "save_consumer_sidequest_candidate_with_cover"), false);
  assert.deepEqual(rows.sidequests, [preexisting]);
  mocks.lookupCover = async (_place, _signal, requireCredit) => {
    assert.equal(requireCredit, true);
    return photo;
  };
  const first = await post(save, input);
  mocks.lookupCover = async () => assert.fail("Retry should use the stored cover");
  const retry = await post(save, input);
  assert.equal(first.status, 200);
  assert.equal(retry.status, 200);
  const { sidequest, photo: savedPhoto } = await first.json();
  assert.deepEqual(savedPhoto, photo);
  assert.deepEqual((await retry.json()).sidequest, sidequest);
  assert.notEqual(sidequest.id, choice.outputId);
  assert.equal(sidequest.title, input.title);
  assert.equal(sidequest.guide, input.guide);
  assert.equal(rows.sidequests.length, 2);
  assert.equal(rows.sidequests[1].is_published, false);
  assert.deepEqual(calls.filter((call) => call.name).map((call) => call.data.candidate_id), [choice.outputId, choice.outputId]);
  assert.equal((await post(savePhoto, { sidequestId: sidequest.id, photo })).status, 409);
  assert.deepEqual((await (await post(save, input)).json()).photo, photo);
  assert.equal((await post(vote, { sidequestId: sidequest.id, vote: 1 })).status, 404);
  assert.equal((await post(publish, { sidequestId: sidequest.id })).status, 200);
  assert.deepEqual(rows.sidequests[1].photo, photo);
  assert.equal((await post(publish, { sidequestId: sidequest.id })).status, 404);
  assert.deepEqual(rows.sidequests[1].photo, photo);
  assert.equal((await post(vote, { sidequestId: sidequest.id, vote: 1 })).status, 200);
  assert.equal(rows.sidequest_votes[0].sidequest_id, sidequest.id);
  assert.deepEqual(rows.sidequests[0], preexisting);
});

test("legacy route still calls Gemini once on success and auto-saves the old response shape", async () => {
  const { rows, conversations } = fixture();
  delete process.env.SIDEQUEST_CONSUMER_CANDIDATES;
  const response = await post(legacy, { request: outing });
  assert.equal(response.status, 200);
  const { sidequest } = await response.json();
  assert.deepEqual(Object.keys(sidequest), ["id", "title", "guide", "photoPlace", "photoPlaces", "eventIds"]);
  assert.equal(conversations.length, 1);
  assert.equal(conversations[0].model, "gemini-3.5-flash-lite");
  assert.equal(rows.sidequests[1].id, sidequest.id);
  assert.equal(rows.sidequests[1].is_published, false);
  assert.equal(rows.sidequest_generation_prompts[0].sidequest_id, sidequest.id);
  assert.equal(rows.generation_requests.length, 0);
});
