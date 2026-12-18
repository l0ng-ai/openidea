import { create } from "zustand";
import type { RecentProject } from "./ipc";

export interface PhoneHost {
  id: string;
  name: string;
  host: boolean;
  transport: "iroh" | "ssh";
  home?: string;
  synced?: number;
  connected?: boolean;
  relayed?: boolean;
  rttMs?: number;
}

/** Only the desktop app owns the remote project router. SSH always reaches a standalone server. */
export function isPairedDesktop(peer: Pick<PhoneHost, "host" | "transport">) {
  return !peer.host && peer.transport === "iroh";
}

/** A location belongs to a specific first hop, even for a desktop's remote projects. */
export interface Workspace extends RecentProject {
  key: string;
  hostId: string;
  hostName: string;
  transport: PhoneHost["transport"];
  via?: string;
  displayPath: string;
  pinned: boolean;
  open: boolean;
  synced: number;
}

/** A permission or question in an agent task's conversation. */
export type TaskRequest = { type: "permission"; id: number } | { type: "question"; id: string };

export interface TaskTarget {
  task: string;
  request?: TaskRequest;
}

interface ActiveWorkspace {
  current: Workspace | null;
  previous: Workspace | null;
  viewingTask: string | null;
  target: TaskTarget | null;
}

export const useActiveWorkspace = create<ActiveWorkspace>(() => ({
  current: null,
  previous: null,
  viewingTask: null,
  target: null,
}));
