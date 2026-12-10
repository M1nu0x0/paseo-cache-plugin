import { readdir, access } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Provider } from "./usage";

type PaseoApi = PluginHandlerContext["paseo"];

export interface LiveAgent {
  id: string;
  workspaceId: string;
  provider: Provider;
  cwd: string;
  sessionIds: string[];
}

const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const codexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");
const antigravityHome = () => process.env.ANTIGRAVITY_HOME || join(homedir(), ".gemini", "antigravity-cli");

// shortcut: preview-channel builds name the file opencode-<channel>.db and are not found, add them if someone runs one.
const opencodeDb = () => resolve(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", process.env.OPENCODE_DB || "opencode.db");

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

function normalizeProvider(provider: unknown): Provider | undefined {
  if (provider === "claude" || provider === "codex" || provider === "opencode") return provider;
  if (provider === "antigravity" || provider === "agy") return "antigravity";
  return undefined;
}

export function extractSessionIds(provider: Provider, persistence: any): string[] {
  if (provider !== "antigravity") {
    return [...new Set([persistence?.sessionId, persistence?.nativeHandle].filter((id): id is string => typeof id === "string" && id.length > 0))];
  }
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
  return [...new Set(candidates.filter((id): id is string => typeof id === "string" && id !== "." && id !== ".." && SAFE_SEGMENT.test(id)))];
}

/** Unarchived Claude, Codex, Antigravity, and OpenCode agents, from the daemon's public agent list. */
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
      if (sessionIds.length) agents.push({ id: agent.id, workspaceId: agent.workspaceId, provider, cwd: persistence.metadata?.cwd ?? agent.cwd, sessionIds });
    }
    cursor = pageInfo.hasMore ? pageInfo.nextCursor ?? undefined : undefined;
  } while (cursor);
  return agents;
}

const exists = (path: string) => access(path).then(() => true, () => false);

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
  if (agent.provider === "opencode") {
    const db = opencodeDb();
    return (await exists(db)) ? db : undefined;
  }
  const sessions = join(codexHome(), "sessions");
  const files = await readdir(sessions, { recursive: true }).catch(() => [] as string[]);
  const match = files.find((file) => agent.sessionIds.some((id) => file.endsWith(`-${id}.jsonl`)));
  return match && join(sessions, match);
}
