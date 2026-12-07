/** Run configurations of commands agents run through the IDE's MCP server (`run_command`). */
import type { IpcPath, McpAgentRunTarget, RunConfig } from "@/bindings";
import { workflowSettings } from "@/platform/workflowSettings";

/** Names the agent tab a run belongs to; the backend logs it for the agent. */
export const AGENT_PARAM = "mcp.agentRun";
/** Settings › Tools › Terminal › Shell path, which the backend runs the command line with. */
const SHELL_PARAM = "mcp.agentShell";
const TARGET_PARAM = "mcp.agentTarget";

/** The agent tab name of a configuration, or `null` for any other run. */
export function agentName(config: Pick<RunConfig, "params">): string | null {
  return config.params?.[AGENT_PARAM] ?? null;
}

/**
 * The command line and approved execution target of agent tab `name`. The console shows output
 * from the process's pipes and sends the user's input lines.
 */
export function agentConfig(
  name: string,
  command: string,
  cwd: IpcPath,
  env: Record<string, string>,
  target: McpAgentRunTarget,
): RunConfig {
  const terminal = workflowSettings().terminal;
  return {
    id: `mcp-agent:${name}`,
    name,
    kind: "shell",
    command,
    args: [],
    cwd,
    env: { ...terminal.env, ...env },
    detected: false,
    isTest: false,
    debugAdapter: null,
    allowParallel: true,
    params: {
      [AGENT_PARAM]: name,
      [SHELL_PARAM]: terminal.shellPath,
      [TARGET_PARAM]: JSON.stringify(target),
    },
    // The backend starts the shell or Dev Containers CLI on this machine.
    target: "",
  };
}
