/** The New Task page's agent picker. */
import type { AgentProvider } from "@/bindings";
import type { tx as Tx } from "@/platform/i18n";
import type { SelectOption } from "@/ui";
import { providerLogo } from "./model";

/** Picker entry that opens Settings › Agents › Agent Setup. */
export const ADD_AGENT = "__addAgent__";

/**
 * Installed agents first; the rest under a "Not installed" title, with the command they
 * need; then More agents…. Registry agents show their version, or the update on offer.
 */
export function providerOptions(providers: readonly AgentProvider[], tx: typeof Tx): SelectOption[] {
  const version = (p: AgentProvider) =>
    p.source.kind !== "registry" ? undefined : p.source.update ? tx`${p.source.update} available` : p.source.version;
  const installed = providers.filter((p) => p.installed);
  const missing = providers.filter((p) => !p.installed);
  return [
    ...installed.map((p) => ({
      value: p.id,
      verbatim: true,
      verbatimDetail: true,
      label: p.name,
      icon: providerLogo(p),
      detail: version(p),
    })),
    ...(missing.length ? [{ value: "__missing__", label: tx("Not installed"), section: true }] : []),
    ...missing.map((p) => ({
      value: p.id,
      verbatim: true,
      verbatimDetail: true,
      label: p.name,
      icon: providerLogo(p),
      detail: p.command,
    })),
    { value: ADD_AGENT, label: tx("More agents…") },
  ];
}
