/**
 * Settings › Agents › General › Enable agents. Off, the backend starts no agent, the scheduler
 * runs no automation and the IDE MCP server stops; the frontend leaves out every agent action,
 * tool window, editor and menu item. The Agents settings pages stay, so it can be turned back on.
 */
import { useProject } from "./project";

export function agentsEnabled(): boolean {
  return useProject.getState().settings?.agents?.enabled !== false;
}

/** Runs `register` while agents are on and disposes what it registered while they are off. */
export function whileAgentsEnabled(register: () => () => void): () => void {
  let dispose: (() => void) | null = null;
  const sync = (on: boolean) => {
    if (on && !dispose) dispose = register();
    else if (!on && dispose) {
      dispose();
      dispose = null;
    }
  };
  sync(agentsEnabled());
  const off = useProject.subscribe((s, prev) => {
    if (s.settings !== prev.settings) sync(agentsEnabled());
  });
  return () => {
    off();
    dispose?.();
    dispose = null;
  };
}
