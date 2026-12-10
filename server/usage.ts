import { open, stat } from "node:fs/promises";

export type Provider = "claude" | "codex" | "antigravity" | "opencode";

interface Tokens { input: number; cached: number; output: number }

export interface UsageState extends Tokens {
  offset: number;
  /** Per-message or per-step dedup (Claude repeats message usage per block; Antigravity keys by step_index). */
  byMessage: Map<string, Tokens>;
  ttlSeconds?: number;
  lastAt?: number;
}

export function emptyState(): UsageState {
  return { input: 0, cached: 0, output: 0, offset: 0, byMessage: new Map() };
}

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

export function applyLine(state: UsageState, provider: Provider, line: string): void {
  if (!line.trim()) return;
  let entry: any;
  try { entry = JSON.parse(line); } catch { return; }
  if (provider === "codex") {
    const total = entry?.type === "event_msg" && entry.payload?.type === "token_count" ? entry.payload.info?.total_token_usage : undefined;
    if (!total) return;
    state.input = num(total.input_tokens);
    state.cached = num(total.cached_input_tokens);
    state.output = num(total.output_tokens);
    return;
  }
  if (provider === "antigravity") {
    if (entry?.type !== "PLANNER_RESPONSE") return;
    if (typeof entry.input_tokens !== "number" && typeof entry.cache_read_tokens !== "number" && typeof entry.output_tokens !== "number") return;
    const read = num(entry.cache_read_tokens);
    const next = { input: num(entry.input_tokens) + read, cached: read, output: num(entry.output_tokens) };
    const id = entry.step_index != null ? String(entry.step_index) : undefined;
    const prev = id !== undefined ? (state.byMessage.get(id) ?? { input: 0, cached: 0, output: 0 }) : { input: 0, cached: 0, output: 0 };
    if (id !== undefined) state.byMessage.set(id, next);
    state.input += next.input - prev.input;
    state.cached += next.cached - prev.cached;
    state.output += next.output - prev.output;
    return;
  }
  const usage = entry?.type === "assistant" && !entry.isSidechain ? entry.message?.usage : undefined;
  if (!usage) return;
  const read = num(usage.cache_read_input_tokens);
  const written = num(usage.cache_creation_input_tokens);
  const next = { input: num(usage.input_tokens) + read + written, cached: read, output: num(usage.output_tokens) };
  const id = String(entry.message.id ?? entry.uuid);
  const prev = state.byMessage.get(id) ?? { input: 0, cached: 0, output: 0 };
  state.byMessage.set(id, next);
  state.input += next.input - prev.input;
  state.cached += next.cached - prev.cached;
  state.output += next.output - prev.output;
  const at = Date.parse(entry.timestamp);
  if (Number.isFinite(at) && at > (state.lastAt ?? 0)) state.lastAt = at;
  if (written > 0) state.ttlSeconds = num(usage.cache_creation?.ephemeral_1h_input_tokens) > 0 ? 3600 : 300;
}

/** OpenCode keeps session totals in SQLite. Its input leaves out cache reads and writes, and its output leaves out reasoning. */
export async function readOpencode(path: string, sessionIds: string[]): Promise<Tokens | undefined> {
  // Imported here so a runtime without node:sqlite (Node < 22.5) loses only OpenCode.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const query = db.prepare("SELECT tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write FROM session_v2 WHERE id = ?");
    for (const id of sessionIds) {
      const row = query.get(id);
      if (!row) continue;
      const read = num(row.tokens_cache_read);
      return { input: num(row.tokens_input) + read + num(row.tokens_cache_write), cached: read, output: num(row.tokens_output) + num(row.tokens_reasoning) };
    }
    return undefined;
  } finally {
    db.close();
  }
}

const CHUNK_BYTES = 1 << 20;

/** Reads only whole lines appended since the last call; a trailing partial line is read again next time. A shrunk file is read again from the start. */
export async function readAppended(path: string, provider: Provider, state: UsageState): Promise<UsageState> {
  const { size } = await stat(path);
  if (size < state.offset) state = emptyState();
  if (size === state.offset) return state;
  const file = await open(path, "r");
  try {
    let pending = Buffer.alloc(0);
    for (let position = state.offset; position < size;) {
      const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, size - position));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
      if (!bytesRead) break;
      position += bytesRead;
      const data = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
      const end = data.lastIndexOf(0x0a);
      if (end < 0) { pending = data; continue; }
      for (const line of data.toString("utf8", 0, end).split("\n")) applyLine(state, provider, line);
      state.offset += end + 1;
      pending = data.subarray(end + 1);
    }
    return state;
  } finally {
    await file.close();
  }
}
