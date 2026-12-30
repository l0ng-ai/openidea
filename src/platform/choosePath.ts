import { isTauri } from "@/platform/ipc";
import { isRemoteWindow } from "@/platform/remote";
import type { DialogFilter, SaveDialogOptions } from "@/platform/dialog";
import { isWebMode } from "@/platform/webBridge";

export interface ChoosePathOptions {
  directory: boolean;
  title?: string;
  defaultPath?: string;
  filters?: DialogFilter[];
}

interface SinglePathOptions extends ChoosePathOptions {
  /** Browse this SSH configuration before a project is open. */
  ssh?: string;
  /** The native dialog can select files or directories, but not both at once. */
  allowDirectory?: boolean;
  /** Answer with a chosen symbolic link itself, not its target: a virtual environment's `python` is one. */
  keepLinks?: boolean;
}

export interface HostPathOptions extends SinglePathOptions {
  multiple?: boolean;
  save?: boolean;
  signal?: AbortSignal;
}

type HostChooser = (opts: HostPathOptions) => Promise<string[] | null>;
let hostChooser: HostChooser | null = null;

const shouldUseHostChooser = () => isRemoteWindow() || isWebMode() || otherMachine;

/**
 * Registers the in-app chooser that browses the remote host (the workbench's, in `inputDialogs`):
 * the desktop's own dialog would show this machine's files.
 */
export function registerHostPathChooser(chooser: HostChooser): () => void {
  hostChooser = chooser;
  return () => {
    if (hostChooser === chooser) hostChooser = null;
  };
}

/** Every command runs on another machine without a window of its own there (a paired phone). */
let otherMachine = false;

export function setCommandsRunElsewhere(elsewhere: boolean) {
  otherMachine = elsewhere;
}

export const commandsRunElsewhere = () => otherMachine;

/**
 * File / folder chooser for a path on the host this window's commands run on: the desktop's dialog
 * locally, the in-app chooser in a remote or web-server window. Null when cancelled or outside Tauri.
 */
export async function choosePath(opts: SinglePathOptions, signal?: AbortSignal): Promise<string | null> {
  if (!isTauri() || signal?.aborted) return null;
  if (opts.ssh || opts.allowDirectory || shouldUseHostChooser())
    return (await hostChooser?.({ ...opts, signal }))?.[0] ?? null;
  // Lazy on purpose: loading platform/dialog starts its GTK capability probe at module load.
  const { open } = await import("@/platform/dialog");
  if (signal?.aborted) return null;
  const picked = await open({ ...opts, multiple: false, defaultPath: opts.defaultPath || undefined });
  return (Array.isArray(picked) ? picked[0] : picked) ?? null;
}

/** Pick multiple existing paths on the project host; with `allowDirectory`, files and folders together. */
export async function choosePaths(opts: SinglePathOptions): Promise<string[]> {
  if (!isTauri()) return [];
  if (opts.allowDirectory || shouldUseHostChooser()) return (await hostChooser?.({ ...opts, multiple: true })) ?? [];
  const { open } = await import("@/platform/dialog");
  const picked = await open({ ...opts, multiple: true });
  return typeof picked === "string" ? [picked] : (picked ?? []);
}

/** Choose a destination on the project host and confirm replacement if it exists. */
export async function chooseSavePath(opts: SaveDialogOptions, signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return null;
  if (shouldUseHostChooser())
    return (await hostChooser?.({ ...opts, directory: false, save: true, ...(signal && { signal }) }))?.[0] ?? null;
  const { save } = await import("@/platform/dialog");
  return signal?.aborted ? null : save(opts);
}
