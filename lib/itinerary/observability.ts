import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

type Fields = Record<string, unknown>;
type EventTable =
  | "generation_requests"
  | "prompt_chain_runs"
  | "prompt_chain_step_runs"
  | "llm_responses";
export type TraceEvent = { table: EventTable; id: string; startedAtMs: number; startedAtMonotonic: number };
type DatabaseResult<T> = { data: T | null; error: { code?: string } | null };
export class GenerationObservability {
  incomplete = false;
  private openEvents = new Set<TraceEvent>();
  private admin: SupabaseClient;

  constructor(admin: SupabaseClient) {
    this.admin = admin;
  }

  private report(operation: string, code?: string) {
    this.incomplete = true;
    // PostgREST errors can contain payloads, including complete prompts.
    console.error("SideQuest observability incomplete", { operation, code });
  }

  private async record<T>(
    operation: string,
    query: () => PromiseLike<DatabaseResult<T>>
  ): Promise<T | null> {
    try {
      const { data, error } = await query();
      if (error || data === null) {
        this.report(operation, error?.code);
        return null;
      }
      return data;
    } catch {
      this.report(operation);
      return null;
    }
  }

  async start(table: EventTable, fields: Fields): Promise<TraceEvent | null> {
    // Keep the start and finish on one clock. The database clock can be ahead
    // of the app clock, especially for fast local steps such as formatting.
    const startedAtMs = Date.now();
    const startedAtMonotonic = performance.now();
    const row = await this.record(`start ${table}`, () =>
      this.admin.from(table).insert({ ...fields, started_at: new Date(startedAtMs).toISOString() }).select("id")
        .abortSignal(AbortSignal.timeout(2500)).single()
        .overrideTypes<{ id: string }, { merge: false }>()
    );
    if (!row) return null;
    const event = { table, id: row.id, startedAtMs, startedAtMonotonic };
    this.openEvents.add(event);
    return event;
  }

  async finish(event: TraceEvent | null | undefined, status: string, fields: Fields = {}) {
    if (!event) return false;
    const elapsedMs = Math.floor(performance.now() - event.startedAtMonotonic);
    const finishedAt = new Date(event.startedAtMs + elapsedMs).toISOString();
    const row = await this.record(`finish ${event.table}`, () =>
      this.admin.from(event.table)
        .update({ ...fields, status, finished_at: finishedAt })
        .eq("id", event.id).eq("status", "running").select("id")
        .abortSignal(AbortSignal.timeout(2500)).single()
    );
    if (row) this.openEvents.delete(event);
    return row !== null;
  }

  async failOpen(error: { error_code: string; error_message: string }) {
    for (const event of Array.from(this.openEvents).reverse()) {
      await this.finish(event, event.table === "llm_responses" ? "interrupted" : "failed", error);
    }
  }

  async saveOutput(fields: Fields): Promise<string | null> {
    const row = await this.record("insert generated output", () =>
      this.admin.from("generated_outputs").insert(fields).select("id")
        .abortSignal(AbortSignal.timeout(2500)).single()
        .overrideTypes<{ id: string }, { merge: false }>()
    );
    return row?.id ?? null;
  }

}
