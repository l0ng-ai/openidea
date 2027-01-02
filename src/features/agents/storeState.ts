/** Zustand state container for the Agents feature. */
import { useMemo } from "react";
import { create } from "zustand";
import { useFormFactor } from "@/platform/formFactor";
import type {
  AgentChange,
  AgentChanges,
  AgentEntry,
  AgentLimit,
  AgentModelCatalog,
  AgentProvider,
  AgentRecordedChange,
  AgentTask,
  ExternalSession,
} from "@/bindings";
import type { ComposerDraft } from "./composerModel";
import { EMPTY_ORGANIZE, type TaskOrganize } from "./organize";
import type { SessionScope } from "./sessionListOptions";
import {
  HISTORY_KEY,
  HOME,
  PINNED_MODELS_KEY,
  SESSION_LOCATION_KEY,
  load,
  loadHiddenProviders,
  loadSavedComposerDrafts,
  loadSavedStashes,
  lastDraft,
  type Draft,
  type QueuedEditState,
  type SessionLocation,
  type StashedPrompt,
} from "./storePersistence";

export type { Draft, QueuedEditState, SessionLocation, StashedPrompt };
export { HOME };

/** Where sessions open now: on a phone always its Agents page, never an editor tab. */
export function sessionLocation(): SessionLocation {
  return useFormFactor.getState().formFactor === "phone" ? "toolWindow" : useAgents.getState().sessionLocation;
}

/** Native account reports span sessions. A CLI may switch accounts with its model. */
export function limitKey(provider: string, task?: string | null, model?: string | null) {
  return task ? provider + "\0" + JSON.stringify([task, model ?? null]) : provider;
}

export interface AgentsState {
  loaded: boolean;
  /** Tasks running a `!` command from their composer. */
  shellRunning: Set<string>;
  /** Why the tasks could not be loaded. */
  error: string | null;
  tasks: Map<string, AgentTask>;
  quietTasks: Set<string>;
  /** Tasks with unseen replies or status changes in this project. */
  unread: Set<string>;
  /** Entries of the tasks (and subagents) opened in this window, by `entriesKey`. */
  entries: Map<string, AgentEntry[]>;
  /**
   * Bumped for each conversation whose streamed text grew an entry in place: `entries` keeps its
   * identity there, so its subscribers read the conversation again when this changes. Mutated in
   * place (like `scrollPositions`) so a streamed chunk stays O(1).
   */
  entryRevisions: Map<string, number>;
  /** Local echoes while an idle task accepts its next message. Never part of backend history. */
  pendingPrompts: Map<string, Extract<AgentEntry, { type: "user" }>>;
  entryLoads: Map<string, { error: string | null }>;
  changes: Map<string, AgentChange[]>;
  /** Files recorded as edited by the task from its own history, independent of Git status. */
  recordedChanges: Map<string, AgentRecordedChange[]>;
  /** The task's uncommitted changes and commits, when the Changes pane groups by commit. */
  groupedChanges: Map<string, AgentChanges>;
  /** What the task's last turn changed, when the Changes pane shows that. */
  turnChanges: Map<string, AgentChange[]>;
  /** The copies to or from the checkout under way: whose, and of which files (`null`: all). */
  copies: readonly { task: string; paths: readonly string[] | null }[];
  /** Scroll position and follow-output preference by conversation, shared by both hosts. */
  scrollPositions: Map<string, { top: number; stick: boolean; from?: number }>;
  providers: AgentProvider[];
  hiddenProviders: string[];
  modelCatalogs: Map<string, AgentModelCatalog>;
  modelRequests: Set<string>;
  /** Last New Task discovery target, so another model never inherits its error/cooldown. */
  modelRequestTargets: Map<string, string | null>;
  /** The usage limits each agent last reported for its account, by provider. */
  limits: Map<string, AgentLimit[]>;
  limitInfo: Map<string, { plan?: string | null; updated: number }>;
  draft: Draft;
  composers: Map<string, ComposerDraft>;
  /** Active non-destructive edits of queued messages, preserving any in-progress draft. */
  queuedEdits: Map<string, QueuedEditState>;
  /** Saved prompt stashes shared across composers, newest first. */
  stashes: StashedPrompt[];
  /** The composer typed in last: where "Send to Agent" adds references. */
  lastComposer: string;
  /** First messages of past tasks, newest first (New Task page ↑). */
  history: string[];
  /** The user's groups and pins of the tool window's list. */
  organize: TaskOrganize;
  /** Desktop cache key of the task list. Phones and auxiliary windows use the host only. */
  organizeRoot: string | null;
  /** Sessions on this machine that no task holds yet (#312). */
  external: ExternalSession[];
  /** Which scope `external` was listed for; the dialog reloads when another one is chosen. */
  externalScope: SessionScope;
  /** Why the external sessions could not be listed. */
  externalError: string | null;
  /** The Import Sessions dialog is open. */
  importOpen: boolean;
  /** External sessions being imported (`provider:sessionId`), so none is imported twice. */
  importing: ReadonlySet<string>;
  /** The composer asked to take focus (`seq` tells repeated requests apart). */
  focus: { key: string; seq: number } | null;
  /** Task shown inside the Agents tool window instead of an editor tab. */
  docked: string | null;
  /** Subagent the docked session shows, when the list or a card sent it there. */
  dockedSubagent: string | null;
  /** Desktop tab order, by task id or HOME. Only the selected conversation is mounted. */
  dockedTabs: string[];
  sessionLocation: SessionLocation;
  lastTask: string | null;
  homeOpen: boolean;
  /** The group the New Task page starts its task in, set by that group's New Task. */
  homeGroup: { id: string } | null;
  pinnedModels: string[];
}

export const useAgents = create<AgentsState>(() => ({
  loaded: false,
  shellRunning: new Set(),
  error: null,
  tasks: new Map(),
  quietTasks: new Set(),
  unread: new Set(),
  entries: new Map(),
  entryRevisions: new Map(),
  pendingPrompts: new Map(),
  entryLoads: new Map(),
  changes: new Map(),
  recordedChanges: new Map(),
  groupedChanges: new Map(),
  turnChanges: new Map(),
  copies: [],
  providers: [],
  hiddenProviders: loadHiddenProviders(),
  limits: new Map(),
  limitInfo: new Map(),
  modelCatalogs: new Map(),
  modelRequests: new Set(),
  modelRequestTargets: new Map(),
  draft: lastDraft(),
  composers: loadSavedComposerDrafts(),
  queuedEdits: new Map(),
  stashes: loadSavedStashes(),
  lastComposer: HOME,
  history: load<string[]>(HISTORY_KEY, []),
  organize: EMPTY_ORGANIZE,
  organizeRoot: null,
  external: [],
  externalScope: "project",
  externalError: null,
  importOpen: false,
  importing: new Set(),
  focus: null,
  docked: null,
  dockedSubagent: null,
  dockedTabs: [],
  sessionLocation: load<unknown>(SESSION_LOCATION_KEY, null) === "toolWindow" ? "toolWindow" : "editor",
  lastTask: null,
  homeOpen: false,
  homeGroup: null,
  pinnedModels: load<string[]>(PINNED_MODELS_KEY, []),
  scrollPositions: new Map(),
}));

/** A prompt rewrite or generated commit message isn't a conversation the user can open. */
export function useListedTasks() {
  const tasks = useAgents((s) => s.tasks);
  const quiet = useAgents((s) => s.quietTasks);
  return useMemo(() => {
    if (!quiet.size) return tasks;
    const listed = new Map(tasks);
    for (const id of quiet) listed.delete(id);
    return listed;
  }, [tasks, quiet]);
}
