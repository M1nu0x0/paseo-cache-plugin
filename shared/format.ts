import type { AgentCache } from "./cache";

export function compact(tokens: number): string {
  if (tokens >= 1e6) return `${(tokens / 1e6).toFixed(1)}M`;
  if (tokens >= 1e3) return `${(tokens / 1e3).toFixed(1)}k`;
  return String(tokens);
}

export function hitRate(stats: AgentCache): string {
  return stats.input > 0 ? `${((stats.cached / stats.input) * 100).toFixed(1)}%` : "–";
}

/** `42m/1h`, `40s/5m`, `cold/1h`; undefined for Codex, Antigravity, OpenCode, or before the first cache write. */
export function ttlText(stats: AgentCache, now: number): string | undefined {
  if (stats.provider !== "claude" || !stats.ttlSeconds || !stats.lastAt) return undefined;
  const kind = stats.ttlSeconds >= 3600 ? "1h" : "5m";
  const left = Math.floor(stats.ttlSeconds - (now - stats.lastAt) / 1000);
  if (left <= 0) return `cold/${kind}`;
  return `${left >= 60 ? `${Math.floor(left / 60)}m` : `${left}s`}/${kind}`;
}

export function pillLabel(stats: AgentCache, now: number): string {
  const ttl = ttlText(stats, now);
  return ttl ? `${ttl} · ${hitRate(stats)}` : `${hitRate(stats)} hit`;
}

export function detailLines(stats: AgentCache, now: number): string[] {
  const ttl = ttlText(stats, now);
  return [
    ...(ttl ? [`TTL ${ttl.replace("/", " left of ")}`] : []),
    `Hit rate ${hitRate(stats)}`,
    `Cached ${compact(stats.cached)}`,
    `In ${compact(stats.input)} (includes cached)`,
    `Out ${compact(stats.output)}`,
  ];
}
