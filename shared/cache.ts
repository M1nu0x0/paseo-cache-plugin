import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const agentCacheSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string(),
  provider: z.enum(["claude", "codex", "antigravity", "opencode"]),
  /** Session totals. `input` includes cached tokens, so hit rate is cached / input. */
  input: z.number(),
  cached: z.number(),
  output: z.number(),
  /** Claude only: TTL of the latest cache write, and when the last main-thread reply landed (epoch ms). */
  ttlSeconds: z.number().optional(),
  lastAt: z.number().optional(),
});
export type AgentCache = z.output<typeof agentCacheSchema>;

export const cacheStatsRpc = defineRpc({
  name: "cache.stats",
  input: z.object({}),
  output: z.object({ agents: z.array(agentCacheSchema) }),
});
