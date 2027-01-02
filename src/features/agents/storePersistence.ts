/** LocalStorage persistence for agent drafts, composer drafts, stashes, and prompt history. */
import type {
  AgentConfigChoice,
  AgentImage,
  AgentMemoryOverrides,
  AgentQueued,
  AgentSkillMode,
  Isolation,
} from "@/bindings";
import { canSend, type ComposerDraft, type FileRef } from "./composerModel";
import type { CompareAttemptTarget, CompareJudgeTarget } from "./compareModel";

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
  /** Configured parallel model attempts (when length >= 2, Compare Models mode is active). */
  compareTargets?: CompareAttemptTarget[];
  /** Optional pre-configured Judge model for Compare Models mode. */
  compareJudge?: CompareJudgeTarget | null;
  /** True once the user explicitly chooses isolation while Compare Models mode is active. */
  compareIsolationChosen?: boolean;
}

/** Composer key of the New Task page; sessions use their task id. */
export const HOME = "home";

export type SessionLocation = "editor" | "toolWindow";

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

export const DRAFT_KEY = "openidea.agents.draft.v2";
export const lastMemberKey = (location: string) => `${DRAFT_KEY}:member:${location}`;
export const projectDraftKey = (location: string, member?: string | null) =>
  `${DRAFT_KEY}:${JSON.stringify([location, member])}`;

// Older versions stored the entire draft globally. Only the agent and model can
// follow the user to another project: even a provider-specific mode may grant access.
export function saveLastChoice(draft: Draft, modelId = "model") {
  const model = draft.config[modelId];
  save(DRAFT_KEY, { provider: draft.provider, modelId, config: model === undefined ? {} : { [modelId]: model } });
}

export function lastDraft(fallback: Partial<Draft> = {}): Draft {
  const saved = load<Partial<Draft> & { modelId?: string }>(DRAFT_KEY, fallback);
  const id = saved.modelId ?? "model";
  const model = saved.config?.[id];
  return savedDraft({
    ...(saved.provider ? { provider: saved.provider } : {}),
    config: typeof model === "string" ? { [id]: model } : {},
  });
}

const COMPOSER_DRAFTS_KEY = "openidea.agents.composers.v1";
const STASHES_KEY = "openidea.agents.stashes.v1";
const QUEUED_EDITS_KEY = "openidea.agents.queuedEdits.v1";
const MAX_SAVED_DRAFTS = 50;
const MAX_SAVED_DRAFT_CHARS = 120_000;
const MAX_STASHES = 50;
export const HISTORY_KEY = "openidea.agents.history.v1";
export const HISTORY_SIZE = 50;
export const SESSION_LOCATION_KEY = "openidea.agents.sessionLocation.v1";
export const HIDDEN_PROVIDERS_KEY = "openidea.agents.hiddenProviders.v1";

export function loadHiddenProviders(): string[] {
  const ids = load<unknown>(HIDDEN_PROVIDERS_KEY, []);
  return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
}

export const PINNED_MODELS_KEY = "openidea.agents.pinnedModels.v1";

// Phone projects can have identical paths and task ids on different machines.
let workspace: string | null = null;

export const draftWorkspace = () => workspace;

export function setDraftWorkspace(key: string | null) {
  flushComposerDrafts();
  pendingComposerDrafts.clear();
  workspace = key;
}

export function draftStorageKey(key: string) {
  return workspace ? `${key}:${workspace}` : key;
}

export function load<T>(key: string, fallback: T, unavailable = fallback): T {
  let raw;
  try {
    raw = globalThis.localStorage?.getItem(key);
  } catch {
    return unavailable;
  }
  try {
    const saved = JSON.parse(raw ?? "null") as T | null;
    return saved ?? fallback;
  } catch {
    return fallback;
  }
}

export function save(key: string, value: unknown): boolean {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    /* storage unavailable */
    return false;
  }
}

interface SavedComposerDraft {
  removedEditor?: ComposerDraft["removedEditor"];
  targetProvider?: string;
  targetConfig?: AgentConfigChoice[];
  swarm?: boolean;
  text: string;
  files: FileRef[];
}

/** Loads persisted text/file drafts from localStorage (images are omitted to respect storage quota). */
export function loadSavedComposerDrafts(): Map<string, ComposerDraft> {
  const saved = load<Record<string, SavedComposerDraft>>(draftStorageKey(COMPOSER_DRAFTS_KEY), {});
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
      ...(typeof entry.removedEditor?.path === "string" && { removedEditor: entry.removedEditor }),
      files,
      images: [],
      ...(typeof entry.targetProvider === "string" && { targetProvider: entry.targetProvider }),
      ...(entry.swarm === true && { swarm: true }),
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
const pendingComposerDrafts = new Map<string, ComposerDraft | undefined>();
let composerSaveTimer: ReturnType<typeof setTimeout> | null = null;

function writeComposerDrafts(composers: Map<string, SavedComposerDraft>) {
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
      {
        text: draft.text,
        files: draft.files,
        targetProvider: draft.targetProvider,
        targetConfig: draft.targetConfig,
        ...(draft.swarm && { swarm: true }),
        removedEditor: draft.removedEditor,
      },
    ]);
  }
  const trimmed = entries.slice(-MAX_SAVED_DRAFTS);
  return save(draftStorageKey(COMPOSER_DRAFTS_KEY), Object.fromEntries(trimmed));
}

/** Immediately writes any debounced composer draft changes to localStorage. */
export function flushComposerDrafts() {
  if (composerSaveTimer !== null) {
    clearTimeout(composerSaveTimer);
    composerSaveTimer = null;
  }
  if (!pendingComposerDrafts.size) return;
  // Another window may have saved or cleared other tasks while this one was open.
  const composers = new Map<string, SavedComposerDraft>(loadSavedComposerDrafts());
  for (const [key, draft] of pendingComposerDrafts) {
    if (draft) composers.set(key, draft);
    else composers.delete(key);
  }
  // Storage can be full: what didn't save is tried again with the next draft.
  if (writeComposerDrafts(composers)) pendingComposerDrafts.clear();
}

export function scheduleSaveComposerDraft(key: string, draft: ComposerDraft) {
  pendingComposerDrafts.set(key, draft);
  if (composerSaveTimer !== null) clearTimeout(composerSaveTimer);
  composerSaveTimer = setTimeout(flushComposerDrafts, COMPOSER_SAVE_DEBOUNCE_MS);
}

interface SavedQueuedEditDraft extends SavedComposerDraft {
  savedAtMs: number;
}

/**
 * Persists the draft preserved by each in-progress queued edit. A page reload or app start
 * moves these into Stashed Prompts (`loadSavedStashes`): the edited text itself stays in the
 * composer through its own saved draft, and the queued message is never queued again.
 */
export function saveQueuedEditDrafts(changes: ReadonlyMap<string, ComposerDraft | null>) {
  const key = draftStorageKey(QUEUED_EDITS_KEY);
  const saved = load<Record<string, SavedQueuedEditDraft> | null>(key, {}, null);
  if (!saved || typeof saved !== "object") return;
  const savedAtMs = Date.now();
  for (const [task, draft] of changes) {
    if (!draft || !canSend(draft) || draft.text.length > MAX_SAVED_DRAFT_CHARS) {
      delete saved[task];
      continue;
    }
    saved[task] = {
      text: draft.text,
      files: draft.files,
      targetProvider: draft.targetProvider,
      targetConfig: draft.targetConfig,
      ...(draft.swarm && { swarm: true }),
      removedEditor: draft.removedEditor,
      savedAtMs,
    };
  }
  save(key, saved);
}

function fileRefs(files: unknown): FileRef[] {
  return Array.isArray(files)
    ? files.filter(
        (f): f is FileRef => !!f && typeof f === "object" && typeof f.path === "string" && typeof f.rel === "string",
      )
    : [];
}

function readQueuedEditDrafts(): StashedPrompt[] {
  const saved = load<Record<string, SavedQueuedEditDraft> | null>(draftStorageKey(QUEUED_EDITS_KEY), {}, null);
  if (!saved || typeof saved !== "object") return [];
  return Object.entries(saved).flatMap(([task, entry]): StashedPrompt[] => {
    if (!entry || typeof entry.text !== "string") return [];
    const draft: ComposerDraft = { text: entry.text, files: fileRefs(entry.files), images: [] };
    if (!canSend(draft) || draft.text.length > MAX_SAVED_DRAFT_CHARS) return [];
    const savedAtMs = typeof entry.savedAtMs === "number" ? entry.savedAtMs : Date.now();
    // Names this edit, not only its task: a later one must not replace a draft recovered before.
    return [{ id: `queued-edit:${task}:${savedAtMs}`, text: draft.text, files: draft.files, savedAtMs }];
  });
}

export function saveComposerDraftsImmediate(composers: Map<string, ComposerDraft>, keys: string[]) {
  for (const key of keys) pendingComposerDrafts.set(key, composers.get(key));
  flushComposerDrafts();
}

export function cancelPendingComposerDrafts(keys: string[]) {
  for (const key of keys) pendingComposerDrafts.delete(key);
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushComposerDrafts);
}

type StashChange = { add: StashedPrompt[]; remove: Set<string> };
const pendingStashes = new Map<string, StashChange>();

function applyStashChange(list: StashedPrompt[], { add, remove }: StashChange) {
  const added = new Set(add.map((s) => s.id));
  return [...add, ...list.filter((s) => !remove.has(s.id) && !added.has(s.id))].slice(0, MAX_STASHES);
}

export function updateStashes(current: StashedPrompt[], add: StashedPrompt[], remove?: string) {
  const key = draftStorageKey(STASHES_KEY);
  const change = { add, remove: new Set(remove ? [remove] : []) };
  // Fold failed changes into one retry. Removing an unsaved prompt cancels its addition.
  const pending = pendingStashes.get(key) ?? { add: [], remove: new Set<string>() };
  if (remove && !pending.add.some((s) => s.id === remove)) pending.remove.add(remove);
  pending.add = applyStashChange(pending.add, change);

  // Another window may have stashed or restored prompts while this one was open.
  const saved = readStashes();
  // Images stay in memory. Retry a failed read or write with the next change.
  const merged = saved && applyStashChange(saved, pending).map(({ images: _images, ...s }) => s);
  if (merged && save(key, merged)) pendingStashes.delete(key);
  else pendingStashes.set(key, pending);
  return applyStashChange(current, change);
}

function readStashes(): StashedPrompt[] | null {
  const saved = load<StashedPrompt[] | null>(draftStorageKey(STASHES_KEY), [], null);
  if (saved === null) return null;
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
      files: fileRefs(s.files),
      savedAtMs: s.savedAtMs,
    }))
    .slice(0, MAX_STASHES);
}

/**
 * The saved stashes, newest first. A queued edit interrupted by a reload or app start has no
 * other home: its preserved draft joins the stashes here, and only once.
 */
export function loadSavedStashes(): StashedPrompt[] {
  const saved = readStashes();
  if (saved === null) return [];
  const recovered = readQueuedEditDrafts();
  if (!recovered.length) return saved;
  const merged = updateStashes(saved, recovered);
  if (!pendingStashes.has(draftStorageKey(STASHES_KEY))) save(draftStorageKey(QUEUED_EDITS_KEY), {});
  return merged;
}

const fallbackDraft: Draft = {
  provider: "claude",
  config: {},
  isolation: "local",
  base: null,
};

/**
 * The saved New Task settings. A worktree is used only when the user picked it or models are
 * being compared: drafts saved before that choice was recorded carried the old default
 * (`worktree`) instead.
 */
export function savedDraft(saved: Partial<Draft>): Draft {
  const { worktreePath: _ignored, ...rest } = saved;
  const draft = { ...fallbackDraft, ...rest, worktreePath: null, swarm: false };
  // Comparing models always runs in worktrees unless the user picked otherwise while comparing.
  if ((draft.compareTargets?.length ?? 0) >= 2 && !draft.compareIsolationChosen) {
    return { ...draft, isolation: "worktree" };
  }
  return draft.isolationChosen ? draft : { ...draft, isolation: "local" };
}
