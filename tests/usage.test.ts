import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { applyLine, emptyState, readAppended, snapshotReader } from "../server/usage.ts";
import { extractSessionIds, findTranscript, listAgents } from "../server/agents.ts";
import { pillLabel } from "../shared/format.ts";

const claudeLine = (id: string, usage: object, extra: object = {}) =>
  JSON.stringify({ type: "assistant", timestamp: "2026-12-03T06:00:00.000Z", message: { id, usage }, ...extra });

test("claude totals count each message once and skip sidechains", () => {
  const state = emptyState();
  const usage = { input_tokens: 2, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: 5, cache_creation: { ephemeral_1h_input_tokens: 10 } };

  applyLine(state, "claude", claudeLine("m1", { ...usage, output_tokens: 1 }));
  applyLine(state, "claude", claudeLine("m1", usage));
  applyLine(state, "claude", claudeLine("m2", usage, { isSidechain: true }));

  assert.deepEqual([state.input, state.cached, state.output, state.ttlSeconds], [112, 100, 5, 3600]);
  assert.equal(state.lastAt, Date.parse("2026-12-03T06:00:00.000Z"));
});

test("claude ttl follows the latest cache write", () => {
  const state = emptyState();

  applyLine(state, "claude", claudeLine("m1", { cache_creation_input_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 10 } }));
  applyLine(state, "claude", claudeLine("m2", { cache_creation_input_tokens: 10, cache_creation: { ephemeral_5m_input_tokens: 10 } }));

  assert.equal(state.ttlSeconds, 300);
});

test("codex totals take the latest cumulative token_count", () => {
  const state = emptyState();
  const line = (input: number) => JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: 80, output_tokens: 7 } } } });

  applyLine(state, "codex", line(90));
  applyLine(state, "codex", line(100));
  applyLine(state, "codex", JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: null } }));

  assert.deepEqual([state.input, state.cached, state.output], [100, 80, 7]);
});

test("readAppended resumes after a partial line", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "cache-plugin-")), "t.jsonl");
  const line = claudeLine("m1", { input_tokens: 3, output_tokens: 4 });
  await writeFile(path, line.slice(0, 20));

  let state = await readAppended(path, "claude", emptyState());
  await appendFile(path, line.slice(20) + "\n");
  state = await readAppended(path, "claude", state);

  assert.deepEqual([state.input, state.output], [3, 4]);
});

test("pill label shows ttl only for claude", () => {
  const base = { agentId: "a", workspaceId: "w", input: 1000, cached: 870, output: 52 };
  const lastAt = Date.parse("2026-12-03T06:00:00.000Z");

  const claude = pillLabel({ ...base, provider: "claude", ttlSeconds: 3600, lastAt }, lastAt + 18 * 60_000);
  const cold = pillLabel({ ...base, provider: "claude", ttlSeconds: 300, lastAt }, lastAt + 301_000);
  const codex = pillLabel({ ...base, provider: "codex" }, lastAt);
  const antigravity = pillLabel({ ...base, provider: "antigravity" }, lastAt);

  assert.equal(claude, "42m/1h · 87.0%");
  assert.equal(cold, "cold/5m · 87.0%");
  assert.equal(codex, "87.0% hit");
  assert.equal(antigravity, "87.0% hit");
});

test("antigravity totals sum planner steps, add cache_read into input, and dedup step_index", () => {
  const state = emptyState();
  const planner = (step_index: number, tokens: object) =>
    JSON.stringify({ step_index, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", ...tokens });

  applyLine(state, "antigravity", JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "hi" }));
  applyLine(state, "antigravity", planner(1, { input_tokens: 25_000, cache_read_tokens: 0, output_tokens: 500 }));
  applyLine(state, "antigravity", planner(6, { input_tokens: 10_000, cache_read_tokens: 25_000, output_tokens: 200 }));
  applyLine(state, "antigravity", planner(6, { input_tokens: 10_000, cache_read_tokens: 25_000, output_tokens: 300 }));
  applyLine(state, "antigravity", planner(9, {}));

  assert.deepEqual([state.input, state.cached, state.output], [60_000, 25_000, 800]);
});

test("extractSessionIds unwraps antigravity plugin persistence and filters unsafe segments", () => {
  assert.deepEqual(
    extractSessionIds("antigravity", {
      sessionId: 'plugin:{"version":1,"data":{"sessionId":"7912abaf-0bee-4e7c-b150-1f57cb5df528"}}',
      metadata: {
        pluginProviderPersistence: {
          version: 1,
          data: { sessionId: "7912abaf-0bee-4e7c-b150-1f57cb5df528" },
        },
      },
    }),
    ["7912abaf-0bee-4e7c-b150-1f57cb5df528"],
  );
  assert.deepEqual(
    extractSessionIds("antigravity", {
      sessionId: 'plugin:{"version":1,"data":{"conversationId":"legacy-conv-1"}}',
    }),
    ["legacy-conv-1"],
  );
  assert.deepEqual(
    extractSessionIds("antigravity", {
      sessionId: "../escape",
      nativeHandle: "safe_id-2",
    }),
    ["safe_id-2"],
  );
});

test("listAgents pages through the public agent list and keeps unarchived known providers", async () => {
  const agent = (id: string, extra: object = {}) =>
    ({ agent: { id, provider: "claude", cwd: "/w", workspaceId: "ws", archivedAt: null, persistence: { sessionId: `s-${id}` }, ...extra } });
  const pages: Record<string, object> = {
    first: { entries: [agent("a1"), agent("a2", { archivedAt: "2026-12-01T00:00:00Z" }), agent("a3", { provider: "grok" }), agent("a6", { provider: "opencode" })], pageInfo: { hasMore: true, nextCursor: "c2" } },
    c2: { entries: [agent("a4", { workspaceId: undefined }), agent("a5", { provider: "agy", persistence: { sessionId: "conv-5" } })], pageInfo: { hasMore: false, nextCursor: null } },
  };
  const cursors: (string | undefined)[] = [];
  const paseo = { agents: { list: async ({ page }: any) => { cursors.push(page.cursor); return pages[page.cursor ?? "first"]; } } } as any;

  const agents = await listAgents(paseo);

  assert.deepEqual(cursors, [undefined, "c2"]);
  assert.deepEqual(agents.map((a) => [a.id, a.provider, a.sessionIds]), [["a1", "claude", ["s-a1"]], ["a6", "opencode", ["s-a6"]], ["a5", "antigravity", ["conv-5"]]]);
});

test("readAppended reads lines longer than one chunk with multibyte text", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "cache-plugin-")), "t.jsonl");
  const long = claudeLine("m1", { input_tokens: 3, output_tokens: 4 }, { pad: "가".repeat(400_000) });
  await writeFile(path, long + "\n" + claudeLine("m2", { input_tokens: 5, output_tokens: 6 }) + "\n");

  const state = await readAppended(path, "claude", emptyState());

  assert.deepEqual([state.input, state.output, state.byMessage.size], [8, 10, 2]);
});

test("opencode totals come from the session row, with cache reads and writes added to input", async () => {
  const data = await mkdtemp(join(tmpdir(), "cache-plugin-"));
  await mkdir(join(data, "opencode"));
  const db = new DatabaseSync(join(data, "opencode", "opencode.db"));
  db.exec("CREATE TABLE session_v2 (id text PRIMARY KEY, tokens_input integer, tokens_output integer, tokens_reasoning integer, tokens_cache_read integer, tokens_cache_write integer)");
  db.exec("INSERT INTO session_v2 VALUES ('ses_other', 1, 1, 1, 1, 1), ('ses_1', 16676, 900, 46, 75776, 24)");
  db.close();
  const before = { data: process.env.XDG_DATA_HOME, db: process.env.OPENCODE_DB };
  process.env.XDG_DATA_HOME = data;
  delete process.env.OPENCODE_DB;
  try {
    const path = await findTranscript({ id: "a", workspaceId: "ws", provider: "opencode", cwd: "/w", sessionIds: ["ses_1"] });

    assert.equal(path, join(data, "opencode", "opencode.db"));
    const read = snapshotReader("opencode", path!)!;
    assert.deepEqual(await read(path!, ["ses_missing", "ses_1"]), { input: 92476, cached: 75776, output: 946 });
    assert.equal(await read(path!, ["ses_missing"]), undefined);
  } finally {
    for (const [key, value] of [["XDG_DATA_HOME", before.data], ["OPENCODE_DB", before.db]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
