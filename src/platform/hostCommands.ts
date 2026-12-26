import { create } from "zustand";
import { useRemote } from "./remote";

/** A phone connects to a desktop or directly to a host without entering desktop remote mode. */
type PairedHost = { connection?: number; view?: number; commands: string[]; host: boolean };
export const usePairedHost = create<PairedHost | null>(() => null);

const projects = new WeakMap<PairedHost, { commands: string[] }>();

/** One paired desktop may forward successive projects to different servers. */
export function resetPairedProject(session: PairedHost) {
  projects.set(session, { commands: session.commands });
}

/** The connection that owns project commands. Local builds have all their own commands. */
export function commandSession() {
  const paired = usePairedHost.getState();
  return useRemote.getState().session ?? (paired && (projects.get(paired) ?? paired));
}

export function hostSupports(command: string) {
  const session = commandSession();
  return !session || session.commands.includes(command);
}
