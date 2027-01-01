import type { ToolInfo } from "@/platform/ipc";
import type { ServerEntry } from "./serverConfig";

// Vue's hybrid service needs both the Vue server and its TypeScript plugin host.
export const VUE_LANGUAGE_SERVER = "vue-language-server";
export const VUE_HYBRID_SERVERS = new Set([VUE_LANGUAGE_SERVER, "vtsls"]);
/** The second choice of every web language. It serves Vue alone, without the two servers above. */
export const WEB_LS = "web-ls";

export type ServerChoiceValue = "auto" | "none" | string | null;

/** Reads the current radio selection from the existing `languageServers.<name>.enabled` toggles. */
export function serverChoiceValue(names: readonly string[], servers: Record<string, ServerEntry>): ServerChoiceValue {
  const enabled = names.filter((n) => servers[n]?.enabled !== false);
  if (enabled.length === names.length) return "auto";
  if (enabled.length === 0) return "none";
  if (enabled.length === 1) return enabled[0]!;
  return null;
}

/** Maps a radio choice onto per-candidate `enabled` toggles without introducing new settings keys. */
export function serverChoiceToggles(
  names: readonly string[],
  choice: "auto" | "none" | string,
): Array<{ name: string; enabled: boolean }> {
  return names.map((name) => ({ name, enabled: choice === "auto" || choice === name }));
}

/** Returns the candidate that will actually run given the enabled subset and install status. */
export function runningServer(members: readonly ToolInfo[], enabled: readonly string[]): ToolInfo | undefined {
  return members.find((t) => enabled.includes(t.name) && t.status !== "missing");
}
