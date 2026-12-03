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

/** Unarchived Claude and Codex agents from the daemon's agent records on this host. */
export async function listAgents(): Promise<LiveAgent[]> {
  const root = join(paseoHome(), "agents");
  const files = await readdir(root, { recursive: true }).catch(() => [] as string[]);
  const agents = await Promise.all(files.filter((file) => file.endsWith(".json")).map(async (file) => {
    try {
      const record = JSON.parse(await readFile(join(root, file), "utf8"));
      if (record.archivedAt || (record.provider !== "claude" && record.provider !== "codex") || !record.workspaceId) return null;
      const persistence = record.persistence ?? {};
      const sessionIds = [...new Set([persistence.sessionId, persistence.nativeHandle].filter((id) => typeof id === "string" && id))];
      if (!sessionIds.length) return null;
      return { id: record.id, workspaceId: record.workspaceId, provider: record.provider, cwd: persistence.metadata?.cwd ?? record.cwd, sessionIds } as LiveAgent;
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
  const sessions = join(codexHome(), "sessions");
  const files = await readdir(sessions, { recursive: true }).catch(() => [] as string[]);
  const match = files.find((file) => agent.sessionIds.some((id) => file.endsWith(`-${id}.jsonl`)));
  return match && join(sessions, match);
}
