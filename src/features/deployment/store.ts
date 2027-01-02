/** Session state of the deployment feature: the Sync dialog, the SSH secret prompt and the Remote Host tree. */
import { create } from "zustand";
import {
  commands,
  type IrohHostInfo,
  type TransferReport,
  type ResolvedMapping,
  type RemoteEntry,
  type RequestId,
  type SyncEntry,
} from "@/platform/ipc";
import type { FocusedPart, SyncChoice } from "./model";

export const REMOTE_HOST_WINDOW = "remoteHost";

export interface SyncDialogState {
  server: string;
  serverName: string;
  /** Absolute local paths selected for comparison. */
  paths: string[];
  skipped: TransferReport["errors"];
  request: RequestId | null;
  entries: SyncEntry[] | null;
  error: string | null;
  choices: Record<string, SyncChoice>;
  hideSame: boolean;
  running: boolean;
}

export interface SecretPrompt {
  ssh: string;
  message: string;
  resolve: (answer: { secret: string; save: boolean } | null) => void;
}

/** Remote Host tool window, per server: resolved root, loaded folders, expanded folders. */
export interface RemoteTreeState {
  source: string | null;
  root: string | null;
  mappings: ResolvedMapping[];
  error: string | null;
  listings: Record<string, RemoteEntry[]>;
  folderErrors: Record<string, string>;
  expanded: ReadonlySet<string>;
  /**
   * The listings come from the desktop's tree cache (#8688) and are read again once the server
   * answers: when they were saved. File operations wait for the live tree.
   */
  cached: { savedAtMs: number | null } | null;
}

interface DeploymentState {
  sync: SyncDialogState | null;
  secret: SecretPrompt | null;
  /** Which workbench part had focus last (targets of actions run from Find Action). */
  part: FocusedPart;
  /** Server, direct SSH, or paired P2P target id shown in the Remote Host tool window. */
  remoteServer: string | null;
  /** Navigated root paths for direct SSH and P2P targets (keyed by target id). */
  customRoots: Record<string, string>;
  /** Desktop-paired P2P (iroh) remote hosts available to browse in local windows. */
  irohHosts: IrohHostInfo[];
  trees: Record<string, RemoteTreeState>;
}

export const useDeployment = create<DeploymentState>(() => ({
  sync: null,
  secret: null,
  part: null,
  remoteServer: null,
  customRoots: {},
  irohHosts: [],
  trees: {},
}));

/** Reloads paired P2P hosts from the desktop backend (cleared when unavailable, e.g. remote/web windows). */
let irohRefreshGeneration = 0;

export async function refreshIrohHosts(enabled: boolean): Promise<IrohHostInfo[]> {
  const generation = ++irohRefreshGeneration;
  if (!enabled) {
    if (useDeployment.getState().irohHosts.length) useDeployment.setState({ irohHosts: [] });
    return [];
  }
  const hosts = await commands.irohHosts().catch(() => [] as IrohHostInfo[]);
  if (generation === irohRefreshGeneration) useDeployment.setState({ irohHosts: hosts });
  return hosts;
}

export function setCustomRoot(targetId: string, path: string) {
  useDeployment.setState((s) => ({ customRoots: { ...s.customRoots, [targetId]: path } }));
}

export const EMPTY_TREE: RemoteTreeState = {
  source: null,
  root: null,
  mappings: [],
  error: null,
  listings: {},
  folderErrors: {},
  expanded: new Set(),
  cached: null,
};

export function patchTree(
  server: string,
  patch: Partial<RemoteTreeState> | ((t: RemoteTreeState) => Partial<RemoteTreeState>),
) {
  useDeployment.setState((s) => {
    const current = s.trees[server] ?? EMPTY_TREE;
    const next = typeof patch === "function" ? patch(current) : patch;
    return { trees: { ...s.trees, [server]: { ...current, ...next } } };
  });
}

export function patchSync(patch: Partial<SyncDialogState>) {
  useDeployment.setState((s) => (s.sync ? { sync: { ...s.sync, ...patch } } : {}));
}

const secretQueue: SecretPrompt[] = [];

function showNextSecretPrompt() {
  const next = secretQueue.shift() ?? null;
  useDeployment.setState({ secret: next });
}

/** Dismisses the active SSH secret prompt and any queued prompts (e.g. on window close). */
export function dismissSecretPrompts() {
  const queued = secretQueue.splice(0);
  useDeployment.getState().secret?.resolve(null);
  for (const prompt of queued) prompt.resolve(null);
}

type SecretAnswer = { secret: string; save: boolean } | null;

/** Prompts shown or queued, by SSH configuration: concurrent requests for one configuration share an answer. */
const pendingSecrets = new Map<string, Promise<SecretAnswer>>();

/**
 * Asks for the password / passphrase of SSH configuration `ssh`. Prompts for different
 * configurations queue FIFO; a request for a configuration already being asked about waits
 * for that prompt's answer instead of asking again.
 */
export function promptSecret(ssh: string, message: string): Promise<SecretAnswer> {
  const pending = pendingSecrets.get(ssh);
  if (pending) return pending;
  const prompt = new Promise<SecretAnswer>((resolve) => {
    let settled = false;
    const entry: SecretPrompt = {
      ssh,
      message,
      resolve: (answer) => {
        if (settled) return;
        settled = true;
        pendingSecrets.delete(ssh);
        if (useDeployment.getState().secret === entry) showNextSecretPrompt();
        resolve(answer);
      },
    };
    if (useDeployment.getState().secret) {
      secretQueue.push(entry);
    } else {
      useDeployment.setState({ secret: entry });
    }
  });
  pendingSecrets.set(ssh, prompt);
  return prompt;
}
