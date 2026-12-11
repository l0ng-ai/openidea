/**
 * Settings › Agents › General › Enable agents. Off, the backend starts no agent, cancels running
 * turns and pauses scheduled automations; the frontend leaves out every agent action, tool window,
 * editor and menu item. The Agents settings pages stay, so it can be turned back on.
 */
import { useProject } from "./project";

export function agentsEnabled(): boolean {
  return useProject.getState().settings?.agents?.enabled !== false;
}

/** Runs `register` while agents are `on` (or off) and disposes what it registered otherwise. */
export function whileAgents(on: boolean, register: () => () => void): () => void {
  let dispose: (() => void) | null = null;
  const sync = () => {
    const active = agentsEnabled() === on;
    if (active && !dispose) dispose = register();
    else if (!active && dispose) {
      dispose();
      dispose = null;
    }
  };
  sync();
  const off = useProject.subscribe((s, prev) => {
    if (s.settings !== prev.settings) sync();
  });
  return () => {
    off();
    dispose?.();
    dispose = null;
  };
}
