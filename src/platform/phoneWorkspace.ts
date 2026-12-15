import { create } from "zustand";
import type { AgentInboxId } from "@/bindings";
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

export interface TaskTarget {
  task: string;
  request?: AgentInboxId;
}

interface ActiveWorkspace {
  current: Workspace | null;
  previous: Workspace | null;
  viewingTask: string | null;
  target: TaskTarget | "pending" | null;
}

export const useActiveWorkspace = create<ActiveWorkspace>(() => ({
  current: null,
  previous: null,
  viewingTask: null,
  target: null,
}));
