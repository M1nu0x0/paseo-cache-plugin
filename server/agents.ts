import { readdir, readFile, access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Provider } from "./usage";

export interface LiveAgent {
  id: string;
  workspaceId: string;
  provider: Provider;
  cwd: string;
  sessionIds: string[];
}

const paseoHome = () => process.env.PASEO_HOME || join(homedir(), ".paseo");
const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const codexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");
const antigravityHome = () => process.env.ANTIGRAVITY_HOME || join(homedir(), ".gemini", "antigravity-cli");

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

function normalizeProvider(provider: unknown): Provider | undefined {
  if (provider === "claude" || provider === "codex") return provider;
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

/** Unarchived Claude, Codex, and Antigravity agents from the daemon's agent records on this host. */
export async function listAgents(): Promise<LiveAgent[]> {
  const root = join(paseoHome(), "agents");
  const files = await readdir(root, { recursive: true }).catch(() => [] as string[]);
  const agents = await Promise.all(files.filter((file) => file.endsWith(".json")).map(async (file) => {
    try {
      const record = JSON.parse(await readFile(join(root, file), "utf8"));
      const provider = normalizeProvider(record.provider);
      if (record.archivedAt || !provider || !record.workspaceId) return null;
      const persistence = record.persistence ?? {};
      const sessionIds = extractSessionIds(provider, persistence);
      if (!sessionIds.length) return null;
      return { id: record.id, workspaceId: record.workspaceId, provider, cwd: persistence.metadata?.cwd ?? record.cwd, sessionIds } as LiveAgent;
    } catch {
      return null;
    }
  }));
  return agents.filter((agent): agent is LiveAgent => agent !== null);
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
  const sessions = join(codexHome(), "sessions");
  const files = await readdir(sessions, { recursive: true }).catch(() => [] as string[]);
  const match = files.find((file) => agent.sessionIds.some((id) => file.endsWith(`-${id}.jsonl`)));
  return match && join(sessions, match);
}
