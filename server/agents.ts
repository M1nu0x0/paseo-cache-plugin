import { access, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Provider } from "../shared/cache";

type PaseoApi = PluginHandlerContext["paseo"];

export interface LiveAgent {
  id: string;
  workspaceId: string;
  provider: Provider;
  cwd: string;
  sessionIds: string[];
  /** omp and Pi: the session file Paseo recorded. */
  file?: string;
}

const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const codexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");
const antigravityHome = () => process.env.ANTIGRAVITY_HOME || join(homedir(), ".gemini", "antigravity-cli");

const xdgData = (...rest: string[]) => resolve(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), ...rest);
/** A harness's data directory: its override variable, or a path under the home directory. */
const under = (override: string | undefined, ...fallback: string[]) => override || join(homedir(), ...fallback);

// shortcut: preview-channel builds name the file opencode-<channel>.db and are not found, add them if someone runs one.
const opencodeDb = () => xdgData("opencode", process.env.OPENCODE_DB || "opencode.db");

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

function normalizeProvider(provider: unknown): Provider | undefined {
  if (provider === "claude" || provider === "codex" || provider === "antigravity") return provider;
  if (provider === "agy") return "antigravity";
  // Every other supported provider has a locator.
  return typeof provider === "string" && Object.hasOwn(locators, provider) ? (provider as Provider) : undefined;
}

/** Bundled plugin providers (Antigravity, fx, goose, Hermes, Muse) wrap the id as `plugin:{json}`; the rest store it bare. */
export function extractSessionIds(_provider: Provider, persistence: any): string[] {
  const candidates: unknown[] = [
    persistence?.metadata?.pluginProviderPersistence?.data?.sessionId,
    persistence?.metadata?.pluginProviderPersistence?.data?.conversationId,
  ];
  for (const raw of [persistence?.sessionId, persistence?.nativeHandle]) {
    if (typeof raw !== "string" || !raw) continue;
    if (raw.startsWith("plugin:")) {
      try {
        const parsed = JSON.parse(raw.slice("plugin:".length));
        candidates.push(parsed?.data?.sessionId, parsed?.data?.conversationId);
      } catch {}
    } else {
      candidates.push(raw);
    }
  }
  // Ids become path segments, so anything that could leave the directory is dropped.
  return [...new Set(candidates.filter((id): id is string => typeof id === "string" && id !== "." && id !== ".." && SAFE_SEGMENT.test(id)))];
}

/** Unarchived agents of a supported provider, from the daemon's public agent list. */
export async function listAgents(paseo: PaseoApi): Promise<LiveAgent[]> {
  const agents: LiveAgent[] = [];
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await paseo.agents.list({ page: { limit: 200, cursor } });
    for (const { agent } of entries) {
      const provider = normalizeProvider(agent.provider);
      if (agent.archivedAt || !provider || !agent.workspaceId) continue;
      const persistence: any = agent.persistence ?? {};
      const sessionIds = extractSessionIds(provider, persistence);
      const handle = persistence.nativeHandle;
      const file = (provider === "omp" || provider === "pi") && typeof handle === "string" && isAbsolute(handle) && handle.endsWith(".jsonl") ? handle : undefined;
      if (sessionIds.length) agents.push({ id: agent.id, workspaceId: agent.workspaceId, provider, cwd: persistence.metadata?.cwd ?? agent.cwd, sessionIds, ...(file ? { file } : {}) });
    }
    cursor = pageInfo.hasMore ? pageInfo.nextCursor ?? undefined : undefined;
  } while (cursor);
  return agents;
}

const exists = (path: string) => access(path).then(() => true, () => false);

const firstExisting = async (paths: string[]) => { for (const path of paths) if (await exists(path)) return path; };

/** The first file under `root` whose path ends with one of the agent's ids followed by `tail`. */
async function scan(agent: LiveAgent, root: string, tail: (id: string) => string, lead: string = sep): Promise<string | undefined> {
  const files = await readdir(root, { recursive: true }).catch(() => [] as string[]);
  const match = files.find((file) => agent.sessionIds.some((id) => file.endsWith(lead + tail(id))));
  return match && join(root, match);
}

/** Pi, omp, and Gajae Code name a session file `<timestamp>_<id>.jsonl` under a per-project directory. */
const piSession = async (agent: LiveAgent, root: string) =>
  agent.file && (await exists(agent.file)) ? agent.file : scan(agent, root, (id) => `${id}.jsonl`, "_");

async function startsWith(path: string, text: string): Promise<boolean> {
  const file = await open(path, "r").catch(() => undefined);
  if (!file) return false;
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(1024), 0, 1024, 0);
    return buffer.toString("utf8", 0, bytesRead).includes(text);
  } finally {
    await file.close();
  }
}

/** Where each harness keeps a session, by Paseo provider id. Environment overrides are read from the daemon's environment. */
const locators: Partial<Record<Provider, (agent: LiveAgent) => Promise<string | undefined>>> = {
  opencode: () => firstExisting([opencodeDb()]),
  omp: (agent) => piSession(agent, join(homedir(), ".omp", "agent", "sessions")),
  pi: (agent) => piSession(agent, join(homedir(), ".pi", "agent", "sessions")),
  gjc: (agent) => piSession(agent, join(under(process.env.GJC_CODING_AGENT_DIR, ".gjc", "agent"), "sessions")),
  // The file name holds only the first 8 characters of the id; the full id is in the first line.
  async gemini(agent) {
    const tmp = join(under(process.env.GEMINI_CLI_HOME && join(process.env.GEMINI_CLI_HOME, ".gemini"), ".gemini"), "tmp");
    const files = await readdir(tmp, { recursive: true }).catch(() => [] as string[]);
    for (const id of agent.sessionIds) {
      for (const file of files) {
        if (file.includes(`${sep}chats${sep}`) && file.endsWith(`-${id.slice(0, 8)}.jsonl`) && (await startsWith(join(tmp, file), id))) return join(tmp, file);
      }
    }
    return undefined;
  },
  qoder: (agent) => scan(agent, join(under(process.env.QODER_CONFIG_DIR, ".qoder"), "projects"), (id) => `${id}.jsonl`),
  "qwen-code": (agent) => scan(agent, join(under(process.env.QWEN_RUNTIME_DIR || process.env.QWEN_HOME, ".qwen"), "projects"), (id) => join("chats", `${id}.jsonl`)),
  copilot: (agent) => firstExisting(agent.sessionIds.map((id) => join(under(process.env.COPILOT_HOME, ".copilot"), "session-state", id, "events.jsonl"))),
  muse: (agent) => scan(agent, xdgData("muse", "sessions"), (id) => join(id, "session.jsonl")),
  cline(agent) {
    const sessions = process.env.CLINE_SESSION_DATA_DIR
      || (process.env.CLINE_DATA_DIR ? join(process.env.CLINE_DATA_DIR, "sessions") : join(under(process.env.CLINE_DIR, ".cline"), "data", "sessions"));
    return firstExisting(agent.sessionIds.map((id) => join(sessions, id, `${id}.messages.json`)));
  },
  devin: (agent) => firstExisting(agent.sessionIds.map((id) => xdgData("devin", "cli", "sessions", id, "log.jsonl"))),
  // Droid versions differ on which of the two directories holds the session files.
  "factory-droid": async (agent) =>
    (await scan(agent, join(homedir(), ".factory", "sessions"), (id) => `${id}.settings.json`))
    ?? scan(agent, join(homedir(), ".factory", "projects"), (id) => `${id}.settings.json`),
  // The v2 session log, then the usage file older fx versions wrote.
  fx(agent) {
    const sessions = join(under(process.env.FX_HOME, ".fx"), "sessions");
    return firstExisting(agent.sessionIds.flatMap((id) => [join(sessions, "v2", id, "log.jsonl"), join(sessions, id, "usage-v2.json")]));
  },
  goose: () => firstExisting([process.env.GOOSE_PATH_ROOT ? join(process.env.GOOSE_PATH_ROOT, "data", "sessions", "sessions.db") : xdgData("goose", "sessions", "sessions.db")]),
  // shortcut: named profiles (profiles/<name>/state.db) are not searched, add them if someone runs Hermes with one.
  hermes: () => firstExisting([join(under(process.env.HERMES_HOME, ".hermes"), "state.db")]),
  junie: (agent) => firstExisting(agent.sessionIds.map((id) => join(homedir(), ".junie", "sessions", id, "events.jsonl"))),
  kilo: () => firstExisting([xdgData("kilo", process.env.KILO_DB || "kilo.db")]),
  "minimax-code": () => firstExisting([join(under(process.env.MINIMAX_DATA_DIR || process.env.MAVIS_DATA_DIR, ".minimax"), "v2", "sqlite", "runtime-state.sqlite")]),
  // shortcut: only the unified layout is read, add the older session_<date>_<id8> directories if someone still has them.
  "mistral-vibe": (agent) => firstExisting(agent.sessionIds.map((id) => join(under(process.env.VIBE_HOME, ".vibe"), "logs", "session", "unified", id))),
};

export function claudeProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

export async function findTranscript(agent: LiveAgent): Promise<string | undefined> {
  if (agent.provider === "claude") {
    const projects = join(claudeHome(), "projects");
    for (const id of agent.sessionIds) {
      const guess = join(projects, claudeProjectDir(agent.cwd), `${id}.jsonl`);
      if (await exists(guess)) return guess;
    }
    for (const dir of await readdir(projects).catch(() => [] as string[])) {
      for (const id of agent.sessionIds) {
        const path = join(projects, dir, `${id}.jsonl`);
        if (await exists(path)) return path;
      }
    }
    return undefined;
  }
  if (agent.provider === "antigravity") {
    const brain = join(antigravityHome(), "brain");
    for (const id of agent.sessionIds) {
      const path = join(brain, id, ".system_generated", "logs", "transcript.jsonl");
      if (await exists(path)) return path;
    }
    return undefined;
  }
  const locate = locators[agent.provider];
  if (locate) return locate(agent);
  const sessions = join(codexHome(), "sessions");
  const files = await readdir(sessions, { recursive: true }).catch(() => [] as string[]);
  const match = files.find((file) => agent.sessionIds.some((id) => file.endsWith(`-${id}.jsonl`)));
  return match && join(sessions, match);
}
