/** What `@` names in a swarm's composer: its members, the agents a member can be, the machines. */
import { useEffect, useMemo } from "react";
import { formatMessage, useTx } from "@/platform/i18n";
import type { ComposerMention } from "./Composer";
import { agentIcon, useAgents } from "./store";
import { loadMachines, useSwarm, useSwarms } from "./swarm";

export function useSwarmMentions(on: boolean, swarmId?: string | null): ComposerMention[] | undefined {
  const tx = useTx();
  const providers = useAgents((s) => s.providers);
  const hidden = useAgents((s) => s.hiddenProviders);
  const machines = useSwarms((s) => s.machines);
  const swarm = useSwarm(swarmId);
  useEffect(() => {
    if (on) void loadMachines().catch(() => undefined);
  }, [on]);
  return useMemo(() => {
    if (!on) return undefined;
    const members: ComposerMention[] = (swarm?.members ?? [])
      .filter((m) => !m.removed && m.name !== "coordinator")
      .map((m) => ({
        group: "members",
        name: m.name,
        detail: m.owns || undefined,
        icon: agentIcon(m.provider, providers),
      }));
    if (members.length) members.push({ group: "members", name: "all", detail: tx("Every member") });
    const agents: ComposerMention[] = providers
      .filter((p) => p.installed && !hidden.includes(p.id))
      .map((p) => ({ group: "agents", name: p.id, detail: p.name, icon: agentIcon(p.id, providers) }));
    const places: ComposerMention[] = machines
      .filter((m) => m.enabled && (m.id !== "local" || machines.some((o) => o.id !== "local" && o.enabled)))
      .map((m) => ({
        group: "machines",
        name: m.handle,
        detail: formatMessage(tx("{label} · {free} of {parallel} free"), {
          label: m.id === "local" ? tx("This Computer") : m.label,
          free: Math.max(0, m.parallel - m.working),
          parallel: m.parallel,
        }),
        icon: "toolwindow-terminal",
      }));
    return [...members, ...agents, ...places];
  }, [on, swarm, providers, hidden, machines, tx]);
}
