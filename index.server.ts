import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { findTranscript, listAgents, type LiveAgent } from "./server/agents";
import { emptyState, readAppended, snapshotReader, type UsageState } from "./server/usage";
import { cacheStatsRpc, type AgentCache } from "./shared/cache";

const MISS_RETRY_MS = 60_000;
// A new session id on the same agent must resolve a new transcript.
const keyOf = (agent: LiveAgent) => `${agent.id}:${agent.sessionIds.join(",")}`;

export default function contribute(server: PluginServerContext) {
  const paths = new Map<string, string>();
  const misses = new Map<string, number>();
  const states = new Map<string, UsageState>();
  let queue: Promise<unknown> = Promise.resolve();

  async function collect(paseo: PluginHandlerContext["paseo"]) {
    const agents = await listAgents(paseo);
    const keys = new Set(agents.map(keyOf));
    for (const map of [paths, misses]) for (const key of map.keys()) if (!keys.has(key)) map.delete(key);
    const live = new Set(paths.values());
    for (const path of states.keys()) if (!live.has(path)) states.delete(path);

    const results = await Promise.all(agents.map(async (agent): Promise<AgentCache | null> => {
      const key = keyOf(agent);
      let path = paths.get(key);
      if (!path) {
        if (Date.now() - (misses.get(key) ?? 0) < MISS_RETRY_MS) return null;
        path = await findTranscript(agent);
        if (!path) { misses.set(key, Date.now()); return null; }
        paths.set(key, path);
      }
      try {
        const snapshot = snapshotReader(agent.provider, path);
        if (snapshot) {
          // Agents can share one database, so nothing is kept in `states`, which is keyed by path.
          const totals = await snapshot(path, agent.sessionIds);
          return totals ? { agentId: agent.id, workspaceId: agent.workspaceId, provider: agent.provider, ...totals } : null;
        }
        const state = await readAppended(path, agent.provider, states.get(path) ?? emptyState());
        states.set(path, state);
        // Qoder writes zeros for its managed models; a pill with no numbers says nothing.
        if (agent.provider === "qoder" && !state.input && !state.output) return null;
        return {
          agentId: agent.id, workspaceId: agent.workspaceId, provider: agent.provider,
          input: state.input, cached: state.cached, output: state.output,
          ...(agent.provider === "claude" && state.ttlSeconds && state.lastAt ? { ttlSeconds: state.ttlSeconds, lastAt: state.lastAt } : {}),
        };
      } catch {
        paths.delete(key);
        return null;
      }
    }));
    return { agents: results.filter((agent): agent is AgentCache => agent !== null) };
  }

  // Clients poll on their own timers; concurrent reads of one state would advance its offset twice.
  server.handle(cacheStatsRpc, (_input, { paseo }) => {
    const run = queue.then(() => collect(paseo));
    queue = run.catch(() => {});
    return run;
  });

  return () => { states.clear(); };
}
