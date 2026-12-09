/** Agent tasks of the open project, mirrored from `ide-agent` through `agentSubscribe`. */
import { useFormFactor } from "@/platform/formFactor";
import { Channel } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { create } from "zustand";
import type {
  AgentAcceptOutcome,
  AgentChange,
  AgentChanges,
  AgentChangesView,
  AgentCommand,
  AgentConfigOption,
  AgentConfigChoice,
  AgentEntry,
  AgentEvent,
  AgentImage,
  AgentLimit,
  AgentMemoryOverrides,
  AgentModelCatalog,
  AgentPrompt,
  AgentProvider,
  AgentQueued,
  AgentSkillMode,
  AgentTask,
  ExternalSession,
  Isolation,
  RequestId,
} from "@/bindings";
import { useChangesOptions } from "./changesOptions";
import { auxiliaryWindow, windowLabel } from "@/platform/auxWindow";
import { routeToWindow, taskWindowDraft, taskWindowFocused, updateTaskWindowDraft } from "./taskWindowRouting";
import { clearAgentTaskFontZoom, resetAllAgentFontZoom } from "./fontZoom";
import { clearDismissedAssets } from "./sessionAssetsModel";
import { useSkillsCatalog, useSkillsCatalogSync } from "./skillsModel";
import { basename, useProject } from "@/platform/project";
import { isRemoteWindow, projectLocation } from "@/platform/remote";
import { defaultTaskProject } from "./project";
import { call, commands, isTauri, nextRequestId } from "@/platform/ipc";
import { editorService, notifications, notifyTabTitlesChanged, toolWindowService } from "@/workbench/contributions";
import { tx } from "@/platform/i18n";
import { confirm, showError } from "@/workbench/messages";
import {
  approvalDefaults,
  canSend,
  shellCommand,
  cursorModelDefaults,
  emptyDraft,
  hasMention,
  isMentioned,
  isPerModelOption,
  mentionOf,
  referenceOf,
  toPrompt,
  type ComposerDraft,
  type FileRef,
} from "./composerModel";
import { highestImageNumber, prependImagePrompt, retainedImages } from "./composerImages";
import { withQuote } from "./conversation";
import { loadSwarms, onSwarmEvent, resetSwarms, stripSwarmCommand, swarmListTasks, useSwarms } from "./swarm";
import {
  EMPTY_ORGANIZE,
  PINNED_SECTION,
  canReorderTask,
  compactOrder,
  customSection,
  loadOrganize,
  pruneOrganize,
  removeFromOrder,
  reorderGroupsInOrganize,
  reorderTaskInOrganize,
  saveOrganize,
  type OrganizeGroup,
  type TaskOrganize,
} from "./organize";
import {
  CHANGES_KIND,
  SWARM_KIND,
  swarmKey,
  HOME_KEY,
  HOME_KIND,
  SESSION_KIND,
  TOOL_WINDOW,
  appendEntry,
  appendEntryInPlace,
  changesKey,
  entriesKey,
  isBusy,
  isInterrupted,
  isWaitingForNetwork,
  providerIcon,
  sessionKey,
  upsertEntry,
} from "./model";

/** New Task page settings (its text lives in the `HOME` composer). */
export interface Draft {
  projectRoot?: string | null;
  provider: string;
  /** Settings chosen for the next task, by option id (reset when the agent changes). */
  config: Record<string, string>;
  /** Thinking-level choices by model value for this provider. */
  thoughtLevels?: Record<string, Record<string, string>>;
  isolation: Isolation;
  /** The user picked `isolation`: otherwise a task runs in the local checkout. */
  isolationChosen?: boolean;
  /** `null`: the current branch. */
  base: string | null;
  /** Existing managed worktree path to reuse instead of creating a new one (`isolation === "worktree"`). */
  worktreePath?: string | null;
  /** Per-session MCP server enable/disable overrides (`server_name` -> `enabled`) for the next task. */
  mcpOverrides?: Record<string, boolean>;
  /** Per-session skill modes (`skill name` -> mode) for the next task. */
  skillOverrides?: Record<string, AgentSkillMode>;
  /** Per-session memory overrides for the next task. */
  memoryOverrides?: AgentMemoryOverrides;
  /** The next task coordinates a swarm. */
  swarm?: boolean;
}

/** Composer key of the New Task page; sessions use their task id. */
export const HOME = "home";

export type SessionLocation = "editor" | "toolWindow";

/** Where sessions open now: on a phone always its Agents page, never an editor tab. */
export function sessionLocation(): SessionLocation {
  return useFormFactor.getState().formFactor === "phone" ? "toolWindow" : useAgents.getState().sessionLocation;
}

export interface QueuedEditState {
  original: AgentQueued;
  stashed: ComposerDraft | null;
}

export interface StashedPrompt {
  id: string;
  text: string;
  files: FileRef[];
  /** Retained in memory for the session; stripped from localStorage to respect quota. */
  images?: AgentImage[];
  savedAtMs: number;
}

interface AgentsState {
  loaded: boolean;
  /** Tasks running a `!` command from their composer. */
  shellRunning: Set<string>;
  /** Why the tasks could not be loaded. */
  error: string | null;
  tasks: Map<string, AgentTask>;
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
  /** The task's uncommitted changes and commits, when the Changes pane groups by commit. */
  groupedChanges: Map<string, AgentChanges>;
  /** What the task's last turn changed, when the Changes pane shows that. */
  turnChanges: Map<string, AgentChange[]>;
  /** Scroll position and follow-output preference by conversation, shared by both hosts. */
  scrollPositions: Map<string, { top: number; stick: boolean }>;
  providers: AgentProvider[];
  modelCatalogs: Map<string, AgentModelCatalog>;
  modelRequests: Set<string>;
  /** Last New Task discovery target, so another model never inherits its error/cooldown. */
  modelRequestTargets: Map<string, string | null>;
  /** The usage limits each agent last reported for its account, by provider. */
  limits: Map<string, AgentLimit[]>;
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
  /** Project the organize state belongs to (its storage key); null until the tasks load. */
  organizeRoot: string | null;
  /** Sessions on this machine that no task holds yet (#312). */
  external: ExternalSession[];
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
  sessionLocation: SessionLocation;
  lastTask: string | null;
  homeOpen: boolean;
  pinnedModels: string[];
}

const DRAFT_KEY = "openidea.agents.draft.v2";
const COMPOSER_DRAFTS_KEY = "openidea.agents.composers.v1";
const STASHES_KEY = "openidea.agents.stashes.v1";
const MAX_SAVED_DRAFTS = 50;
const MAX_SAVED_DRAFT_CHARS = 120_000;
const MAX_STASHES = 50;
const HISTORY_KEY = "openidea.agents.history.v1";
const HISTORY_SIZE = 50;
const SESSION_LOCATION_KEY = "openidea.agents.sessionLocation.v1";
const PINNED_MODELS_KEY = "openidea.agents.pinnedModels.v1";

function load<T>(key: string, fallback: T): T {
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(key) ?? "null") as T | null;
    return saved ?? fallback;
  } catch {
    return fallback;
  }
}

function save(key: string, value: unknown) {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable */
  }
}

interface SavedComposerDraft {
  targetProvider?: string;
  targetConfig?: AgentConfigChoice[];
  text: string;
  files: FileRef[];
}

/** Loads persisted text/file drafts from localStorage (images are omitted to respect storage quota). */
export function loadSavedComposerDrafts(): Map<string, ComposerDraft> {
  const saved = load<Record<string, SavedComposerDraft>>(COMPOSER_DRAFTS_KEY, {});
  const out = new Map<string, ComposerDraft>();
  if (!saved || typeof saved !== "object") return out;
  for (const [key, entry] of Object.entries(saved)) {
    if (!entry || typeof entry.text !== "string") continue;
    const files = Array.isArray(entry.files)
      ? entry.files.filter(
          (f): f is FileRef => !!f && typeof f === "object" && typeof f.path === "string" && typeof f.rel === "string",
        )
      : [];
    const draft: ComposerDraft = {
      text: entry.text,
      files,
      images: [],
      ...(typeof entry.targetProvider === "string" && { targetProvider: entry.targetProvider }),
      ...(Array.isArray(entry.targetConfig) && {
        targetConfig: entry.targetConfig.filter((c) => c && typeof c.id === "string" && typeof c.value === "string"),
      }),
    };
    if (canSend(draft) && draft.text.length <= MAX_SAVED_DRAFT_CHARS) out.set(key, draft);
    if (out.size >= MAX_SAVED_DRAFTS) break;
  }
  return out;
}

const COMPOSER_SAVE_DEBOUNCE_MS = 350;
let pendingComposerDrafts: Map<string, ComposerDraft> | null = null;
let composerSaveTimer: ReturnType<typeof setTimeout> | null = null;

function writeComposerDrafts(composers: Map<string, ComposerDraft>) {
  const entries: [string, SavedComposerDraft][] = [];
  for (const [key, draft] of composers) {
    if (
      key.startsWith("edit:") ||
      (!draft.text.trim() && !draft.files.some((f) => f.attached)) ||
      draft.text.length > MAX_SAVED_DRAFT_CHARS
    ) {
      continue;
    }
    entries.push([
      key,
      { text: draft.text, files: draft.files, targetProvider: draft.targetProvider, targetConfig: draft.targetConfig },
    ]);
  }
  const trimmed = entries.slice(-MAX_SAVED_DRAFTS);
  save(COMPOSER_DRAFTS_KEY, Object.fromEntries(trimmed));
}

/** Immediately writes any debounced composer draft changes to localStorage. */
export function flushComposerDrafts() {
  if (composerSaveTimer !== null) {
    clearTimeout(composerSaveTimer);
    composerSaveTimer = null;
  }
  if (!pendingComposerDrafts) return;
  const toSave = pendingComposerDrafts;
  pendingComposerDrafts = null;
  writeComposerDrafts(toSave);
}

function scheduleSaveComposerDrafts(composers: Map<string, ComposerDraft>) {
  pendingComposerDrafts = composers;
  if (composerSaveTimer !== null) clearTimeout(composerSaveTimer);
  composerSaveTimer = setTimeout(() => {
    composerSaveTimer = null;
    const toSave = pendingComposerDrafts;
    pendingComposerDrafts = null;
    if (toSave) writeComposerDrafts(toSave);
  }, COMPOSER_SAVE_DEBOUNCE_MS);
}

function saveComposerDraftsImmediate(composers: Map<string, ComposerDraft>) {
  if (composerSaveTimer !== null) {
    clearTimeout(composerSaveTimer);
    composerSaveTimer = null;
  }
  pendingComposerDrafts = null;
  writeComposerDrafts(composers);
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushComposerDrafts);
}

function saveStashes(stashes: readonly StashedPrompt[]) {
  // Omit base64 images from localStorage to respect storage quota while keeping them in memory.
  save(
    STASHES_KEY,
    stashes.map(({ images: _images, ...persisted }) => persisted),
  );
}

export function loadSavedStashes(): StashedPrompt[] {
  const saved = load<StashedPrompt[]>(STASHES_KEY, []);
  if (!Array.isArray(saved)) return [];
  return saved
    .filter(
      (s): s is StashedPrompt =>
        !!s &&
        typeof s === "object" &&
        typeof s.id === "string" &&
        typeof s.text === "string" &&
        typeof s.savedAtMs === "number",
    )
    .map((s) => ({
      id: s.id,
      text: s.text,
      files: Array.isArray(s.files)
        ? s.files.filter(
            (f): f is FileRef =>
              !!f && typeof f === "object" && typeof f.path === "string" && typeof f.rel === "string",
          )
        : [],
      savedAtMs: s.savedAtMs,
    }))
    .slice(0, MAX_STASHES);
}

const fallbackDraft: Draft = {
  provider: "claude",
  config: {},
  isolation: "local",
  base: null,
};

/**
 * The saved New Task settings. A worktree is used only when the user picked it: drafts
 * saved before that choice was recorded carried the old default (`worktree`) instead.
 */
export function savedDraft(saved: Partial<Draft>): Draft {
  const { worktreePath: _ignored, ...rest } = saved;
  const draft = { ...fallbackDraft, ...rest, worktreePath: null, swarm: false };
  return draft.isolationChosen ? draft : { ...draft, isolation: "local" };
}

export const useAgents = create<AgentsState>(() => ({
  loaded: false,
  shellRunning: new Set(),
  error: null,
  tasks: new Map(),
  unread: new Set(),
  entries: new Map(),
  entryRevisions: new Map(),
  pendingPrompts: new Map(),
  entryLoads: new Map(),
  changes: new Map(),
  groupedChanges: new Map(),
  turnChanges: new Map(),
  providers: [],
  limits: new Map(),
  modelCatalogs: new Map(),
  modelRequests: new Set(),
  modelRequestTargets: new Map(),
  draft: savedDraft(load<Partial<Draft>>(DRAFT_KEY, {})),
  composers: loadSavedComposerDrafts(),
  queuedEdits: new Map(),
  stashes: loadSavedStashes(),
  lastComposer: HOME,
  history: load<string[]>(HISTORY_KEY, []),
  organize: EMPTY_ORGANIZE,
  organizeRoot: null,
  external: [],
  externalError: null,
  importOpen: false,
  importing: new Set(),
  focus: null,
  docked: null,
  sessionLocation: load<unknown>(SESSION_LOCATION_KEY, null) === "toolWindow" ? "toolWindow" : "editor",
  lastTask: null,
  homeOpen: false,
  pinnedModels: load<string[]>(PINNED_MODELS_KEY, []),
  scrollPositions: new Map(),
}));

export function togglePinnedModel(modelValue: string) {
  const current = useAgents.getState().pinnedModels;
  const next = current.includes(modelValue) ? current.filter((m) => m !== modelValue) : [...current, modelValue];
  useAgents.setState({ pinnedModels: next });
  save(PINNED_MODELS_KEY, next);
}

export function updateDraft(patch: Partial<Draft>) {
  const current = useAgents.getState().draft;
  if (patch.provider && patch.provider !== current.provider) draftGeneration++;
  const draft = {
    ...current,
    ...(patch.provider && patch.provider !== current.provider ? { thoughtLevels: {} } : {}),
    ...patch,
  };
  useAgents.setState({ draft });
  // Never persist `worktreePath` across reloads: worktrees may be deleted or pruned between sessions.
  const { worktreePath: _ephemeral, ...persisted } = draft;
  save(DRAFT_KEY, persisted);
}

/** What Settings › Agents says new tasks of `provider` start with, by option id. */
export const providerDefaults = (provider: string | undefined): Record<string, string> =>
  (provider && useProject.getState().settings?.agents?.defaults?.[provider]) || {};

/** The logo of agent `id`: a copy of a built-in agent shows the logo of the agent it copies. */
export const agentIcon = (id: string, providers: readonly AgentProvider[] = useAgents.getState().providers) =>
  providerIcon(id, providers.find((p) => p.id === id)?.base);

/**
 * New Task settings use the authoritative catalog, retaining an explicitly selected
 * model even if it disappears so the user must choose its replacement.
 */
export function draftConfig(
  provider: AgentProvider | undefined,
  draft: Draft | AgentConfigChoice[],
  defaults: Record<string, string> = providerDefaults(provider?.id),
  newTaskApprovals: "bypass" | "ask" = useProject.getState().settings?.agents?.newTaskApprovals ?? "bypass",
): AgentConfigOption[] {
  const choices = Array.isArray(draft) ? Object.fromEntries(draft.map((c) => [c.id, c.value])) : draft.config;
  const catalog = provider && useAgents.getState().modelCatalogs.get(provider.id);
  const offered = catalog?.config ?? provider?.config ?? [];
  const priorModel = provider?.config?.find((o) => o.category === "model");
  const source =
    priorModel && choices[priorModel.id] !== undefined && !offered.some((o) => o.category === "model")
      ? [...offered, { ...priorModel, values: [] }]
      : offered;
  const base = source.filter((o) => !isPerModelOption(o));
  const approvals = approvalDefaults(base, newTaskApprovals);
  const config = base.map((o) => {
    const explicit = choices[o.id];
    const choice = explicit ?? defaults[o.id] ?? approvals[o.id];
    return {
      ...o,
      defaultValue: o.defaultValue ?? o.current,
      current:
        o.category === "model" && explicit !== undefined
          ? explicit
          : choice !== undefined && o.values.some((v) => v.value === choice)
            ? choice
            : o.current,
    };
  });
  const model = config.find((o) => o.category === "model")?.current;
  if (model) {
    config.push(
      ...(draftModelSettings(
        (catalog ?? provider)?.thoughtLevels?.[model],
        Array.isArray(draft) ? choices : draft.thoughtLevels?.[model],
        defaults,
        provider?.base ?? provider?.id,
      ) ?? []),
    );
  }
  return config;
}

export function draftModelSettings(
  options: AgentConfigOption[] | undefined,
  choices: Record<string, string> | undefined,
  defaults: Record<string, string>,
  providerId?: string,
) {
  if (!options) return undefined;
  const modelDefaults = cursorModelDefaults(providerId, options);
  return options.map((o) => {
    const choice = choices?.[o.id] ?? defaults[o.id] ?? modelDefaults[o.id];
    return {
      ...o,
      defaultValue: o.defaultValue ?? o.current,
      current: choice !== undefined && o.values.some((v) => v.value === choice) ? choice : o.current,
    };
  });
}

export function setDraftOption(id: string, value: string) {
  const { draft } = useAgents.getState();
  const config = draftConfig(selectedProvider(), draft);
  const model = config.find((o) => o.category === "model")?.current;
  const target = config.find((o) => o.id === id);
  if (model && target && isPerModelOption(target)) {
    updateDraft({
      thoughtLevels: {
        ...draft.thoughtLevels,
        [model]: { ...draft.thoughtLevels?.[model], [id]: value },
      },
    });
  } else {
    updateDraft({ config: { ...draft.config, [id]: value } });
  }
}

export const composerDraft = (key: string) =>
  taskWindowDraft(key) ?? useAgents.getState().composers.get(key) ?? emptyDraft();

export function updateComposer(key: string, patch: Partial<ComposerDraft>) {
  if (patch.text !== undefined || patch.images !== undefined) {
    const draft = composerDraft(key);
    const images = retainedImages(patch.text ?? draft.text, patch.images ?? draft.images);
    const imageSequence = highestImageNumber(images, draft.imageSequence);
    if (images !== draft.images || imageSequence) {
      patch = { ...patch, images, ...(imageSequence && { imageSequence }) };
    }
  }
  if (updateTaskWindowDraft(key, patch)) {
    useAgents.setState({ lastComposer: key });
    return;
  }
  useAgents.setState((s) => {
    const composers = new Map(s.composers);
    const next: ComposerDraft = {
      ...(s.composers.get(key) ?? emptyDraft()),
      ...patch,
    };
    composers.set(key, next);
    if (!key.startsWith("edit:")) {
      const empty = !next.text.trim() && !next.files.some((f) => f.attached);
      if (empty) saveComposerDraftsImmediate(composers);
      else scheduleSaveComposerDrafts(composers);
    }
    return {
      composers,
      ...(key.startsWith("edit:") ? {} : { lastComposer: key }),
    };
  });
}

/** Drops an ephemeral composer draft (such as an inline message edit) without touching storage. */
export function removeComposerDraft(key: string) {
  useAgents.setState((s) => {
    if (!s.composers.has(key)) return s;
    const composers = new Map(s.composers);
    composers.delete(key);
    return { composers };
  });
}

/** Clears any active queued-message edit state for `task` (e.g. when composer is consumed or stashed). */
export function clearQueuedEdit(task: string) {
  useAgents.setState((s) => {
    if (!s.queuedEdits.has(task)) return s;
    const queuedEdits = new Map(s.queuedEdits);
    queuedEdits.delete(task);
    return { queuedEdits };
  });
}

/** Stashes the current draft from composer `key` and clears the composer. */
export function stashComposerDraft(key: string): StashedPrompt | null {
  const draft = composerDraft(key);
  if (!draft.text.trim() && !draft.files.some((f) => f.attached) && draft.images.length === 0) return null;
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const entry: StashedPrompt = {
    id,
    text: draft.text,
    files: draft.files,
    ...(draft.images.length > 0 ? { images: draft.images } : {}),
    savedAtMs: Date.now(),
  };
  useAgents.setState((s) => {
    const stashes = [entry, ...s.stashes].slice(0, MAX_STASHES);
    saveStashes(stashes);
    const queuedEdits = s.queuedEdits.has(key) ? new Map(s.queuedEdits) : s.queuedEdits;
    queuedEdits.delete(key);
    return { stashes, queuedEdits };
  });
  updateComposer(key, emptyDraft());
  focusComposer(key);
  return entry;
}

/** Restores a stashed prompt into composer `key`, stashing any existing unsent draft first. */
export function restoreStashedPrompt(key: string, stashId: string): boolean {
  const target = useAgents.getState().stashes.find((s) => s.id === stashId);
  if (!target) return false;
  const current = composerDraft(key);
  const swap: StashedPrompt | null =
    current.text.trim() || current.files.some((f) => f.attached) || current.images.length > 0
      ? {
          id:
            typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
              ? crypto.randomUUID()
              : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          text: current.text,
          files: current.files,
          ...(current.images.length > 0 ? { images: current.images } : {}),
          savedAtMs: Date.now(),
        }
      : null;
  useAgents.setState((s) => {
    const remaining = s.stashes.filter((entry) => entry.id !== stashId);
    const stashes = (swap ? [swap, ...remaining] : remaining).slice(0, MAX_STASHES);
    saveStashes(stashes);
    const queuedEdits = s.queuedEdits.has(key) ? new Map(s.queuedEdits) : s.queuedEdits;
    queuedEdits.delete(key);
    return { stashes, queuedEdits };
  });
  updateComposer(key, { text: target.text, files: target.files, images: target.images ?? [] });
  focusComposer(key);
  return true;
}

/** Deletes a saved prompt stash by id. */
export function deleteStashedPrompt(stashId: string) {
  useAgents.setState((s) => {
    const stashes = s.stashes.filter((entry) => entry.id !== stashId);
    if (stashes.length === s.stashes.length) return s;
    saveStashes(stashes);
    return { stashes };
  });
}

/** An acknowledgement consumes only the submitted revision, in the same project connection. */
function clearSubmittedComposer(key: string, submitted: ComposerDraft, started: number) {
  useAgents.setState((s) => {
    if (generation !== started) return s;
    const queuedEdit = s.queuedEdits.get(key);
    const queuedEdits = queuedEdit ? new Map(s.queuedEdits) : s.queuedEdits;
    if (queuedEdit) queuedEdits.delete(key);
    if (s.composers.get(key) !== submitted) {
      return queuedEdit ? { queuedEdits } : s;
    }
    const composers = new Map(s.composers);
    composers.set(key, queuedEdit?.stashed ?? emptyDraft());
    saveComposerDraftsImmediate(composers);
    return { composers, queuedEdits };
  });
}

/** Session tabs on screen; a task can be shown in more than one split. */
const visible = new Map<string, number>();
const windowFocused = () => document.visibilityState !== "hidden" && document.hasFocus();
const viewing = (task: string) => (visible.has(task) && windowFocused()) || taskWindowFocused(task);

function setUnread(task: string, value: boolean, syncBackend = true) {
  const s = useAgents.getState();
  if (s.unread.has(task) === value) return;
  const unread = new Set(s.unread);
  if (value) unread.add(task);
  else {
    unread.delete(task);
    if (syncBackend && isTauri()) void commands.agentMarkRead?.(task)?.catch(() => {});
  }
  useAgents.setState({ unread });
}

/** Marks tasks read or unread from the list's menu. */
export function setTasksUnread(tasks: readonly string[], value: boolean) {
  for (const task of tasks) setUnread(task, value);
}

function markUnread(task: string) {
  const current = useAgents.getState().tasks.get(task);
  if (current && current.status !== "archived" && !viewing(task) && !quietTasks.has(task)) setUnread(task, true);
}

/** Tasks the IDE runs on its own account (a generated commit message): no notifications, no unread mark. */
const quietTasks = new Set<string>();

export function runQuietly(task: string): () => void {
  quietTasks.add(task);
  setUnread(task, false);
  return () => void quietTasks.delete(task);
}

export function markVisible(task: string): () => void {
  visible.set(task, (visible.get(task) ?? 0) + 1);
  const read = () => {
    if (viewing(task)) setUnread(task, false);
  };
  read();
  window.addEventListener("focus", read);
  document.addEventListener("visibilitychange", read);
  return () => {
    const count = (visible.get(task) ?? 1) - 1;
    if (count) visible.set(task, count);
    else visible.delete(task);
    window.removeEventListener("focus", read);
    document.removeEventListener("visibilitychange", read);
  };
}

let generation = 0;
let draftGeneration = 0;
const modelFlights = new Map<string, { launch: string; generation: number; draftGeneration: number | null }>();

const selectedProvider = () => {
  const { providers, draft } = useAgents.getState();
  return providers.find((p) => p.id === draft.provider) ?? providers[0];
};

const launchKey = (provider: AgentProvider) =>
  JSON.stringify([provider.program, provider.args, provider.env, provider.installed]);

function applyModelCatalog(catalog: AgentModelCatalog) {
  useAgents.setState((s) => {
    const previous = s.modelCatalogs.get(catalog.provider);
    const model = (previous?.config ?? s.providers.find((p) => p.id === catalog.provider)?.config)?.find(
      (o) => o.category === "model",
    );
    const config =
      model && !catalog.config.some((o) => o.category === "model")
        ? [...catalog.config, { ...model, current: null, values: [] }]
        : catalog.config;
    return { modelCatalogs: new Map(s.modelCatalogs).set(catalog.provider, { ...catalog, config }) };
  });
}

/** Refresh the New Task agent, including settings for the draft's selected model. */
export async function refreshModels(
  provider = selectedProvider()?.id,
  force = true,
  model?: string | null,
): Promise<void> {
  const selected = selectedProvider();
  if (!provider || !selected?.installed || selected.id !== provider || useProject.getState().project?.trusted === false)
    return;
  model ??= draftConfig(selected, useAgents.getState().draft).find((o) => o.category === "model")?.current ?? null;
  await refreshProviderModels(selected, force, model, draftGeneration);
}

/** Refresh any installed provider's model catalog and optional per-model settings. */
export async function refreshModelsForProvider(
  providerId: string,
  force = true,
  model: string | null = null,
): Promise<void> {
  const provider = useAgents.getState().providers.find((p) => p.id === providerId);
  if (!provider?.installed || useProject.getState().project?.trusted === false) return;
  await refreshProviderModels(provider, force, model, null);
}

/** Discover switch candidates without using or updating the session's settings. */
export async function refreshTaskModels(id: string, force = true, model: string | null = null): Promise<void> {
  const { tasks, providers } = useAgents.getState();
  const task = tasks.get(id);
  if (!task || task.status === "archived" || (!task.model && !task.config.some((o) => o.category === "model"))) return;
  const provider = providers.find((p) => p.id === task.provider);
  if (!provider?.installed || useProject.getState().project?.trusted === false) return;
  await refreshProviderModels(provider, force, model, null);
}

async function refreshProviderModels(
  selected: AgentProvider,
  force: boolean,
  model: string | null,
  draftGen: number | null,
): Promise<void> {
  const provider = selected.id;
  const state = useAgents.getState();
  const catalog = state.modelCatalogs.get(provider);
  const missingModelSettings =
    model !== null && !Object.hasOwn(catalog?.thoughtLevels ?? selected.thoughtLevels ?? {}, model);
  const requestTarget = state.modelRequestTargets.get(provider);
  const launch = launchKey(selected);
  const pending = modelFlights.get(provider);
  if (
    pending?.launch === launch &&
    pending.generation === generation &&
    (draftGen === null || pending.draftGeneration === null || pending.draftGeneration === draftGen)
  ) {
    // A chat joining a draft lookup still needs its result if the draft switches providers.
    if (draftGen === null) pending.draftGeneration = null;
    return;
  }
  if (
    catalog?.refreshing ||
    (force &&
      ((draftGen === null && model === null) ||
        requestTarget === undefined ||
        requestTarget === model ||
        (!missingModelSettings && !catalog?.error)) &&
      catalog?.retryAtMs != null &&
      catalog.retryAtMs > Date.now())
  )
    return;
  const gen = generation;
  const root = useProject.getState().project?.root;
  const flight = { launch, generation: gen, draftGeneration: draftGen };
  modelFlights.set(provider, flight);
  useAgents.setState((s) => ({
    modelRequests: new Set(s.modelRequests).add(provider),
    modelRequestTargets: new Map(s.modelRequestTargets).set(provider, model),
  }));
  const current = () => {
    const activeProvider = useAgents.getState().providers.find((p) => p.id === provider);
    return (
      gen === generation &&
      root === useProject.getState().project?.root &&
      (flight.draftGeneration === null ||
        (flight.draftGeneration === draftGeneration && selectedProvider()?.id === provider)) &&
      activeProvider !== undefined &&
      launchKey(activeProvider) === launch
    );
  };
  try {
    const result = await call(commands.agentRefreshModels(provider, force, model));
    // A streamed status/completion is newer than the snapshot returned by the command.
    if (current() && useAgents.getState().modelCatalogs.get(provider) === catalog) applyModelCatalog(result);
  } catch (e) {
    if (current() && useAgents.getState().modelCatalogs.get(provider) === catalog)
      applyModelCatalog({
        provider,
        config: catalog?.config ?? selected.config,
        thoughtLevels: catalog?.thoughtLevels ?? selected.thoughtLevels ?? {},
        refreshedAtMs: catalog?.refreshedAtMs ?? null,
        retryAtMs: catalog?.retryAtMs ?? null,
        refreshing: false,
        error: e instanceof Error ? e.message : String(e),
      });
  } finally {
    if (modelFlights.get(provider) === flight) {
      modelFlights.delete(provider);
      useAgents.setState((s) => {
        const modelRequests = new Set(s.modelRequests);
        modelRequests.delete(provider);
        return { modelRequests };
      });
    }
  }
}

/** Subscribes this window to the project's agents (again after the project changed). */
export async function connect(): Promise<void> {
  if (!isTauri()) return;
  const gen = ++generation;
  clearChangeRefreshes();
  const channel = new Channel<AgentEvent>();
  channel.onmessage = (e) => {
    if (gen === generation) onEvent(e);
  };
  let tasks: AgentTask[], providers: AgentProvider[];
  try {
    [tasks, providers] = await Promise.all([
      call(commands.agentSubscribe(channel, windowLabel())),
      useProject.getState().project?.trusted === false
        ? Promise.resolve([] as AgentProvider[])
        : call(commands.agentProviders()),
    ]);
  } catch (e) {
    if (gen === generation)
      useAgents.setState({
        loaded: true,
        error: e instanceof Error ? e.message : String(e),
      });
    return;
  }
  if (gen !== generation) return;
  const organizeRoot = projectLocation(useProject.getState().project?.root);
  const initialUnread = new Set<string>();
  for (const t of tasks) {
    if (t.unread && t.status !== "archived") {
      if (viewing(t.id)) {
        if (isTauri()) void commands.agentMarkRead?.(t.id)?.catch(() => {});
      } else {
        initialUnread.add(t.id);
      }
    }
  }
  useAgents.setState({
    loaded: true,
    error: null,
    tasks: new Map(tasks.map((t) => [t.id, t])),
    unread: initialUnread,
    entries: new Map(),
    entryRevisions: new Map(),
    pendingPrompts: new Map(),
    entryLoads: new Map(),
    changes: new Map(),
    groupedChanges: new Map(),
    turnChanges: new Map(),
    providers,
    organizeRoot,
    organize: pruneOrganize(loadOrganize(organizeRoot), tasks),
  });
  notifyTabTitlesChanged();
  void loadSwarms();
  if (
    !auxiliaryWindow() &&
    useProject.getState().project?.trusted !== false &&
    typeof (commands as Partial<typeof commands>).agentReconcileInterrupted === "function"
  ) {
    void reconcileInterruptedOnConnect(gen, organizeRoot);
  }
  // Restored tabs of tasks deleted meanwhile close, like editors of deleted files.
  const editors = editorService();
  for (const t of editors.openTabs?.() ?? []) {
    const task = (t.input.data as { task?: string } | undefined)?.task;
    if (
      (t.input.kind === SESSION_KIND || t.input.kind === CHANGES_KIND || t.input.kind === SWARM_KIND) &&
      task &&
      !useAgents.getState().tasks.has(task)
    )
      // oxlint-disable-next-line no-await-in-loop -- closeInput takes a tabs-state snapshot and may await guarded/busy closes; parallel closes could stack prompts/evictions
      await editors.closeInput?.(t.input.key);
  }
}

type EntryEvent = Extract<AgentEvent, { type: "entry" | "append" | "toolOutput" }>;

/** Entry events that arrived while their conversation loaded, applied on top of the copy it loads. */
const arrivedWhileLoading = new Map<string, EntryEvent[]>();

/** `entries` with the event applied; `null` when the copy can't take it. */
function applyEntryEvent(entries: AgentEntry[], e: EntryEvent): AgentEntry[] | null {
  if (e.type === "append" || e.type === "toolOutput") return appendEntry(entries, e.index, e.from, e.text);
  const have = entries[e.index];
  // Sent before the loaded copy was read: that copy already holds more of the message.
  if (
    have &&
    (have.type === "agent" || have.type === "thought") &&
    e.entry.type === have.type &&
    have.text.length > e.entry.text.length &&
    have.text.startsWith(e.entry.text)
  )
    return entries;
  return upsertEntry(entries, e.index, e.entry);
}

/** A conversation's streamed text grew in place: tell its subscribers to read it again. */
function bumpEntryRevision(key: string) {
  const revisions = useAgents.getState().entryRevisions;
  revisions.set(key, (revisions.get(key) ?? 0) + 1);
  // The map changed in place, so publish the state object to run the selectors.
  useAgents.setState({ entryRevisions: revisions });
}

function onEntryEvent(s: AgentsState, e: EntryEvent) {
  const key = entriesKey(e.task, e.subagent);
  if (s.entryLoads.get(key)?.error === null) {
    arrivedWhileLoading.set(key, [...(arrivedWhileLoading.get(key) ?? []), e]);
    return;
  }
  const current = s.entries.get(key);
  if (!current) return;
  if (e.type === "append" || e.type === "toolOutput") {
    // Streamed text writes into the conversation it grows: copying it per chunk is O(entries)
    // work and allocation. The revision tells subscribers to read the changed conversation instead.
    const changed = appendEntryInPlace(current, e.index, e.from, e.text);
    if (changed === null) void loadEntries(e.task, e.subagent);
    else if (changed) bumpEntryRevision(key);
    return;
  }
  const next = applyEntryEvent(current, e);
  if (!next) void loadEntries(e.task, e.subagent);
  else if (next !== current) useAgents.setState({ entries: new Map(s.entries).set(key, next) });
}

const CACHED_CLOSED_TASKS = 5;

/** Recent closed-task ids kept in memory so reopening a just-closed tab avoids refetching. */
const closedTaskMru: string[] = [];

function isTaskKey(key: string, taskId: string): boolean {
  return key === taskId || key.startsWith(`${taskId}/`);
}

function forgetClosed(taskId: string) {
  const idx = closedTaskMru.indexOf(taskId);
  if (idx >= 0) closedTaskMru.splice(idx, 1);
}

function clearTaskMaps(taskId: string) {
  forgetClosed(taskId);
  for (const key of [...arrivedWhileLoading.keys()]) {
    if (isTaskKey(key, taskId)) arrivedWhileLoading.delete(key);
  }
  // Mounted streams write into this map directly, so it is pruned in place rather than replaced.
  const positions = useAgents.getState().scrollPositions;
  for (const key of [...positions.keys()]) {
    if (isTaskKey(key, taskId)) positions.delete(key);
  }
  const revisions = useAgents.getState().entryRevisions;
  for (const key of [...revisions.keys()]) {
    if (isTaskKey(key, taskId)) revisions.delete(key);
  }
  cancelScheduledChanges(taskId);
  const last = changeRefreshes.get(taskId);
  if (last) last.cache.dropped = true;
}

function withoutTaskCache(s: AgentsState, taskId: string): Partial<AgentsState> | null {
  let entries: Map<string, AgentEntry[]> | undefined;
  for (const key of s.entries.keys()) {
    if (isTaskKey(key, taskId)) (entries ??= new Map(s.entries)).delete(key);
  }
  let entryLoads: Map<string, { error: string | null }> | undefined;
  for (const key of s.entryLoads.keys()) {
    if (isTaskKey(key, taskId)) (entryLoads ??= new Map(s.entryLoads)).delete(key);
  }
  let changes: Map<string, AgentChange[]> | undefined;
  if (s.changes.has(taskId)) {
    changes = new Map(s.changes);
    changes.delete(taskId);
  }
  let groupedChanges: Map<string, AgentChanges> | undefined;
  if (s.groupedChanges.has(taskId)) {
    groupedChanges = new Map(s.groupedChanges);
    groupedChanges.delete(taskId);
  }
  let turnChanges: Map<string, AgentChange[]> | undefined;
  if (s.turnChanges.has(taskId)) {
    turnChanges = new Map(s.turnChanges);
    turnChanges.delete(taskId);
  }
  if (!entries && !entryLoads && !changes && !groupedChanges && !turnChanges) return null;
  return {
    ...(entries ? { entries } : {}),
    ...(entryLoads ? { entryLoads } : {}),
    ...(changes ? { changes } : {}),
    ...(groupedChanges ? { groupedChanges } : {}),
    ...(turnChanges ? { turnChanges } : {}),
  };
}

function dropTaskCache(taskId: string) {
  clearTaskMaps(taskId);
  useAgents.setState((s) => withoutTaskCache(s, taskId) ?? s);
}

function closeTaskTabs(taskId: string) {
  const editors = editorService();
  const close = editors.closeInput;
  if (!close) return;
  const closeChanges = editors.openTabs?.().some((t) => t.input.key === changesKey(taskId));
  const first = close(sessionKey(taskId));
  if (closeChanges) void Promise.resolve(first).then(() => close(changesKey(taskId)));
}

function isTaskOpenInUi(taskId: string): boolean {
  if (useAgents.getState().docked === taskId) return true;
  return (editorService().openTabs?.() ?? []).some(
    (t) =>
      (t.input.kind === SESSION_KIND || t.input.kind === CHANGES_KIND) &&
      (t.input.data as { task?: string } | undefined)?.task === taskId,
  );
}

/** Whether a background trigger should reload a task's changes: only while they are shown or still cached. */
function wantsChanges(taskId: string): boolean {
  const s = useAgents.getState();
  return s.changes.has(taskId) || s.groupedChanges.has(taskId) || s.turnChanges.has(taskId) || isTaskOpenInUi(taskId);
}

/**
 * Releases cached conversation data for a closed or un-docked session once more than
 * `CACHED_CLOSED_TASKS` closed tasks have been retained. Archived and deleted tasks are
 * dropped immediately; other tasks stay in a small MRU cache so reopening is instant.
 */
export function releaseClosedTaskCache(taskId: string) {
  if (!taskId || isTaskOpenInUi(taskId)) return;
  const task = useAgents.getState().tasks.get(taskId);
  if (!task || task.status === "archived") {
    dropTaskCache(taskId);
    return;
  }
  forgetClosed(taskId);
  closedTaskMru.push(taskId);
  while (closedTaskMru.length > CACHED_CLOSED_TASKS) {
    const oldest = closedTaskMru.shift()!;
    if (!isTaskOpenInUi(oldest)) dropTaskCache(oldest);
  }
}

export function disconnect() {
  generation++;
  arrivedWhileLoading.clear();
  modelFlights.clear();
  closedTaskMru.length = 0;
  clearChangeRefreshes();
  resetAllAgentFontZoom();
  resetSwarms();
  useAgents.setState({
    loaded: false,
    error: null,
    tasks: new Map(),
    unread: new Set(),
    entries: new Map(),
    entryRevisions: new Map(),
    pendingPrompts: new Map(),
    entryLoads: new Map(),
    changes: new Map(),
    groupedChanges: new Map(),
    turnChanges: new Map(),
    modelCatalogs: new Map(),
    modelRequests: new Set(),
    modelRequestTargets: new Map(),
    queuedEdits: new Map(),
    organize: EMPTY_ORGANIZE,
    organizeRoot: null,
    docked: null,
    lastTask: null,
    homeOpen: false,
    external: [],
    externalError: null,
    importOpen: false,
    importing: new Set(),
    scrollPositions: new Map(),
  });
}

function onEvent(e: AgentEvent) {
  const s = useAgents.getState();
  switch (e.type) {
    case "task": {
      const prev = s.tasks.get(e.task.id);
      useAgents.setState({ tasks: new Map(s.tasks).set(e.task.id, e.task) });
      if (
        prev &&
        (prev.title !== e.task.title ||
          prev.status !== e.task.status ||
          isInterrupted(prev) !== isInterrupted(e.task) ||
          isWaitingForNetwork(prev) !== isWaitingForNetwork(e.task))
      )
        notifyTabTitlesChanged();
      if (e.task.unread && !prev?.unread) markUnread(e.task.id);
      else if (prev?.unread && !e.task.unread && isBusy(e.task.status)) setUnread(e.task.id, false, false);
      if (e.task.status === "archived") {
        setUnread(e.task.id, false, false);
        if (prev && prev.status !== "archived") {
          const patch: Partial<AgentsState> = {};
          if (s.docked === e.task.id) patch.docked = null;
          if (s.lastTask === e.task.id) patch.lastTask = null;
          if (s.lastComposer === e.task.id) patch.lastComposer = HOME;
          if (Object.keys(patch).length) useAgents.setState(patch);
          closeTaskTabs(e.task.id);
        }
        if (prev?.status !== "archived" && !isTaskOpenInUi(e.task.id)) dropTaskCache(e.task.id);
      }
      if (prev?.status !== e.task.status && !isBusy(e.task.status) && e.task.status !== "archived") {
        if (wantsChanges(e.task.id)) void refreshChanges(e.task.id);
        void refreshProviders();
      }
      break;
    }
    case "attention": {
      markUnread(e.task);
      notifyAttention(e.task, e.reason);
      break;
    }
    case "removed": {
      clearTaskMaps(e.id);
      const tasks = new Map(s.tasks);
      tasks.delete(e.id);
      const composers = new Map(s.composers);
      composers.delete(e.id);
      saveComposerDraftsImmediate(composers);
      const queuedEdits = new Map(s.queuedEdits);
      queuedEdits.delete(e.id);
      const unread = new Set(s.unread);
      unread.delete(e.id);
      // A deleted task leaves its group and the pinned area.
      const organize = pruneOrganize(s.organize, tasks.values());
      // The project window saves it: a lightweight window's copy may be older.
      if (organize !== s.organize && !auxiliaryWindow()) saveOrganize(s.organizeRoot, organize);
      useAgents.setState({
        tasks,
        composers,
        queuedEdits,
        unread,
        ...withoutTaskCache(s, e.id),
        organize,
        ...(s.docked === e.id ? { docked: null } : {}),
        ...(s.lastTask === e.id ? { lastTask: null } : {}),
        ...(s.lastComposer === e.id ? { lastComposer: HOME } : {}),
      });
      clearAgentTaskFontZoom(sessionKey(e.id));
      clearDismissedAssets(e.id);
      closeTaskTabs(e.id);
      break;
    }
    case "truncated": {
      const current = s.entries.get(e.task);
      if (current)
        useAgents.setState({
          entries: new Map(s.entries).set(e.task, current.slice(0, e.length)),
        });
      scheduleChanges(e.task);
      break;
    }
    case "modelCatalog": {
      if (s.providers.some((p) => p.id === e.catalog.provider)) applyModelCatalog(e.catalog);
      break;
    }
    case "providers": {
      void refreshProviders();
      break;
    }
    case "limits": {
      useAgents.setState({
        limits: new Map(s.limits).set(e.provider, e.limits),
      });
      break;
    }
    case "entry": {
      onEntryEvent(s, e);
      if (e.entry.type === "tool" && e.entry.status === "completed" && e.entry.diffs.length) {
        scheduleChanges(e.task);
      }
      break;
    }
    case "append":
    case "toolOutput": {
      onEntryEvent(s, e);
      break;
    }
    case "swarm":
    case "swarmPost":
    case "swarmRemoved":
      onSwarmEvent(e);
      if (e.type === "swarmRemoved") void editorService().closeInput?.(swarmKey(e.swarm));
      break;
  }
}

/** In-app balloon for an Attention event; OS delivery goes through the general balloon path. */
function notifyAttention(taskId: string, reason: "finished" | "input" | "failed") {
  // The project window remains responsible for task notifications.
  if (auxiliaryWindow()) return;
  if (viewing(taskId) || quietTasks.has(taskId)) return;
  const task = useAgents.getState().tasks.get(taskId);
  const title = task?.title ?? "Agent";
  const body =
    reason === "input"
      ? "Waiting for your answer"
      : reason === "failed"
        ? (task?.error ?? "The agent stopped")
        : "Finished";
  notifications().notify({
    level: reason === "failed" ? "error" : "info",
    title,
    body,
    key: `agent:${taskId}`,
    group: "tools",
    sticky: reason !== "finished",
    actions: [
      {
        label: reason === "finished" ? "Review" : "Open",
        run: () => openTask(taskId),
      },
    ],
  });
}

/** Loads the entries of the task's conversation, or of its subagent `subagent`'s. */
export async function loadEntries(task: string, subagent: string | null = null): Promise<void> {
  const key = entriesKey(task, subagent);
  if (useAgents.getState().entryLoads.get(key)?.error === null) return;
  const load = { error: null };
  useAgents.setState((s) => ({
    entryLoads: new Map(s.entryLoads).set(key, load),
  }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const entries = await Promise.race([
      call(commands.agentEntries(task, subagent)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(tx("Loading the conversation timed out. Try again."))), 35_000);
      }),
    ]);
    if (useAgents.getState().entryLoads.get(key) !== load) return;
    let loaded = entries;
    for (const event of arrivedWhileLoading.get(key) ?? []) loaded = applyEntryEvent(loaded, event) ?? loaded;
    arrivedWhileLoading.delete(key);
    useAgents.setState((s) => {
      const entryLoads = new Map(s.entryLoads);
      entryLoads.delete(key);
      return { entries: new Map(s.entries).set(key, loaded), entryLoads };
    });
  } catch (e) {
    if (useAgents.getState().entryLoads.get(key) !== load) return;
    arrivedWhileLoading.delete(key);
    const error = (e instanceof Error ? e.message : String(e)).trim() || tx("Unknown error");
    useAgents.setState((s) => ({
      entryLoads: new Map(s.entryLoads).set(key, { error }),
    }));
  } finally {
    clearTimeout(timer);
  }
}

const pendingChanges = new Map<string, ReturnType<typeof setTimeout>>();
/** Last pass for each task. The active and trailing pass share a cache lifetime until eviction. */
const changeRefreshes = new Map<string, { done: Promise<void>; started: boolean; cache: { dropped: boolean } }>();

function cancelScheduledChanges(task: string) {
  clearTimeout(pendingChanges.get(task));
  pendingChanges.delete(task);
}

function clearChangeRefreshes() {
  for (const timer of pendingChanges.values()) clearTimeout(timer);
  pendingChanges.clear();
  changeRefreshes.clear();
}

/** Waits for the first read that starts after this request, not for the queue to go idle. */
export function refreshChanges(task: string): Promise<void> {
  if (!useAgents.getState().tasks.has(task)) return Promise.resolve();
  const last = changeRefreshes.get(task);
  const current = last && !last.cache.dropped ? last : undefined;
  if (current && !current.started) return current.done;

  const gen = generation;
  const pass = { done: Promise.resolve(), started: false, cache: current?.cache ?? { dropped: false } };
  const stillWanted = () => gen === generation && !pass.cache.dropped && useAgents.getState().tasks.has(task);
  const read = async () => {
    pass.started = true;
    try {
      if (!stillWanted()) return;
      cancelScheduledChanges(task); // This read covers notifications still waiting on the timer.
      // The session summary needs the whole task even when the pane shows just its last turn.
      await Promise.all([
        refreshTaskChanges(task, stillWanted),
        useChangesOptions.getState().scope === "turn" && refreshTurnChanges(task, stillWanted),
      ]);
    } finally {
      if (changeRefreshes.get(task) === pass) changeRefreshes.delete(task);
    }
  };
  changeRefreshes.set(task, pass);
  // A reopened tab can't cancel the obsolete IPC either; wait for it before starting a fresh read.
  pass.done = last ? last.done.then(read, read) : read();
  return pass.done;
}

async function refreshTurnChanges(task: string, stillWanted: () => boolean): Promise<void> {
  const changes = await call(commands.agentChanges(task, "lastTurn")).catch(() => []);
  if (!stillWanted()) return;
  useAgents.setState((s) => ({ turnChanges: new Map(s.turnChanges).set(task, changes) }));
}

async function refreshTaskChanges(task: string, stillWanted: () => boolean): Promise<void> {
  // Local tasks have no commits of their own to group: the flat list is their only view.
  const grouped =
    useChangesOptions.getState().groupByCommit && useAgents.getState().tasks.get(task)?.isolation === "worktree";
  if (grouped) {
    try {
      const review = await call(commands.agentGroupedChanges(task));
      if (!stillWanted()) return;
      useAgents.setState((s) => ({
        groupedChanges: new Map(s.groupedChanges).set(task, review),
      }));
    } catch {
      if (!stillWanted()) return;
      // The worktree is gone or not a repository: nothing to list.
      useAgents.setState((s) => ({
        groupedChanges: new Map(s.groupedChanges).set(task, { uncommitted: [], commits: [] }),
      }));
    }
    return;
  }
  try {
    const changes = await call(commands.agentChanges(task, null));
    if (!stillWanted()) return;
    useAgents.setState((s) => ({
      changes: new Map(s.changes).set(task, changes),
    }));
  } catch {
    if (!stillWanted()) return;
    // The worktree is gone or not a repository: nothing to list.
    useAgents.setState((s) => ({ changes: new Map(s.changes).set(task, []) }));
  }
}

/** Rollback: the task's changed files `relPaths` (all with `null`) back as `view` compares them. */
export async function rollbackChanges(
  task: string,
  relPaths: string[] | null,
  view: AgentChangesView = "sinceStart",
): Promise<void> {
  try {
    await call(commands.agentRollbackChanges(task, relPaths, view));
  } finally {
    await refreshChanges(task);
  }
}

/** Copies a worktree task's changed files into the local checkout, uncommitted. */
export async function acceptChanges(task: string, relPaths: string[] | null): Promise<AgentAcceptOutcome> {
  try {
    return await call(commands.agentAcceptChanges(task, relPaths));
  } finally {
    await refreshChanges(task);
  }
}

/** Reloads the task's changes after a short pause (tool diffs, commits landing). */
export function scheduleChanges(task: string) {
  if (pendingChanges.has(task)) return;
  pendingChanges.set(
    task,
    setTimeout(() => {
      pendingChanges.delete(task);
      if (wantsChanges(task)) void refreshChanges(task);
    }, 500),
  );
}

/** Reloads the agent list (custom and registry agents are re-read). */
export async function refreshProviders() {
  const gen = generation;
  const root = useProject.getState().project?.root;
  const providers = await call(commands.agentProviders()).catch(() => null);
  if (!providers || gen !== generation || root !== useProject.getState().project?.root) return;
  useAgents.setState((s) => {
    const modelCatalogs = new Map(s.modelCatalogs);
    const modelRequestTargets = new Map(s.modelRequestTargets);
    for (const [id] of modelCatalogs) {
      const previous = s.providers.find((p) => p.id === id);
      const provider = providers.find((p) => p.id === id);
      if (!provider || (previous && launchKey(previous) !== launchKey(provider))) {
        modelCatalogs.delete(id);
        modelRequestTargets.delete(id);
      }
    }
    return { providers, modelCatalogs, modelRequestTargets };
  });
}

export const NO_COMMANDS: readonly AgentCommand[] = [];

/**
 * Slash commands to complete: what the agent offered (`offered`; fetched again when it
 * changes) plus, for Claude Code, the skills and custom commands on disk. Without `task`,
 * those of the project.
 */
export function useAgentCommands(
  provider: string | undefined,
  task: string | null,
  offered: readonly AgentCommand[],
): readonly AgentCommand[] {
  const skillOverrides = useAgents((s) => (task ? s.tasks.get(task)?.skillOverrides : s.draft.skillOverrides));
  // The server's draft commands omit skills that only this draft has enabled.
  useSkillsCatalogSync(task === null && Object.values(skillOverrides ?? {}).some((mode) => mode !== "off"));
  const catalogSkills = useSkillsCatalog((s) => s.skills);
  const [found, setFound] = useState<{
    for: unknown[];
    list: readonly AgentCommand[];
  } | null>(null);
  useEffect(() => {
    if (!provider || !isTauri()) return;
    let alive = true;
    call(commands.agentCommands(provider, task))
      .then((list) => alive && setFound({ for: [provider, task, offered, skillOverrides, catalogSkills], list }))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [provider, task, offered, skillOverrides, catalogSkills]);
  // Until the list for these arguments arrives, what the agent offered.
  const current =
    found &&
    found.for[0] === provider &&
    found.for[1] === task &&
    found.for[2] === offered &&
    found.for[3] === skillOverrides &&
    found.for[4] === catalogSkills;
  const base = current ? found.list : offered;
  if (task !== null || !skillOverrides || Object.keys(skillOverrides).length === 0) return base;
  const off = new Set(
    Object.entries(skillOverrides)
      .filter(([, mode]) => mode === "off")
      .map(([name]) => name.toLowerCase()),
  );
  const filtered = base.filter((c) => !off.has(c.name.replace(/^\$/, "").toLowerCase()));
  const extra: AgentCommand[] = [];
  for (const [name, mode] of Object.entries(skillOverrides)) {
    if (mode === "off") continue;
    const lower = name.toLowerCase();
    if (filtered.some((c) => c.name.replace(/^\$/, "").toLowerCase() === lower)) continue;
    const match = catalogSkills.find((s) => s.skill.name.toLowerCase() === lower && s.origin !== "trust");
    if (match && match.skill.userInvocable !== false) {
      extra.push({
        name: match.skill.name,
        description: match.skill.description,
        hint: match.skill.hint ?? null,
        source: "skill",
      });
    }
  }
  return extra.length > 0 ? [...filtered, ...extra] : filtered;
}

/** Opens the task's session; `focus: false` opens it in the editor without taking focus (a click in the task list). */
export function openTask(task: string, options: { focus?: boolean } = {}) {
  if (routeToWindow(task)) return;
  forgetClosed(task);
  if (sessionLocation() === "toolWindow") {
    showDockedTask(task);
    return;
  }
  useAgents.setState({ lastTask: task, homeOpen: false, lastComposer: task });
  openTaskInEditor(task, options.focus ?? true);
}

function openTaskInEditor(task: string, focus = true) {
  // The title rides along so a restored tab has it before the tasks load.
  const title = useAgents.getState().tasks.get(task)?.title;
  void editorService().openInput({ kind: SESSION_KIND, key: sessionKey(task), data: { task, title } }, { focus });
}

function showDockedTask(task: string) {
  const previousDocked = useAgents.getState().docked;
  useAgents.setState({
    docked: task,
    lastTask: task,
    homeOpen: false,
    lastComposer: task,
  });
  if (previousDocked && previousDocked !== task) releaseClosedTaskCache(previousDocked);
  toolWindowService().show(TOOL_WINDOW, true);
  void editorService().closeInput?.(sessionKey(task));
}

function saveSessionLocation(location: SessionLocation) {
  useAgents.setState({ sessionLocation: location });
  save(SESSION_LOCATION_KEY, location);
  if (location === "toolWindow") {
    for (const { input } of editorService().openTabs?.() ?? []) {
      if (input.kind === SESSION_KIND || input.kind === HOME_KIND) void editorService().closeInput?.(input.key);
    }
  }
}

/** Conversation placement is an Agents-wide preference, shared by every task. */
export function setSessionLocation(location: SessionLocation) {
  const s = useAgents.getState();
  if (s.sessionLocation === location) return;
  const active = editorService().activeInput?.();
  const activeTask = active?.kind === SESSION_KIND ? (active.data as { task: string }).task : null;
  const home = s.homeOpen || active?.kind === HOME_KIND;
  const lastTask = s.lastTask ? s.tasks.get(s.lastTask) : undefined;
  const task =
    s.docked ??
    activeTask ??
    (lastTask && lastTask.status !== "archived" ? lastTask.id : null) ??
    [...s.tasks.values()]
      .filter((t) => t.status !== "archived")
      .sort((a, b) => (b.updatedMs ?? b.createdMs ?? 0) - (a.updatedMs ?? a.createdMs ?? 0))[0]?.id;
  const previousDocked = s.docked;
  saveSessionLocation(location);
  useAgents.setState({ docked: null, homeOpen: false });
  // The docked task itself reopens in the new location unless the New Task page takes its place.
  if (previousDocked && (home || previousDocked !== task)) releaseClosedTaskCache(previousDocked);
  if (home) {
    openHome();
  } else if (task) {
    openTask(task);
  } else if (location === "toolWindow") {
    openHome();
  }
}

/** Back from the session or New Task page shown in the tool window to the task list (a phone). */
export function closeInline() {
  const { docked } = useAgents.getState();
  useAgents.setState({ docked: null, homeOpen: false });
  if (docked) releaseClosedTaskCache(docked);
}

/** Dragging a session into the tool window selects the same placement for other tasks. */
export function dockTask(task: string) {
  saveSessionLocation("toolWindow");
  showDockedTask(task);
}

export function undockTask() {
  setSessionLocation("editor");
}

/** An explicit editor drop also updates where subsequent sessions open. */
export function openTaskInEditorLocation(task: string) {
  const previousDocked = useAgents.getState().docked;
  saveSessionLocation("editor");
  useAgents.setState({ docked: null, homeOpen: false });
  if (previousDocked && previousDocked !== task) releaseClosedTaskCache(previousDocked);
  openTask(task);
}

/**
 * Closes the agent task tab that is active in the editor; the task keeps running and stays in the
 * Agents tool window. `null` when the active tab isn't an agent task, `false` when closing was cancelled.
 */
export function closeActiveTask(): Promise<boolean> | null {
  const active = editorService().activeInput?.();
  if (active?.kind !== SESSION_KIND) return null;
  return editorService().closeInput?.(active.key) ?? Promise.resolve(false);
}

/** Close Agent Task, then the New Task page, unless closing was cancelled. */
export async function closeAndNewTask() {
  if ((await closeActiveTask()) === false) return;
  openHome();
}

/** Opens the New Task page; `prompt` pre-fills it. */
export function openHome(prompt?: string) {
  if (routeToWindow(null, prompt)) return;
  const project = useProject.getState().project;
  useAgents.setState({ lastComposer: HOME });
  if (project?.workspace) {
    const previous = useAgents.getState().draft.projectRoot;
    const projectRoot = defaultTaskProject(project, editorService().activePath(), previous);
    updateDraft({
      projectRoot,
      ...(projectRoot !== previous ? { base: null } : {}),
    });
  }
  if (prompt !== undefined) updateComposer(HOME, { text: prompt });
  if (sessionLocation() === "toolWindow") {
    const previousDocked = useAgents.getState().docked;
    useAgents.setState({ docked: null, homeOpen: true });
    if (previousDocked) releaseClosedTaskCache(previousDocked);
    toolWindowService().show(TOOL_WINDOW, true);
    void editorService().closeInput?.(HOME_KEY);
    return;
  }
  void editorService().openInput({ kind: HOME_KIND, key: HOME_KEY, data: {} }, { focus: true });
}

function sessionChoices(options: AgentConfigOption[], serviceTier?: string): AgentConfigChoice[] {
  return options.flatMap((o) => {
    // An untouched Codex tier inherits the runtime's default; explicit Off must still be sent.
    const value = o.id === "service_tier" ? (serviceTier ?? null) : o.current;
    return value !== null && o.values.some((v) => v.value === value) ? [{ id: o.id, value }] : [];
  });
}

/** `isolation` overrides the draft's (a project without git can only use the local checkout). */
export async function startTask(
  isolation: Isolation = useAgents.getState().draft.isolation,
  projectRoot: string | null = null,
  worktreePath?: string | null,
): Promise<void> {
  const { draft } = useAgents.getState();
  const composer = composerDraft(HOME);
  if (!canSend(composer)) return;
  const started = generation;
  const command = shellCommand(composer);
  // The agent the composer shows: a draft naming a removed agent falls back to the first one.
  const provider = selectedProvider();
  const providerId = provider?.id ?? draft.provider;
  const options = draftConfig(provider, draft);
  if (
    options.some(
      (o) =>
        o.category === "model" &&
        draft.config[o.id] !== undefined &&
        !o.values.some((v) => v.value === draft.config[o.id]),
    )
  )
    return;
  const model = options.find((o) => o.category === "model")?.current;
  const defaults = providerDefaults(providerId);
  const config = sessionChoices(
    options,
    (model ? draft.thoughtLevels?.[model]?.service_tier : undefined) ?? defaults.service_tier,
  );
  const reusedWorktree =
    isolation === "worktree" ? (worktreePath !== undefined ? worktreePath : (draft.worktreePath ?? null)) : null;
  const canStartSwarm = command === null && !isRemoteWindow();
  const typedSwarm = canStartSwarm ? stripSwarmCommand(composer.text) : null;
  const swarm = canStartSwarm && ((draft.swarm ?? false) || typedSwarm !== null);
  const sent = typedSwarm !== null ? { ...composer, text: typedSwarm } : composer;
  try {
    const task = await call(
      commands.agentCreate({
        projectRoot,
        prompt: promptOf(HOME, sent),
        provider: providerId,
        config,
        isolation,
        base: isolation === "worktree" && !reusedWorktree ? draft.base : null,
        worktreePath: reusedWorktree,
        mcpOverrides: draft.mcpOverrides ?? {},
        skillOverrides: draft.skillOverrides ?? {},
        memoryOverrides: draft.memoryOverrides ?? null,
        // A `!` command runs in the new task before the agent hears anything.
        idle: command !== null,
        swarm,
      }),
    );
    if (generation !== started) return;
    // Its first entry event can precede this reply. Let the session load its history on open.
    useAgents.setState((s) => ({
      tasks: s.tasks.has(task.id) ? s.tasks : new Map(s.tasks).set(task.id, task),
    }));
    // Each swarm is chosen on purpose: it costs several agents' usage.
    updateDraft({ projectRoot, worktreePath: null, swarm: false });
    remember(composer.text.trim());
    clearSubmittedComposer(HOME, composer, started);
    const closed = await editorService().closeInput?.(HOME_KEY);
    if (generation === started && closed !== false) openTask(task.id);
    if (command !== null && generation === started)
      void execShell(task.id, command).catch((e: unknown) =>
        notifications().notify({ level: "error", title: "Couldn't send the message", body: String(e) }),
      );
  } catch (e) {
    if (generation === started) throw e;
  }
}

/** Sessions on this machine that no task holds yet (a terminal, another editor: #312). */
export async function refreshExternalSessions() {
  const started = generation;
  try {
    const external = await call(commands.agentExternalSessions());
    if (generation === started) useAgents.setState({ external, externalError: null });
  } catch (e) {
    if (generation === started) useAgents.setState({ externalError: e instanceof Error ? e.message : String(e) });
  }
}

export const showImportSessions = () => useAgents.setState({ importOpen: true });
export const hideImportSessions = () => useAgents.setState({ importOpen: false });

export const externalKey = (provider: string, sessionId: string) => `${provider}:${sessionId}`;

function markImporting(keys: readonly string[], on: boolean) {
  useAgents.setState((s) => {
    const importing = new Set(s.importing);
    for (const key of keys) {
      if (on) importing.add(key);
      else importing.delete(key);
    }
    return { importing };
  });
}

/** Records the task an external session became and opens it when asked; shared by import and fork. */
function adoptSessionTask(provider: string, sessionId: string, task: AgentTask, open: boolean) {
  useAgents.setState((s) => ({
    tasks: s.tasks.has(task.id) ? s.tasks : new Map(s.tasks).set(task.id, task),
    external: s.external.filter((e) => !(e.provider === provider && e.sessionId === sessionId)),
  }));
  if (open) openTask(task.id);
  return task;
}

async function importOne(provider: string, sessionId: string, open: boolean) {
  const started = generation;
  const task = await call(commands.agentImportSession(provider, sessionId));
  if (generation !== started) return task;
  return adoptSessionTask(provider, sessionId, task, open);
}

async function forkOne(provider: string, sessionId: string, cwd: string, open: boolean) {
  const started = generation;
  const task = await call(commands.agentForkSession(provider, sessionId, cwd));
  if (generation !== started) return task;
  return adoptSessionTask(provider, sessionId, task, open);
}

/** Guards a single external-session operation against a concurrent one on the same session. */
async function runExternalOne(provider: string, sessionId: string, run: () => Promise<AgentTask>) {
  const key = externalKey(provider, sessionId);
  if (useAgents.getState().importing.has(key)) throw new Error(tx("Already importing"));
  markImporting([key], true);
  try {
    return await run();
  } finally {
    markImporting([key], false);
  }
}

/** Imports an external session as a task and opens it: its first turn loads it (#312). */
export async function importExternalSession(provider: string, sessionId: string) {
  return runExternalOne(provider, sessionId, () => importOne(provider, sessionId, true));
}

/** Forks a recorded session into a new task and opens it: its first turn continues the recording. */
export async function forkExternalSession(provider: string, sessionId: string, cwd: string) {
  return runExternalOne(provider, sessionId, () => forkOne(provider, sessionId, cwd, true));
}

/**
 * Runs external-session operations one after another, all marked pending from the start; only a
 * single one opens. Sessions already pending are skipped. Failures don't stop the rest and are
 * reported together at the end. A project switch ends the batch; an abort ends it after the
 * operation in flight and frees the sessions it didn't reach. Shared by import and fork.
 */
async function runExternalBatch<T extends { provider: string; sessionId: string; title: string }>(
  sessions: readonly T[],
  runOne: (session: T, open: boolean) => Promise<unknown>,
  failed: { one: string; many: string },
  onProgress?: (done: number) => void,
  signal?: AbortSignal,
) {
  const pending = useAgents.getState().importing;
  const batch = sessions.filter((s) => !pending.has(externalKey(s.provider, s.sessionId)));
  const keys = batch.map((s) => externalKey(s.provider, s.sessionId));
  markImporting(keys, true);
  const started = generation;
  const failures: string[] = [];
  let done = 0;
  for (const s of batch) {
    if (generation !== started) return;
    if (signal?.aborted) {
      markImporting(keys.slice(done), false);
      break;
    }
    try {
      // oxlint-disable-next-line no-await-in-loop -- operations are documented sequential: abort, generation and progress are checked between sessions
      await runOne(s, batch.length === 1);
    } catch (e) {
      failures.push(`${s.title}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (generation === started) markImporting([externalKey(s.provider, s.sessionId)], false);
    }
    onProgress?.(++done);
  }
  if (generation !== started || !failures.length) return;
  // Not awaited, so the caller's dialog closes instead of waiting behind the message.
  void showError(failures.length === 1 ? failed.one : failed.many, failures.join("\n"));
}

/** Imports sessions one after another; the batch rules are {@link runExternalBatch}'s. */
export async function importExternalSessions(
  sessions: readonly { provider: string; sessionId: string; title: string }[],
  onProgress?: (done: number) => void,
  signal?: AbortSignal,
) {
  await runExternalBatch(
    sessions,
    (s, open) => importOne(s.provider, s.sessionId, open),
    { one: tx("A session could not be imported"), many: tx("Some sessions could not be imported") },
    onProgress,
    signal,
  );
}

/** Forks sessions one after another; the batch rules are {@link runExternalBatch}'s. */
export async function forkExternalSessions(
  sessions: readonly { provider: string; sessionId: string; cwd: string; title: string }[],
  onProgress?: (done: number) => void,
  signal?: AbortSignal,
) {
  await runExternalBatch(
    sessions,
    (s, open) => forkOne(s.provider, s.sessionId, s.cwd, open),
    { one: tx("A session could not be forked"), many: tx("Some sessions could not be forked") },
    onProgress,
    signal,
  );
}

export function replySettings(task: AgentTask, composer: ComposerDraft) {
  const queued = task.queue?.findLast((item) => item.prompt.targetProvider)?.prompt;
  const target = composer.targetProvider ?? queued?.targetProvider;
  const recipient = target ?? task.provider;
  const handoff =
    composer.targetConfig !== undefined ||
    recipient !== task.provider ||
    (!!queued?.targetProvider && queued.targetProvider !== recipient);
  const choices =
    composer.targetConfig ?? (queued && queued.targetProvider === recipient ? queued.targetConfig : undefined) ?? [];
  return { target, recipient, handoff, choices };
}

/** The prompt of composer `key`. */
export function promptOf(key: string, composer: ComposerDraft): AgentPrompt {
  const prompt = toPrompt(composer);
  const state = useAgents.getState();
  const task = state.tasks.get(key);
  if (!task) return prompt;
  const { target, recipient, handoff, choices } = replySettings(task, composer);
  if (!handoff) return target ? { ...prompt, targetProvider: target } : prompt;
  const provider = state.providers.find((p) => p.id === recipient);
  const options = draftConfig(provider, choices);
  const tier = choices.find((c) => c.id === "service_tier")?.value ?? providerDefaults(recipient).service_tier;
  const targetConfig = sessionChoices(options, tier);
  return { ...prompt, targetProvider: recipient, ...(targetConfig.length > 0 && { targetConfig }) };
}

function remember(text: string) {
  if (!text) return;
  const history = [text, ...useAgents.getState().history.filter((h) => h !== text)].slice(0, HISTORY_SIZE);
  useAgents.setState({ history });
  save(HISTORY_KEY, history);
}

/** Prompts sent from the project's other windows join this window's history. */
export function trackPromptHistory(): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === HISTORY_KEY) useAgents.setState({ history: load<string[]>(HISTORY_KEY, []) });
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

/** The `!` commands running per task, so Stop ends them. */
const shellRuns = new Map<string, Set<RequestId>>();

function trackShell(task: string, request: RequestId, running: boolean) {
  const runs = shellRuns.get(task) ?? new Set<RequestId>();
  if (running) runs.add(request);
  else runs.delete(request);
  if (runs.size) shellRuns.set(task, runs);
  else shellRuns.delete(task);
  useAgents.setState((s) => {
    const shellRunning = new Set(s.shellRunning);
    if (runs.size) shellRunning.add(task);
    else shellRunning.delete(task);
    return { shellRunning };
  });
}

/** Runs a `!` line in the task's folder; its output reaches the agent with the next message. */
async function runShell(task: string, composer: ComposerDraft, command: string) {
  clearSubmittedComposer(task, composer, generation);
  remember(`!${command}`);
  await execShell(task, command);
}

async function execShell(task: string, command: string) {
  const request = nextRequestId();
  trackShell(task, request, true);
  try {
    await call(commands.agentShell(task, command, request));
  } finally {
    trackShell(task, request, false);
  }
}

/** Stops the task's turn and the `!` commands it runs. */
export async function stopTask(task: string): Promise<void> {
  for (const request of shellRuns.get(task) ?? []) void commands.cancelRequest(request);
  if (isBusy(useAgents.getState().tasks.get(task)?.status ?? "ready")) await cancelTask(task);
}

/** Resumes an interrupted task (or wakes a task waiting for network connectivity). */
export async function resumeTask(task: string): Promise<void> {
  setUnread(task, false, false);
  await call(commands.agentResumeTask(task));
}

/** Resumes every interrupted task in the open project. */
export async function resumeAllInterrupted(): Promise<string[]> {
  return call(commands.agentResumeAllInterrupted());
}

/** Dismisses the interrupted notice on `task`, keeping its conversation in Ready. */
export async function dismissInterruptedTask(task: string): Promise<void> {
  setUnread(task, false, false);
  await call(commands.agentDismissInterrupted(task));
}

/** Sets the per-session recovery / network retry window (`null` = default, `0` = off, `>0` = minutes). */
export async function setTaskRecoveryWindow(task: string, minutes: number | null): Promise<void> {
  await call(commands.agentSetRecoveryWindow(task, minutes));
}

/** Arms or clears the one-shot auto-resume flag on `tasks` before window close. */
export async function setAutoResumeOnce(tasks: string[], enabled: boolean): Promise<void> {
  const fn = (commands as Partial<typeof commands>).agentSetAutoResumeOnce;
  if (!tasks.length || typeof fn !== "function") return;
  await call(fn(tasks, enabled));
}

/** Active tasks in this project whose turn is currently in flight. */
export function activeAgentTasks(): Array<{ id: string; title: string }> {
  return [...useAgents.getState().tasks.values()]
    .filter((t) => t.status !== "archived" && isBusy(t.status))
    .map((t) => ({ id: t.id, title: t.title }));
}

const lastBackendInstanceByRoot = new Map<string, string>();

/** Test helper to clear cached backend instance ids between test cases. */
export function resetRecoveryState() {
  lastBackendInstanceByRoot.clear();
}

async function reconcileInterruptedOnConnect(gen: number, organizeRoot: string | null) {
  const report = await call(commands.agentReconcileInterrupted()).catch(() => null);
  if (!report || gen !== generation) return;
  const prevInstance = organizeRoot ? lastBackendInstanceByRoot.get(organizeRoot) : undefined;
  const backendRestarted = prevInstance !== undefined && prevInstance !== report.instanceId;
  if (organizeRoot) lastBackendInstanceByRoot.set(organizeRoot, report.instanceId);
  if (!report.firstReconcile && !backendRestarted) return;

  if (report.autoResumed.length > 0) {
    const count = report.autoResumed.length;
    notifications().notify({
      key: "agent:recovery:resumed",
      group: "tools",
      level: "info",
      title: count === 1 ? tx("Resuming 1 interrupted agent task") : tx`Resuming ${count} interrupted agent tasks`,
      actions: [
        { label: tx("View"), run: () => openTask(report.autoResumed[0]!) },
        {
          label: count === 1 ? tx("Stop") : tx("Stop All"),
          run: () => {
            for (const id of report.autoResumed) void stopTask(id).catch(() => {});
          },
        },
      ],
    });
  }

  if (report.interrupted.length > 0) {
    const count = report.interrupted.length;
    const remoteRestart = backendRestarted && isRemoteWindow();
    const title = remoteRestart
      ? count === 1
        ? tx("Remote host restarted — 1 agent task was interrupted")
        : tx`Remote host restarted — ${count} agent tasks were interrupted`
      : count === 1
        ? tx("1 agent task was interrupted")
        : tx`${count} agent tasks were interrupted`;
    notifications().notify({
      key: "agent:recovery:interrupted",
      group: "tools",
      level: "info",
      sticky: true,
      title,
      actions: [
        {
          label: count === 1 ? tx("Resume") : tx("Resume All"),
          run: () => {
            notifications().expire?.("agent:recovery:interrupted");
            void resumeAllInterrupted().catch((e: unknown) =>
              showError(tx("Couldn't resume agent tasks"), e instanceof Error ? e.message : String(e)),
            );
          },
        },
        {
          label: tx("Review"),
          run: () => {
            notifications().expire?.("agent:recovery:interrupted");
            openTask(report.interrupted[0]!);
          },
        },
      ],
    });
  }
}

/** Wakes backend network probes immediately when the browser regains connectivity. */
export function trackNetworkOnline(): () => void {
  const onOnline = () => {
    const fn = (commands as Partial<typeof commands>).agentPokeNetwork;
    if (!isTauri() || typeof fn !== "function") return;
    for (const t of useAgents.getState().tasks.values()) {
      if (isWaitingForNetwork(t)) {
        void fn().catch(() => {});
        break;
      }
    }
  };
  window.addEventListener("online", onOnline);
  return () => window.removeEventListener("online", onOnline);
}

// A failed session open happens after submission; keep file paths for an explicit recovery.
const submittedDrafts = new Map<string, { draft: ComposerDraft; prompt: AgentPrompt }>();

/** Returns the latest submitted draft while this window is alive, including file paths. */
export function submittedDraft(task: string, text: string): ComposerDraft | undefined {
  const submitted = submittedDrafts.get(task);
  return submitted?.prompt.text === text ? submitted.draft : undefined;
}

/** Retries the original prompt without consuming a newer composer draft. */
export async function retrySubmittedDraft(task: string, draft: ComposerDraft): Promise<void> {
  const submitted = submittedDrafts.get(task);
  await call(commands.agentPrompt(task, submitted?.draft === draft ? submitted.prompt : promptOf(task, draft), false));
}

/** Show an idle send while its command and the indexed conversation events travel independently. */
function previewSubmittedPrompt(task: string, prompt: AgentPrompt) {
  const state = useAgents.getState();
  const current = state.tasks.get(task);
  const index = state.entries.get(task)?.length;
  if (
    !current ||
    isBusy(current.status) ||
    current.status === "archived" ||
    index === undefined ||
    state.pendingPrompts.has(task)
  )
    return;
  const entry = {
    type: "user" as const,
    text: prompt.text,
    attachments: [...prompt.files.map(basename), ...prompt.images.map((image) => image.name ?? "image")],
    images: prompt.images,
    steered: false,
  };
  const clear = () => {
    unsubscribe();
    useAgents.setState((s) => {
      if (s.pendingPrompts.get(task) !== entry) return s;
      const pendingPrompts = new Map(s.pendingPrompts);
      pendingPrompts.delete(task);
      return { pendingPrompts };
    });
  };
  const unsubscribe = useAgents.subscribe((s) => {
    const updated = s.tasks.get(task);
    const entries = s.entries.get(task);
    if (
      s.pendingPrompts.get(task) !== entry ||
      !updated ||
      !entries ||
      entries.length < index ||
      (entries.length > index && entries.slice(index).some((e) => e.type === "user" && e.text === entry.text)) ||
      updated.queue.some((q) => q.prompt.text === entry.text) ||
      updated.status === "archived" ||
      (updated !== current && (updated.status === "failed" || updated.status === "limited"))
    )
      clear();
  });
  useAgents.setState({ pendingPrompts: new Map(state.pendingPrompts).set(task, entry) });
  return clear;
}

/** Sends the session composer's message: queued while the agent works, or with `now` interrupting it. */
export async function sendMessage(task: string, now: boolean): Promise<void> {
  const composer = composerDraft(task);
  if (!canSend(composer)) return;
  const command = shellCommand(composer);
  if (command !== null) return runShell(task, composer, command);
  const started = generation;
  const prompt = promptOf(task, composer);
  const clearPreview = previewSubmittedPrompt(task, prompt);
  try {
    await call(commands.agentPrompt(task, prompt, now));
  } catch (error) {
    clearPreview?.();
    throw error;
  }
  submittedDrafts.set(task, { draft: composer, prompt });
  clearSubmittedComposer(task, composer, started);
}

/** Moves the caret to the end of composer `key`. */
export function focusComposer(key: string) {
  useAgents.setState((s) => ({ focus: { key, seq: (s.focus?.seq ?? 0) + 1 } }));
}

/** Opens an existing task with `prompt` in its message field, focused, for review before sending. */
export function openTaskWithPrompt(task: string, prompt: string) {
  openTask(task);
  updateComposer(task, { text: prompt });
  focusComposer(task);
}

/** Quotes `text` (a selection of the conversation) in the task's composer, to reply to it. */
export function quoteInComposer(task: string, text: string) {
  updateComposer(task, { text: withQuote(composerDraft(task).text, text) });
  focusComposer(task);
}

/** Copies the task's conversation into a new task (up to its first `turns` turns) and opens it. */
export async function forkTask(task: string, turns: number | null): Promise<string | undefined> {
  const started = generation;
  try {
    const copy = await call(commands.agentFork(task, turns));
    if (generation !== started) return;
    useAgents.setState((s) => ({
      tasks: s.tasks.has(copy.id) ? s.tasks : new Map(s.tasks).set(copy.id, copy),
    }));
    openTask(copy.id);
    return copy.id;
  } catch (e) {
    if (generation === started) throw e;
  }
}

/** Puts a message back in the task's composer, above anything typed meanwhile. */
function restoreComposer(task: string, text: string, images: AgentImage[]) {
  const current = composerDraft(task);
  updateComposer(task, prependImagePrompt(current, { text, images }));
  focusComposer(task);
}

/** Waits until a running turn has stopped, so it can be dropped. */
async function stopForEdit(task: string) {
  const busy = () => isBusy(useAgents.getState().tasks.get(task)?.status ?? "ready");
  if (!busy()) return;
  await cancelTask(task);
  await settled(task);
  if (busy()) throw new Error(tx("The agent is still stopping. Try again once it has stopped."));
}

/**
 * Runs the conversation again from turn `turn` with `text` as its message: the agent is
 * stopped if it works, that turn and the later ones are dropped and the files they changed
 * put back, then `text` is sent.
 * Whatever fails, the message is kept in the composer so it can be sent again.
 */
export async function rerunFrom(
  task: string,
  turn: number,
  text: string,
  images: AgentImage[] = [],
  confirmRewind?: { title: string; later?: boolean },
  files: string[] = [],
): Promise<boolean> {
  if (turn === 0) {
    if (
      !(await confirm({
        title: "Start a Fresh Agent Session",
        message:
          "This clears the entire conversation, puts the files the agent changed back as they were when the task started, and starts a fresh agent session with this message.",
        ok: "Start Fresh",
        icon: "warning",
      }))
    )
      return false;
  } else if (
    confirmRewind &&
    !(await confirm({
      title: confirmRewind.title,
      message: confirmRewind.later
        ? "The messages after this one are replaced, and the files the agent changed since go back to how they were before this message was sent."
        : "The files the agent changed since go back to how they were before this message was sent.",
      ok: "Roll Back",
      icon: "warning",
    }))
  ) {
    return false;
  }
  try {
    await stopForEdit(task);
    await call(commands.agentRollback(task, turn, true));
    await call(commands.agentPrompt(task, { text, files, images }, false));
  } catch (e) {
    restoreComposer(task, text, images);
    throw e;
  }
  return true;
}

/**
 * Rolls back to before `turn`: drops it and the later turns, puts back the files they changed,
 * and puts the message back in the composer to edit.
 */
export async function rollBackTo(task: string, turn: number, text: string, images: AgentImage[] = []): Promise<void> {
  try {
    await stopForEdit(task);
    const prompt = await call(commands.agentRollback(task, turn, true));
    // The agent only hands back the text; the images come from the message itself.
    restoreComposer(task, prompt?.text ?? text, images);
  } catch (e) {
    restoreComposer(task, text, images);
    throw e;
  }
}

/** Resolves once the task's turn has ended (or after a while). */
function settled(task: string, timeoutMs = 15_000): Promise<void> {
  const done = () => !isBusy(useAgents.getState().tasks.get(task)?.status ?? "ready");
  if (done()) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      stop();
      clearTimeout(timer);
      resolve();
    };
    const stop = useAgents.subscribe(() => done() && finish());
    const timer = setTimeout(finish, timeoutMs);
  });
}

/** Sends an earlier message again (queued while the agent works). */
export const resendMessage = (task: string, text: string) =>
  call(commands.agentPrompt(task, { text, files: [], images: [] }, false));

/** Takes a queued message into the composer to edit it without losing any current draft or prior edit. */
export async function editQueued(task: string, queued: string): Promise<void> {
  const item = await call(commands.agentUnqueue(task, queued));
  const prior = useAgents.getState().queuedEdits.get(task);
  if (prior) {
    const status = useAgents.getState().tasks.get(task)?.status;
    if (status && isBusy(status)) {
      await call(commands.agentPrompt(task, prior.original.prompt, false)).catch(() => {
        /* best-effort re-queue of prior item before opening the next one */
      });
    }
  }
  const current = composerDraft(task);
  const cwd = useAgents.getState().tasks.get(task)?.cwd ?? "";
  const files: FileRef[] = item.prompt.files.map((path) => {
    const rel = path.startsWith(`${cwd}/`) || path.startsWith(`${cwd}\\`) ? path.slice(cwd.length + 1) : path;
    return isMentioned(item.prompt.text, rel) ? { path, rel } : { path, rel: basename(path), attached: true };
  });
  const stashed = prior ? prior.stashed : canSend(current) ? current : null;
  useAgents.setState((s) => ({
    queuedEdits: new Map(s.queuedEdits).set(task, { original: item, stashed }),
  }));
  updateComposer(task, {
    targetProvider: item.prompt.targetProvider ?? undefined,
    targetConfig: item.prompt.targetConfig,
    text: item.prompt.text,
    files,
    images: item.prompt.images,
  });
  focusComposer(task);
}

/** Cancels an in-progress queued message edit, re-queueing the original while still busy and restoring any stashed draft. */
export async function cancelQueuedEdit(task: string): Promise<void> {
  const edit = useAgents.getState().queuedEdits.get(task);
  if (!edit) return;
  const status = useAgents.getState().tasks.get(task)?.status;
  // Only re-queue when the task is still running/busy; if the task went idle while editing,
  // calling `agentPrompt` would unexpectedly start a new turn instead of canceling.
  if (status && isBusy(status)) {
    await call(commands.agentPrompt(task, edit.original.prompt, false));
  }
  useAgents.setState((s) => {
    const queuedEdits = new Map(s.queuedEdits);
    queuedEdits.delete(task);
    return { queuedEdits };
  });
  updateComposer(task, { ...emptyDraft(), ...edit.stashed });
  focusComposer(task);
}

export const removeQueued = (task: string, queued: string) => call(commands.agentUnqueue(task, queued));
export const sendQueuedNow = (task: string, queued: string) => call(commands.agentSendQueuedNow(task, queued));
export const setTaskConfig = (task: string, option: string, value: string) =>
  call(commands.agentSetConfig(task, option, value));

export function setDraftMcpOverrides(mcpOverrides: Record<string, boolean>) {
  updateDraft({ mcpOverrides });
}

export function setDraftSkillOverrides(skillOverrides: Record<string, AgentSkillMode>) {
  updateDraft({ skillOverrides });
}

export function setDraftMemoryOverrides(memoryOverrides: AgentMemoryOverrides) {
  const isEmpty = memoryOverrides.autoMemory == null;
  updateDraft({ memoryOverrides: isEmpty ? undefined : memoryOverrides });
}

export async function setTaskMcpOverrides(task: string, overrides: Record<string, boolean>): Promise<void> {
  const prev = useAgents.getState().tasks.get(task);
  if (prev) {
    useAgents.setState((s) => ({
      tasks: new Map(s.tasks).set(task, { ...prev, mcpOverrides: overrides }),
    }));
  }
  const updated = await call(commands.agentSetMcpOverrides(task, overrides));
  useAgents.setState((s) => ({
    tasks: new Map(s.tasks).set(task, updated),
  }));
}

export async function setTaskSkillOverrides(task: string, overrides: Record<string, AgentSkillMode>): Promise<void> {
  const prev = useAgents.getState().tasks.get(task);
  if (prev) {
    useAgents.setState((s) => ({
      tasks: new Map(s.tasks).set(task, { ...prev, skillOverrides: overrides }),
    }));
  }
  const updated = await call(commands.agentSetSkillOverrides(task, overrides));
  useAgents.setState((s) => ({
    tasks: new Map(s.tasks).set(task, updated),
  }));
}

export async function setTaskMemoryOverrides(task: string, overrides: AgentMemoryOverrides): Promise<void> {
  const isEmpty = overrides.autoMemory == null;
  const prev = useAgents.getState().tasks.get(task);
  if (prev) {
    useAgents.setState((s) => ({
      tasks: new Map(s.tasks).set(task, { ...prev, memoryOverrides: isEmpty ? null : overrides }),
    }));
  }
  const updated = await call(commands.agentSetMemoryOverrides(task, overrides));
  useAgents.setState((s) => ({
    tasks: new Map(s.tasks).set(task, updated),
  }));
}

/** The composer the user is looking at: the Agents surface on show, else the one typed in last. */
function activeComposerKey(): string {
  const s = useAgents.getState();
  const editableTask = (id: unknown): id is string => {
    if (typeof id !== "string") return false;
    const task = s.tasks.get(id);
    return !!task && task.status !== "archived";
  };
  // The tool window shows one conversation at a time; its inline New Task page wins.
  if (s.sessionLocation === "toolWindow") {
    if (s.homeOpen) return HOME;
    if (editableTask(s.docked)) return s.docked;
  }
  const active = editorService().activeInput?.();
  if (active?.kind === HOME_KIND) return HOME;
  if (active?.kind === SESSION_KIND) {
    const task = (active.data as { task?: unknown } | undefined)?.task;
    if (editableTask(task)) return task;
  }
  // No agent tab has focus (the Project view has it): the one used last wins.
  for (const tab of editorService().openTabs?.() ?? []) {
    if (tab.input.kind === HOME_KIND) return HOME;
    if (tab.input.kind === SESSION_KIND) {
      const task = (tab.input.data as { task?: unknown } | undefined)?.task;
      if (editableTask(task)) return task;
    }
  }
  return s.lastComposer !== HOME && editableTask(s.lastComposer) ? s.lastComposer : HOME;
}

/** The project a New Task started now would run in (the New Task page's project picker). */
export function homeProjectRoot(): string | null {
  const project = useProject.getState().project;
  const members = project?.workspace?.projects ?? [];
  const last = useAgents.getState().draft.projectRoot;
  return last && members.includes(last) ? last : (members[0] ?? project?.root ?? null);
}

/** A file or folder (trailing slash) to reference, with the lines meant. */
export interface ReferenceTarget {
  path: string;
  lines?: { from: number; to: number };
}

/** The active composer's task and path roots for agent references. */
export function composerReferenceContext() {
  const key = activeComposerKey();
  const task = key === HOME ? null : (useAgents.getState().tasks.get(key) ?? null);
  const project = useProject.getState().project;
  const root = (task ? task.cwd : homeProjectRoot()) ?? "";
  const roots = {
    root,
    projectRoot: (task ? (task.projectRoot ?? project?.root) : null) ?? root,
    members: project?.workspace?.projects,
  };
  return { key, task, roots };
}

/**
 * Adds `@file` references (with an optional line range) to the composer on show (else the one
 * typed in last) and shows it: IDEA-style "send this to the chat". Paths resolve like the
 * composer's own drops: inside the task's folder, or named by their workspace project. Returns
 * how many were added; a path outside every project shows a notice.
 */
export function addReferences(targets: readonly ReferenceTarget[]): number {
  // A reference the message already holds (same file, same lines) is not added a second time.
  return appendToComposer(
    (mentions, text) => mentions.filter((m, i) => !hasMention(text, m) && mentions.indexOf(m) === i).join(" "),
    targets,
  );
}

/**
 * Appends text to the agent message typed last (a task's or New Task's) and opens it; nothing is
 * sent. `compose` gets the `@` mentions of `targets` (those inside this window's projects, which
 * also become chips) and the message's current text. Returns how many targets were referenced.
 */
export function appendToComposer(
  compose: (mentions: readonly string[], text: string) => string,
  targets: readonly ReferenceTarget[] = [],
): number {
  const { key, task, roots } = composerReferenceContext();
  const current = composerDraft(key);
  const files: FileRef[] = [];
  const mentions: string[] = [];
  for (const { path, lines } of targets) {
    const ref = roots.root ? referenceOf(roots, path) : null;
    if (!ref) continue;
    // A folder keeps its trailing slash, so its chip is a folder reference.
    const rel = /[\\/]$/.test(path) && ref.rel !== "." ? `${ref.rel}/` : ref.rel;
    files.push({ path: ref.path, rel });
    mentions.push(mentionOf(rel, lines));
  }
  if (files.length < targets.length)
    notifications().notify({ level: "info", title: tx("Only files of this window's projects can be referenced") });
  const joined = compose(mentions, current.text);
  if (!joined) {
    // Every reference is already in the message: show it rather than doing nothing.
    if (!files.length) return 0;
    if (task) openTask(task.id);
    else openHome();
    return files.length;
  }
  // A block of several lines (a test failure) goes in a paragraph of its own.
  const text = joined.includes("\n")
    ? `${current.text.trimEnd() ? `${current.text.trimEnd()}\n\n` : ""}${joined}\n`
    : current.text && !/\s$/.test(current.text)
      ? `${current.text} ${joined} `
      : `${current.text}${joined} `;
  const added = files.filter(
    (f, i) =>
      !current.files.some((c) => c.path === f.path && c.rel === f.rel) &&
      files.findIndex((o) => o.path === f.path && o.rel === f.rel) === i,
  );
  updateComposer(key, { text, files: [...current.files, ...added] });
  if (task) openTask(task.id);
  else openHome();
  return files.length;
}

/** Stops the task's turn, or with `subagent` only that subagent's work. */
export const cancelTask = (task: string, subagent: string | null = null) => call(commands.agentCancel(task, subagent));
export const stopBackgroundTask = (task: string, background: string) =>
  call(commands.agentStopBackground(task, background));
export const respond = (task: string, permission: number, option: string | null) =>
  call(commands.agentRespond(task, permission, option));
export const answerQuestion = (task: string, question: string, answer: string | null) =>
  call(commands.agentAnswerQuestion(task, question, answer));
export const unarchiveTask = (task: string) => call(commands.agentUnarchive(task));
export const renameTask = (task: string, title: string) => call(commands.agentRename(task, title));
export const archiveTask = (task: string) => call(commands.agentArchive(task));
export const deleteTask = (task: string, removeWorktree: boolean, deleteSession = false) =>
  call(commands.agentDelete(task, removeWorktree, deleteSession));

function withOrder(base: Omit<TaskOrganize, "order">, order: Record<string, string[]> | undefined): TaskOrganize {
  return order ? { ...base, order } : base;
}

/** Applies `change` to the saved arrange state of the project the tasks belong to. */
function changeOrganize(change: (organize: TaskOrganize) => TaskOrganize) {
  const s = useAgents.getState();
  const organize = change(s.organize);
  if (organize === s.organize) return;
  useAgents.setState({ organize });
  saveOrganize(s.organizeRoot, organize);
}

/** Pins or unpins the tasks: pinned ones sit above every group, and keep their group meanwhile. */
export function pinTasks(tasks: readonly string[], pinned: boolean) {
  changeOrganize((organize) => {
    const next = new Set(organize.pinned);
    for (const task of tasks) {
      if (pinned) next.add(task);
      else next.delete(task);
    }
    const order = pinned ? organize.order : removeFromOrder(organize.order, [PINNED_SECTION], new Set(tasks));
    return withOrder({ groups: organize.groups, groupOf: organize.groupOf, pinned: [...next] }, order);
  });
}

/** The user's groups, in the order the tool window shows them. */
export const taskGroups = (): OrganizeGroup[] => useAgents.getState().organize.groups;

/** Adds a group and puts `tasks` in it; returns the new group. */
export function newTaskGroup(name: string, tasks: readonly string[] = []): OrganizeGroup {
  const group: OrganizeGroup = {
    id: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name: name.trim(),
  };
  changeOrganize((organize) => ({
    ...organize,
    groups: [...organize.groups, group],
    groupOf: tasks.length
      ? { ...organize.groupOf, ...Object.fromEntries(tasks.map((task) => [task, group.id])) }
      : organize.groupOf,
  }));
  return group;
}

export function renameTaskGroup(group: string, name: string) {
  changeOrganize((organize) => ({
    ...organize,
    groups: organize.groups.map((g) => (g.id === group ? { ...g, name: name.trim() } : g)),
  }));
}

/** Removes a group; its tasks go back to the status groups. */
export function deleteTaskGroup(group: string) {
  changeOrganize((organize) => {
    const section = customSection(group);
    let order = organize.order;
    if (order && section in order) {
      const rest = { ...order };
      delete rest[section];
      order = compactOrder(rest);
    }
    return withOrder(
      {
        groups: organize.groups.filter((g) => g.id !== group),
        groupOf: Object.fromEntries(Object.entries(organize.groupOf).filter(([, g]) => g !== group)),
        pinned: organize.pinned,
      },
      order,
    );
  });
}

/** Moves the tasks into `group`, out of the pinned section; `null` puts them back among the status groups. */
export function moveTasksToGroup(tasks: readonly string[], group: string | null) {
  changeOrganize((organize) => {
    const groupOf = { ...organize.groupOf };
    const leftSections = new Set<string>();
    for (const task of tasks) {
      const prev = organize.groupOf[task];
      if (prev && prev !== group) leftSections.add(customSection(prev));
      if (group) groupOf[task] = group;
      else delete groupOf[task];
    }
    if (group) leftSections.add(PINNED_SECTION);
    const moved = new Set(tasks);
    const order = removeFromOrder(organize.order, leftSections, moved);
    return withOrder(
      {
        groups: organize.groups,
        groupOf,
        pinned: group ? organize.pinned.filter((id) => !moved.has(id)) : organize.pinned,
      },
      order,
    );
  });
}

/** Returns tasks to their status group (unpinned and out of any custom group). */
export function moveTasksToStatusGroup(tasks: readonly string[]) {
  changeOrganize((organize) => {
    const moved = new Set(tasks);
    const groupOf = { ...organize.groupOf };
    const leftSections = new Set<string>([PINNED_SECTION]);
    for (const task of tasks) {
      const prev = organize.groupOf[task];
      if (prev) leftSections.add(customSection(prev));
      delete groupOf[task];
    }
    const order = removeFromOrder(organize.order, leftSections, moved);
    return withOrder(
      {
        groups: organize.groups,
        groupOf,
        pinned: organize.pinned.filter((id) => !moved.has(id)),
      },
      order,
    );
  });
}

/**
 * Places `sourceIds` (in list order) before or after `targetId`, keeping their relative order.
 * Tasks that can't go beside the target (another status than its status group) stay where they are.
 */
export function reorderTasks(sourceIds: readonly string[], targetId: string, position: "before" | "after") {
  const tasks = [...swarmListTasks(useAgents.getState().tasks, useSwarms.getState().swarms).values()];
  changeOrganize((organize) => {
    let next = organize;
    // Before: each goes right before the target. After: each goes after the one placed last.
    let anchor = targetId;
    const byId = new Map(tasks.map((t) => [t.id, t]));
    for (const id of sourceIds) {
      if (id === targetId) continue;
      const source = byId.get(id);
      const target = byId.get(anchor);
      if (!source || !target || !canReorderTask(source, target, next)) continue;
      next = reorderTaskInOrganize(next, tasks, id, anchor, position);
      if (position === "after") anchor = id;
    }
    return next;
  });
}

/** Reorders a custom group before or after another custom group. */
export function reorderTaskGroup(sourceId: string, targetId: string, position: "before" | "after") {
  changeOrganize((organize) => reorderGroupsInOrganize(organize, sourceId, targetId, position));
}
