import type { RunConfig } from "@/platform/ipc";

/** Marks a process the IDE runs for itself; agents don't see it among the user's runs (`HELPER_PARAM` in the backend). */
const HELPER_PARAM = "mcp.helperRun";

/** `config` for a start without a tab in the Run tool window. */
export function helperRun(config: RunConfig): RunConfig {
  return { ...config, params: { ...config.params, [HELPER_PARAM]: "true" } };
}
