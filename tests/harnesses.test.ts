import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { emptyState, readAppended, snapshotReader } from "../server/usage.ts";
import { extractSessionIds, findTranscript, listAgents } from "../server/agents.ts";
import type { Provider } from "../shared/cache.ts";

const ID = "0a1b2c3d-1111-4222-8333-444455556666";
const OTHER_ID = "ffffffff-0000-4000-8000-000000000000";
const jsonl = (...records: object[]) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";
const piSession = jsonl(
  { type: "session", version: 3, id: ID, cwd: "/w" },
  { type: "message", id: "m1", message: { role: "user" } },
  { type: "message", id: "m2", message: { role: "assistant", usage: { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, totalTokens: 165 } } },
  { type: "model_usage", id: "u1", purpose: "title", usage: { input: 999, output: 999, cacheRead: 999, cacheWrite: 0 } },
);

interface Fixture {
  /** Files under a fake home directory, in the layout the harness writes. */
  files?: Record<string, string>;
  /** SQLite stores: path under the fake home, and the statements that fill it. */
  db?: [path: string, sql: string];
  expected: [input: number, cached: number, output: number];
}

const fixtures: Partial<Record<Provider, Fixture>> = {
  omp: { files: { [`.omp/agent/sessions/-w/2026-12-09T15-57-28-959Z_${ID}.jsonl`]: piSession }, expected: [115, 10, 50] },
  pi: { files: { [`.pi/agent/sessions/--w--/2026-12-09T15-57-28-959Z_${ID}.jsonl`]: piSession }, expected: [115, 10, 50] },
  gjc: { files: { [`.gjc/agent/sessions/w/2026-12-09T15-57-28-959Z_${ID}.jsonl`]: piSession }, expected: [115, 10, 50] },
  gemini: {
    files: {
      // Another session whose id starts with the same 8 characters.
      [`.gemini/tmp/other/chats/session-2026-05-01T00-00-${ID.slice(0, 8)}.jsonl`]: jsonl({ sessionId: `${ID.slice(0, 8)}-ffff` }, { type: "gemini", id: "x", tokens: { input: 9, output: 9 } }),
      [`.gemini/tmp/w/chats/session-2026-05-01T00-01-${ID.slice(0, 8)}.jsonl`]: jsonl(
        { sessionId: ID, projectHash: "abc123" },
        { type: "user", id: "u1" },
        { type: "gemini", id: "msg-1", tokens: { input: 10, output: 1, cached: 0, thoughts: 0, tool: 0, total: 11 } },
        { type: "gemini", id: "msg-1", tokens: { input: 20, output: 2, cached: 5, thoughts: 3, tool: 0, total: 25 } },
      ),
    },
    expected: [20, 5, 5],
  },
  qoder: {
    files: {
      [`.qoder/projects/-w/${ID}.jsonl`]: jsonl(
        { type: "assistant", sessionId: ID, message: { id: "msg_01", usage: { input_tokens: 1200, output_tokens: 40, cache_read_input_tokens: 800, cache_creation_input_tokens: 100 } } },
        { type: "assistant", sessionId: ID, message: { id: "msg_01", usage: { input_tokens: 1200, output_tokens: 350, cache_read_input_tokens: 800, cache_creation_input_tokens: 100, thinking_tokens: 60 } } },
      ),
    },
    expected: [2100, 800, 350],
  },
  "qwen-code": {
    files: {
      [`.qwen/projects/-w/chats/${ID}.jsonl`]: jsonl(
        { type: "user", sessionId: ID },
        // No total: thoughts sit beside candidates.
        { type: "assistant", uuid: "a1", usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 200, thoughtsTokenCount: 10, cachedContentTokenCount: 5 } },
        // total = prompt + candidates: thoughts are already inside candidates.
        { type: "assistant", uuid: "a2", usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 400, thoughtsTokenCount: 20, cachedContentTokenCount: 10, totalTokenCount: 700 } },
      ),
    },
    expected: [400, 15, 610],
  },
  copilot: {
    files: {
      [`.copilot/session-state/${ID}/events.jsonl`]: jsonl(
        { type: "session.start", id: "ev-1", data: { sessionId: ID } },
        { type: "session.usage_record", id: "ev-2", data: { usage: { inputTokens: 21363, outputTokens: 179, cacheReadTokens: 20623, cacheWriteTokens: 737, reasoningTokens: 119 } } },
      ),
    },
    expected: [21363, 20623, 179],
  },
  muse: {
    files: {
      [`.local/share/muse/sessions/2026/12/10/${ID}/session.jsonl`]: jsonl(
        { stream: { kind: "session", id: ID }, sequence: 38, payload_type: "runtime.session", payload: { event: { kind: "model_started" } } },
        { stream: { kind: "session", id: ID }, sequence: 39, payload_type: "runtime.session", payload: { kind: "run", event: { kind: "model_completed", usage: { input_tokens: 26964, output_tokens: 379, cached_tokens: 5105, cache_write_tokens: 0, cache_read_tokens: 5105, reasoning_tokens: 278 } } } },
      ),
    },
    expected: [26964, 5105, 379],
  },
  cline: {
    files: {
      [`.cline/data/sessions/${ID}/${ID}.messages.json`]: JSON.stringify({ sessionId: ID, messages: [
        { id: "msg-0", role: "user" },
        { id: "msg-1", role: "assistant", metrics: { inputTokens: 7507, outputTokens: 131, cacheReadTokens: 50, cacheWriteTokens: 0 } },
        { id: "msg-2", role: "assistant", metrics: { inputTokens: 100, outputTokens: 9, cacheReadTokens: 90, cacheWriteTokens: 0 } },
      ] }),
    },
    expected: [7607, 140, 140],
  },
  devin: {
    files: {
      [`.local/share/devin/cli/sessions/${ID}/log.jsonl`]: jsonl(
        { kind: "node", node: { id: 1, message: { role: "user" } } },
        { kind: "node", node: { id: 2, message: { role: "assistant", metadata: { request_id: "req-1", metrics: { input_tokens: 1200, output_tokens: 10, cache_read_tokens: 500, cache_creation_tokens: 80 } } } } },
        { kind: "node", node: { id: 2, message: { role: "assistant", metadata: { request_id: "req-1", metrics: { input_tokens: 1200, output_tokens: 340, cache_read_tokens: 500, cache_creation_tokens: 80 } } } } },
      ),
    },
    expected: [1780, 500, 340],
  },
  "factory-droid": {
    files: { [`.factory/sessions/-w/${ID}.settings.json`]: JSON.stringify({ model: "m", tokenUsage: { inputTokens: 1234, outputTokens: 567, cacheCreationTokens: 89, cacheReadTokens: 12, thinkingTokens: 34 } }) },
    expected: [1335, 12, 601],
  },
  fx: {
    files: {
      [`.fx/sessions/v2/${ID}/log.jsonl`]: jsonl(
        { v: 1, seq: 1, kind: "set", key: "usage", value: { input_tokens: 600, output_tokens: 90, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: null } },
        { v: 1, seq: 2, kind: "set", key: "title", value: "t" },
        { v: 1, seq: 3, kind: "set", key: "usage", value: { input_tokens: 1204, output_tokens: 188, cache_read_tokens: 1000, cache_write_tokens: 0, reasoning_tokens: null } },
      ),
    },
    expected: [1204, 1000, 188],
  },
  goose: {
    db: [".local/share/goose/sessions/sessions.db", `
      CREATE TABLE sessions (id TEXT PRIMARY KEY, input_tokens INTEGER, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, accumulated_cache_read_tokens INTEGER, accumulated_cache_write_tokens INTEGER);
      INSERT INTO sessions VALUES ('other', 1, 1, 1, 1, 1), ('${ID}', 7, 6300, 200, 5000, 300);`],
    expected: [6300, 5000, 200],
  },
  hermes: {
    db: [".hermes/state.db", `
      CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER);
      INSERT INTO sessions VALUES ('other', NULL, 9, 9, 9, 9, 9), ('${ID}', NULL, 1000, 200, 5000, 300, 50), ('compressed', '${ID}', 10, 20, 30, 0, 0);`],
    expected: [6340, 5030, 220],
  },
  junie: {
    files: {
      [`.junie/sessions/${ID}/events.jsonl`]: jsonl(
        { timestampMs: 1, event: { agentEvent: { kind: "Other" } } },
        { timestampMs: 2, event: { agentEvent: { kind: "LlmResponseMetadataEvent", modelUsage: [{ model: "gpt-5", inputTokens: 100, outputTokens: 50, cacheInputTokens: 40, cacheCreateTokens: 10 }] } } },
        // A replayed event.
        { timestampMs: 2, event: { agentEvent: { kind: "LlmResponseMetadataEvent", modelUsage: [{ model: "gpt-5", inputTokens: 100, outputTokens: 50, cacheInputTokens: 40, cacheCreateTokens: 10 }] } } },
      ),
    },
    expected: [150, 40, 50],
  },
  kilo: {
    db: [".local/share/kilo/kilo.db", `
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      INSERT INTO message VALUES
        ('m0', '${ID}', 1, '{"role":"user"}'),
        ('m1', '${ID}', 2, '{"role":"assistant","tokens":{"input":1200,"output":300,"reasoning":40,"cache":{"read":75,"write":25}}}'),
        ('m2', 'other', 3, '{"role":"assistant","tokens":{"input":9,"output":9,"reasoning":9,"cache":{"read":9,"write":9}}}');`],
    expected: [1300, 75, 340],
  },
  "minimax-code": {
    db: [".minimax/v2/sqlite/runtime-state.sqlite", `
      CREATE TABLE local_runtime_token_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER);
      INSERT INTO local_runtime_token_usage (session_id, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens) VALUES
        ('${ID}', 20468, 46, 0, 3651, 0), ('${ID}', 100, 4, 0, 20000, 0), ('other', 9, 9, 9, 9, 9);`],
    expected: [44219, 23651, 50],
  },
  "mistral-vibe": {
    files: {
      [`.vibe/logs/session/unified/${ID}/CURRENT`]: "3\n",
      [`.vibe/logs/session/unified/${ID}/generations/3/projection-state.json`]: JSON.stringify({ snapshot: { session: { tokenUsage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 1 } } } }),
      // The envelope covers calls whose segments were deleted; it wins on output, the retained calls win on input and cache.
      [`.vibe/logs/session/unified/${ID}/journal/0000000000000007.jsonl`]: jsonl(
        { type: "projection_delta", payload: { delta: [{ op: "set_envelope", state: { session: { tokenUsage: { inputTokens: 5000, outputTokens: 2500, cachedInputTokens: 4000 } } } }] } },
        { type: "action_result", payload: { result: { type: "completion_succeeded", result: { usage: { input_tokens: 30000, output_tokens: 1200, cached_input_tokens: 25000, cache_write_tokens: 500, reasoning_tokens: 300 } } } } },
      ),
      [`.vibe/logs/session/unified/${ID}/journal/0000000000000008.jsonl`]:
        jsonl({ type: "action_result", payload: { result: { type: "completion_succeeded", result: { usage: { input_tokens: 10000, output_tokens: 800, cached_input_tokens: 8000, cache_write_tokens: 0, reasoning_tokens: 200 } } } } }) + '{"type":"action_res',
    },
    expected: [40000, 33000, 2500],
  },
};

// Overrides that would point a harness away from the fake home.
const OVERRIDES = [
  "XDG_DATA_HOME", "GJC_CODING_AGENT_DIR", "GEMINI_CLI_HOME", "QODER_CONFIG_DIR", "QWEN_RUNTIME_DIR", "QWEN_HOME", "COPILOT_HOME",
  "CLINE_SESSION_DATA_DIR", "CLINE_DATA_DIR", "CLINE_DIR", "FX_HOME", "GOOSE_PATH_ROOT", "HERMES_HOME", "KILO_DB", "MINIMAX_DATA_DIR", "MAVIS_DATA_DIR", "VIBE_HOME",
];

async function inFakeHome<T>(run: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "cache-plugin-home-"));
  const before = Object.fromEntries(["HOME", "USERPROFILE", ...OVERRIDES].map((key) => [key, process.env[key]]));
  for (const key of OVERRIDES) delete process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return await run(home);
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

async function totals(provider: Provider, path: string) {
  const state = (await snapshotReader(provider, path)?.(path, ["missing", ID])) ?? (await readAppended(path, provider, emptyState()));
  return [state.input, state.cached, state.output];
}

for (const [provider, fixture] of Object.entries(fixtures) as [Provider, Fixture][]) {
  test(`${provider}: finds the session by id in the harness's layout and reads its totals`, () => inFakeHome(async (home) => {
    for (const [file, content] of Object.entries(fixture.files ?? {})) {
      await mkdir(dirname(join(home, file)), { recursive: true });
      await writeFile(join(home, file), content);
    }
    if (fixture.db) {
      await mkdir(dirname(join(home, fixture.db[0])), { recursive: true });
      const db = new DatabaseSync(join(home, fixture.db[0]));
      db.exec(fixture.db[1]);
      db.close();
    }
    const agent = { id: "a", workspaceId: "ws", provider, cwd: "/w", sessionIds: [ID] };

    const path = await findTranscript(agent);

    assert.ok(path, "session not found");
    assert.deepEqual(await totals(provider, path), fixture.expected);
    // Another session's id finds no file, or no row in a shared database.
    const other = await findTranscript({ ...agent, sessionIds: [OTHER_ID] });
    assert.equal(other === undefined ? undefined : await snapshotReader(provider, other)!(other, [OTHER_ID]), undefined);
  }));
}

test("fx: reads the usage file that versions before the v2 log wrote", () => inFakeHome(async (home) => {
  const file = join(home, ".fx", "sessions", ID, "usage-v2.json");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ schema_version: 1, session_id: ID, snapshot: { models: [
    { model: "a", input_tokens: 1539, output_tokens: 441, cache_read_tokens: 1069, cache_write_tokens: 7, reasoning_tokens: 3 },
    { model: "b", input_tokens: 61, output_tokens: 9, cache_read_tokens: 31, cache_write_tokens: 0, reasoning_tokens: 0 },
  ] } }));

  const path = await findTranscript({ id: "a", workspaceId: "ws", provider: "fx", cwd: "/w", sessionIds: [ID] });

  assert.equal(path, file);
  assert.deepEqual(await totals("fx", path!), [1600, 1100, 450]);
}));

test("omp and pi use the session file Paseo recorded, wherever it is", () => inFakeHome(async (home) => {
  const file = join(home, "elsewhere", `2026-12-09T15-57-28-959Z_${ID}.jsonl`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, piSession);
  const entry = (id: string, provider: string, nativeHandle: string) => ({ agent: { id, provider, cwd: "/w", workspaceId: "ws", archivedAt: null, persistence: { sessionId: ID, nativeHandle } } });
  const paseo = { agents: { list: async () => ({ entries: [entry("a1", "omp", file), entry("a2", "pi", file), entry("a3", "gjc", file), entry("a4", "omp", "sub/relative.jsonl")], pageInfo: { hasMore: false } }) } } as any;

  const agents = await listAgents(paseo);

  assert.deepEqual(agents.map((agent) => [agent.provider, agent.sessionIds, agent.file]), [["omp", [ID], file], ["pi", [ID], file], ["gjc", [ID], undefined], ["omp", [ID], undefined]]);
  assert.equal(await findTranscript(agents[0]), file);
  assert.equal(await findTranscript(agents[3]), undefined);
}));

test("bundled plugin providers unwrap their session id like antigravity", () => {
  for (const provider of ["fx", "goose", "hermes", "muse"] as const) {
    assert.deepEqual(extractSessionIds(provider, { sessionId: `plugin:{"version":1,"data":{"sessionId":"${ID}"}}`, metadata: { pluginProviderPersistence: { version: 1, data: { sessionId: ID } } } }), [ID]);
  }
});
