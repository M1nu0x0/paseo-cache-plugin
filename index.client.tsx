import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { PluginButton, PluginButtonContentProps, PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { cacheStatsRpc, type AgentCache } from "./shared/cache";
import { detailLines, pillLabel } from "./shared/format";

const REFRESH_MS = 15_000;

export default function contribute(client: PluginClientContext) {
  const pills = new Map<string, PluginButtonRegistration>();
  const latest = new Map<string, AgentCache>();
  let refreshing = false;
  let disposed = false;

  function Details({ agentId, theme }: PluginButtonContentProps & { agentId: string }) {
    const [now, setNow] = useState(Date.now());
    useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
    const stats = latest.get(agentId);
    return (
      <View style={{ padding: 12, gap: 4 }}>
        {stats && detailLines(stats, now).map((line) => <Text key={line} style={{ color: theme.colors.foreground }}>{line}</Text>)}
      </View>
    );
  }

  function button(stats: AgentCache): PluginButton {
    const now = Date.now();
    return {
      title: detailLines(stats, now).join("\n"),
      label: pillLabel(stats, now),
      icon: stats.provider === "claude" ? "Timer" : "Database",
      behavior: { kind: "popover", Content: (props) => <Details {...props} agentId={stats.agentId} /> },
    };
  }

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    let agents: AgentCache[];
    try { ({ agents } = await client.rpc(cacheStatsRpc, {})); } catch { return; } finally { refreshing = false; }
    if (disposed) return;
    for (const stats of agents) {
      latest.set(stats.agentId, stats);
      const pill = pills.get(stats.agentId);
      if (pill) { const { title, label } = button(stats); pill.update({ title, label }); }
      else pills.set(stats.agentId, client.addComposerPill({ id: "prompt-cache", workspaceId: stats.workspaceId, agentId: stats.agentId, button: button(stats) }));
    }
    for (const [agentId, pill] of pills) {
      if (agents.some((stats) => stats.agentId === agentId)) continue;
      pill.remove(); pills.delete(agentId); latest.delete(agentId);
    }
  }

  void refresh();
  const timer = setInterval(refresh, REFRESH_MS);
  return () => {
    disposed = true;
    clearInterval(timer);
    pills.forEach((pill) => pill.remove());
    pills.clear();
  };
}
