import type { AgentEntry, AgentPermissionOption } from "@/bindings";
import { tx } from "@/platform/i18n";

export type PermissionEntry = Extract<AgentEntry, { type: "permission" }>;

/** Questions, forms, and URL elicitations are answered in a card above the composer, not with the request's options. */
export const asksInCard = (entry: PermissionEntry) =>
  !!entry.questions?.length || !!entry.form || !!entry.urlElicitation;

export function permissionDetails(entry: PermissionEntry, provider = "Codex") {
  if (entry.options.some((option) => option.id === "codex-trust-project")) {
    return { title: tx("Trust Project in Codex"), command: undefined, detail: entry.title };
  }
  // The backend names the command from the request's structured input; the title is the
  // agent's own words and never makes a request a command.
  const command = entry.command ?? undefined;
  return {
    command,
    title: command ? tx`${provider} wants to run a command` : tx("Allow tool call?"),
    detail: command ?? entry.title,
  };
}

/** Keep the permission scope explicit; the option id is sent back unchanged. */
export function permissionOption(option: AgentPermissionOption, command: boolean) {
  const stop = option.id === "cancel" || /decline and stop/i.test(option.name);
  let label = option.name;
  if (option.id === "codex-trust-project") label = tx("Trust Project in Codex");
  else if (option.id === "codex-keep-untrusted") label = tx("Keep Untrusted");
  else if (stop) label = tx("Decline and Stop");
  else if (option.kind === "allow_always") {
    label = /for (this |the )?session/i.test(option.name) ? tx("Allow for This Session") : tx("Always Allow");
  } else if (option.kind === "reject_always") label = tx("Always Decline");
  else if (command || /^(allow( once)?|accept|decline|reject)$/i.test(option.name)) {
    if (option.kind === "allow_once") label = tx("Allow Once");
    else if (option.kind === "reject_once") label = tx("Decline");
  }
  return {
    label,
    variant:
      option.kind === "allow_once"
        ? ("primary" as const)
        : stop || option.kind === "reject_always"
          ? ("ghost" as const)
          : ("secondary" as const),
  };
}

export function permissionResult(entry: PermissionEntry) {
  if (entry.chosen === "Cancelled") return { label: tx("Cancelled"), allowed: false };
  if (entry.chosen === "Skipped") return { label: tx("Skipped"), allowed: false };
  if (asksInCard(entry)) {
    if (entry.chosen === "Opened link") return { label: tx("Opened link"), allowed: true };
    const declined = entry.options.some((o) => o.name === entry.chosen && o.kind.startsWith("reject"));
    return declined ? { label: tx("Declined"), allowed: false } : { label: entry.chosen, allowed: true };
  }
  const option = entry.options.find((o) => o.name === entry.chosen);
  const allowed = option?.kind.startsWith("allow") ?? false;
  const labels: Record<string, string> = {
    allow_once: tx("Allowed once"),
    allow_always: /for (this |the )?session/i.test(option?.name ?? "")
      ? tx("Allowed for this session")
      : tx("Always allowed"),
    reject_once: tx("Declined"),
    reject_always: tx("Always declined"),
  };
  return { label: option ? (labels[option.kind] ?? entry.chosen) : entry.chosen, allowed };
}

export function commandPrefix(command: string) {
  return `${command.trim().split(/\s/)[0] ?? ""} …`;
}

/**
 * Whether a permission entry produces no row in the conversation stream:
 * pending non-question requests wait in the pinned card above the composer, and
 * settled plain approvals (including legacy whitelisted records) are redundant beside the tool call itself.
 * Denials, blocks, cancellations, and interactive prompts stay visible.
 */
export function isHiddenPermission(entry: AgentEntry): boolean {
  if (entry.type !== "permission") return false;
  if (!entry.chosen) return !entry.questions?.length;
  if (asksInCard(entry)) return false;
  return permissionResult(entry).allowed || entry.chosen.endsWith(" (whitelisted)");
}
