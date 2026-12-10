import { open, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Provider } from "../shared/cache";

export type { Provider };

export interface Tokens { input: number; cached: number; output: number }

export interface UsageState extends Tokens {
  offset: number;
  /** Per-record dedup: harnesses repeat or rewrite a record under the same id. */
  byMessage: Map<string, Tokens>;
  ttlSeconds?: number;
  lastAt?: number;
}

export function emptyState(): UsageState {
  return { input: 0, cached: 0, output: 0, offset: 0, byMessage: new Map() };
}

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** For harnesses whose input leaves out cache reads and writes. */
const beside = (input: unknown, read: unknown, written: unknown, output: unknown): Tokens =>
  ({ input: num(input) + num(read) + num(written), cached: num(read), output: num(output) });
/** For harnesses whose input already includes them. */
const inside = (input: unknown, read: unknown, output: unknown): Tokens =>
  ({ input: num(input), cached: num(read), output: num(output) });

/** Adds one record. A record already counted under the same id is replaced instead of added twice. */
function count(state: Tokens & { byMessage?: Map<string, Tokens> }, id: unknown, next: Tokens): void {
  const key = id == null ? undefined : String(id);
  const prev = (key !== undefined && state.byMessage?.get(key)) || { input: 0, cached: 0, output: 0 };
  if (key !== undefined) state.byMessage?.set(key, next);
  state.input += next.input - prev.input;
  state.cached += next.cached - prev.cached;
  state.output += next.output - prev.output;
}

type Line = (state: UsageState, entry: any) => void;

/** Claude transcripts, and Qoder's, which use the same shape. */
const claudeLine: Line = (state, entry) => {
  const usage = entry?.type === "assistant" && !entry.isSidechain ? entry.message?.usage : undefined;
  if (!usage) return;
  const written = num(usage.cache_creation_input_tokens);
  count(state, entry.message.id ?? entry.uuid, beside(usage.input_tokens, usage.cache_read_input_tokens, written, usage.output_tokens));
  const at = Date.parse(entry.timestamp);
  if (Number.isFinite(at) && at > (state.lastAt ?? 0)) state.lastAt = at;
  if (written > 0) state.ttlSeconds = num(usage.cache_creation?.ephemeral_1h_input_tokens) > 0 ? 3600 : 300;
};

/** Pi session files, shared by omp and Gajae Code. Side calls (titles, predictions) are other record types and stay out. */
const piLine: Line = (state, entry) => {
  const usage = entry?.type === "message" && entry.message?.role === "assistant" ? entry.message.usage : undefined;
  if (usage) count(state, entry.id, beside(usage.input, usage.cacheRead, usage.cacheWrite, usage.output));
};

const lines: Partial<Record<Provider, Line>> = {
  claude: claudeLine,
  qoder: claudeLine,
  omp: piLine,
  pi: piLine,
  gjc: piLine,
  codex(state, entry) {
    const total = entry?.type === "event_msg" && entry.payload?.type === "token_count" ? entry.payload.info?.total_token_usage : undefined;
    if (total) Object.assign(state, inside(total.input_tokens, total.cached_input_tokens, total.output_tokens));
  },
  antigravity(state, entry) {
    if (entry?.type !== "PLANNER_RESPONSE") return;
    if (typeof entry.input_tokens !== "number" && typeof entry.cache_read_tokens !== "number" && typeof entry.output_tokens !== "number") return;
    count(state, entry.step_index, beside(entry.input_tokens, entry.cache_read_tokens, 0, entry.output_tokens));
  },
  // A message is appended again once its token counts arrive.
  gemini(state, entry) {
    const tokens = entry?.type === "gemini" ? entry.tokens : undefined;
    if (tokens) count(state, entry.id, inside(num(tokens.input) + num(tokens.tool), tokens.cached, num(tokens.output) + num(tokens.thoughts)));
  },
  "qwen-code"(state, entry) {
    const usage = entry?.type === "assistant" ? entry.usageMetadata : undefined;
    if (!usage) return;
    const prompt = num(usage.promptTokenCount);
    const candidates = num(usage.candidatesTokenCount);
    // OpenAI-style providers count thoughts inside candidates and report total = prompt + candidates (or 0); Gemini adds thoughts on top.
    const total = usage.totalTokenCount;
    const thoughtsInside = typeof total === "number" && (total === 0 ? candidates > 0 : total === prompt + candidates);
    count(state, entry.uuid, inside(prompt, usage.cachedContentTokenCount, candidates + (thoughtsInside ? 0 : num(usage.thoughtsTokenCount))));
  },
  copilot(state, entry) {
    const usage = entry?.type === "session.usage_record" ? entry.data?.usage : undefined;
    if (usage) count(state, entry.id, inside(usage.inputTokens, usage.cacheReadTokens, usage.outputTokens));
  },
  muse(state, entry) {
    const event = entry?.payload_type === "runtime.session" ? entry.payload?.event : undefined;
    const usage = event?.kind === "model_completed" ? event.usage : undefined;
    if (usage) count(state, entry.sequence, inside(usage.input_tokens, usage.cache_read_tokens ?? usage.cached_tokens, usage.output_tokens));
  },
  // A node is appended again as it changes.
  devin(state, entry) {
    const message = entry?.kind === "node" ? entry.node?.message : undefined;
    const metrics = message?.role === "assistant" ? message.metadata?.metrics : undefined;
    if (metrics) count(state, message.metadata.request_id ?? entry.node.id, beside(metrics.input_tokens, metrics.cache_read_tokens, metrics.cache_creation_tokens, metrics.output_tokens));
  },
  junie(state, entry) {
    const event = entry?.event?.agentEvent;
    if (event?.kind !== "LlmResponseMetadataEvent" || !Array.isArray(event.modelUsage)) return;
    event.modelUsage.forEach((usage: any, index: number) => count(
      state,
      `${entry.timestampMs}:${index}`,
      beside(usage?.inputTokens, usage?.cacheInputTokens ?? usage?.cacheReadInputTokens, usage?.cacheCreateTokens ?? usage?.cacheCreationInputTokens, usage?.outputTokens),
    ));
  },
  // Each record carries the session's running totals.
  fx(state, entry) {
    const usage = entry?.kind === "set" && entry.key === "usage" ? entry.value : undefined;
    if (usage) Object.assign(state, inside(usage.input_tokens, usage.cache_read_tokens, usage.output_tokens));
  },
};

export function applyLine(state: UsageState, provider: Provider, line: string): void {
  if (!line.trim()) return;
  let entry: any;
  try { entry = JSON.parse(line); } catch { return; }
  lines[provider]?.(state, entry);
}

type Snapshot = (path: string, sessionIds: string[]) => Promise<Tokens | undefined>;

/**
 * Totals from one row of a harness's SQLite store. The query takes a session id and names its columns
 * `n` (rows matched), `i` input, `r` cache read, `w` cache write, `o` output, `x` reasoning kept apart from output.
 */
function sqlite(sql: string, inputIncludesCache = false): Snapshot {
  return async (path, sessionIds) => {
    // Imported here so a runtime without node:sqlite (Node < 22.5) loses only the SQLite harnesses.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const query = db.prepare(sql);
      for (const id of sessionIds) {
        const row = query.get(id);
        if (!row || !row.n) continue;
        const output = num(row.o) + num(row.x);
        return inputIncludesCache ? inside(row.i, row.r, output) : beside(row.i, row.r, row.w, output);
      }
      return undefined;
    } finally {
      db.close();
    }
  };
}

const json = (read: (data: any) => Tokens | undefined): Snapshot =>
  async (path) => read(JSON.parse(await readFile(path, "utf8")));

const snapshots: Partial<Record<Provider, Snapshot>> = {
  opencode: sqlite("SELECT 1 n, tokens_input i, tokens_cache_read r, tokens_cache_write w, tokens_output o, tokens_reasoning x FROM session_v2 WHERE id = ?"),
  goose: sqlite("SELECT 1 n, accumulated_input_tokens i, accumulated_cache_read_tokens r, accumulated_output_tokens o FROM sessions WHERE id = ?", true),
  // Context compression moves later usage onto child rows while the ACP session id stays on the first one.
  hermes: sqlite(`WITH RECURSIVE chain(id) AS (SELECT id FROM sessions WHERE id = ? UNION SELECT s.id FROM sessions s JOIN chain ON s.parent_session_id = chain.id)
    SELECT count(*) n, sum(input_tokens) i, sum(cache_read_tokens) r, sum(cache_write_tokens) w, sum(output_tokens) o FROM sessions WHERE id IN (SELECT id FROM chain)`),
  kilo: sqlite(`SELECT count(*) n, sum(json_extract(data, '$.tokens.input')) i, sum(json_extract(data, '$.tokens.cache.read')) r, sum(json_extract(data, '$.tokens.cache.write')) w,
    sum(json_extract(data, '$.tokens.output')) o, sum(json_extract(data, '$.tokens.reasoning')) x FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant'`),
  "minimax-code": sqlite("SELECT count(*) n, sum(input_tokens) i, sum(cache_read_tokens) r, sum(cache_write_tokens) w, sum(output_tokens) o FROM local_runtime_token_usage WHERE session_id = ?"),
  cline: json((data) => {
    const totals = { input: 0, cached: 0, output: 0 };
    for (const message of Array.isArray(data?.messages) ? data.messages : []) {
      if (message?.role === "assistant" && message.metrics) count(totals, undefined, inside(message.metrics.inputTokens, message.metrics.cacheReadTokens, message.metrics.outputTokens));
    }
    return totals;
  }),
  "factory-droid": json((data) => {
    const usage = data?.tokenUsage;
    return usage && beside(usage.inputTokens, usage.cacheReadTokens, usage.cacheCreationTokens, num(usage.outputTokens) + num(usage.thinkingTokens));
  }),
  // fx before its v2 session log: one usage file per session.
  fx: json((data) => {
    const totals = { input: 0, cached: 0, output: 0 };
    const models = Array.isArray(data?.snapshot?.models) ? data.snapshot.models : [data?.snapshot];
    for (const usage of models) if (usage) count(totals, undefined, inside(usage.input_tokens, usage.cache_read_tokens, usage.output_tokens));
    return totals;
  }),
  /**
   * `path` is the session directory. Vibe deletes journal segments as it folds them into a new generation, so the
   * running totals (the generation's snapshot, then any newer envelope) and the sum of the calls still in the
   * journal cover different spans; the larger of the two is the session total.
   */
  // shortcut: reads every retained journal segment on each poll, keep an offset per segment if that gets slow.
  async "mistral-vibe"(path) {
    const text = (file: string) => readFile(join(path, file), "utf8").catch(() => "");
    const parse = (raw: string): any => { try { return JSON.parse(raw); } catch { return undefined; } };
    const generation = (await text("CURRENT")).trim();
    let envelope = generation ? parse(await text(join("generations", generation, "projection-state.json")))?.snapshot?.session?.tokenUsage : undefined;
    const calls = { input: 0, cached: 0, output: 0 };
    const segments = (await readdir(join(path, "journal")).catch(() => [] as string[])).filter((file) => file.endsWith(".jsonl")).sort();
    if (!generation && !segments.length) return undefined;
    for (const segment of segments) {
      for (const line of (await text(join("journal", segment))).split("\n")) {
        const event = parse(line);
        if (event?.type === "projection_delta" && Array.isArray(event.payload?.delta)) {
          for (const op of event.payload.delta) if (op?.op === "set_envelope" && op.state?.session?.tokenUsage) envelope = op.state.session.tokenUsage;
        }
        const result = event?.type === "action_result" ? event.payload?.result : undefined;
        const usage = result?.type === "completion_succeeded" ? result.result?.usage : undefined;
        if (usage) count(calls, undefined, inside(usage.input_tokens, usage.cached_input_tokens, usage.output_tokens));
      }
    }
    return {
      input: Math.max(calls.input, num(envelope?.inputTokens)),
      cached: Math.max(calls.cached, num(envelope?.cachedInputTokens)),
      output: Math.max(calls.output, num(envelope?.outputTokens)),
    };
  },
};

/** The whole-record reader for stores that are rewritten in place; undefined for append-only logs, which go through `readAppended`. */
export function snapshotReader(provider: Provider, path: string): Snapshot | undefined {
  return path.endsWith(".jsonl") ? undefined : snapshots[provider];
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
