/** Agent tasks of the open project, mirrored from `ide-agent` through `agentSubscribe`. */
import { firstEntry, historyPage, withHistoryTimeout, withPage } from "./historyPage";
import { bindMobileImages, clearMobileImages, originalImages } from "./mobileImages";
import { commandSession, hostSupports } from "@/platform/hostCommands";
import { phoneServes } from "@/phone/route";
import { useFormFactor } from "@/platform/formFactor";
import { useActiveWorkspace } from "@/platform/phoneWorkspace";
import { Channel } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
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
  AgentMemoryOverrides,
  AgentModelCatalog,
  AgentPrompt,
  AgentProvider,
  AgentRecordedChange,
  AgentSkillMode,
  AgentSubagentType,
  AgentTask,
  ExternalSession,
  Isolation,
  NewAgentBatchTarget,
  NewAgentTask,
  RequestId,
  KnownText,
} from "@/bindings";
import { whenAllSynced } from "@/editor/api";
import { useChangesOptions } from "./changesOptions";
import { auxiliaryWindow, windowLabel } from "@/platform/auxWindow";
import { isMuted } from "@/workbench/notificationStore";
import { playAgentSound } from "./agentSounds";
import { flashTaskbarForRequest } from "./taskbarFlash";
import { routeToWindow, taskWindowDraft, taskWindowFocused, updateTaskWindowDraft } from "./taskWindowRouting";
import { clearAgentTaskFontZoom, resetAllAgentFontZoom } from "./fontZoom";
import {
  clearAgentDiffComments,
  commitEditingAgentDiffComments,
  formatAgentDiffComments,
  resetAgentDiffComments,
  taskDiffComments,
} from "./diffReviewComments";
import { clearDismissedAssets } from "./sessionAssetsModel";
import { forgetHiddenEdits } from "./hiddenEdits";
import { resetMcpCatalog } from "./mcpModel";
import { resetMemoryCatalog } from "./memoryModel";
import { resetSkillsCatalog, useSkillsCatalog, useSkillsCatalogSync } from "./skillsModel";
import { basename, useProject } from "@/platform/project";
import { isRemoteWindow, projectLocation } from "@/platform/remote";
import { defaultTaskProject } from "./project";
import { isWorktreeSession, parseClaudeWorktreePath } from "./worktreePath";
import { call, commands, isErrorKind, isTauri, nextRequestId } from "@/platform/ipc";
import { editorContext } from "./composerContext";
import {
  editorService,
  maybeEditorService,
  notifications,
  notifyTabTitlesChanged,
  toolWindowService,
} from "@/workbench/contributions";
import { t, tx } from "@/platform/i18n";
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
  TASK_ONLY_APPROVAL,
  toPrompt,
  withCustomModels,
  type ComposerDraft,
  type FileRef,
} from "./composerModel";
import { highestImageNumber, prependImagePrompt, retainedImages } from "./composerImages";
import { withQuote } from "./conversation";
import { asksInCard } from "./permission";
import { loadSwarms, onSwarmEvent, resetSwarms, stripSwarmCommand } from "./swarm";
import { forgetAnswered, loadReview, receiveReview, resetReview, warnLeftOut } from "./review/store";
import { receiveOrganization, startOrganizationSync, stopOrganizationSync } from "./organizationSync";
import { EMPTY_ORGANIZE, loadOrganize, pruneOrganize, saveOrganize } from "./organize";
import {
  CHANGES_KIND,
  USAGE_KIND,
  usageKey,
  COMPARE_KIND,
  SWARM_KIND,
  swarmKey,
  HOME_KEY,
  HOME_KIND,
  SESSION_KIND,
  TOOL_WINDOW,
  appendEntry,
  appendEntryInPlace,
  changesKey,
  compareKey,
  entriesKey,
  isBusy,
  isInterrupted,
  isWaitingForNetwork,
  providerLogo,
  sessionKey,
  subagentKey,
  subagentSummaryTitle,
  updateEntryInPlace,
  upsertEntry,
} from "./model";
import { collectBatchTasks, type CompareAttemptTarget, type CompareJudgeTarget } from "./compareModel";

import {
  HIDDEN_PROVIDERS_KEY,
  HISTORY_KEY,
  HISTORY_SIZE,
  HOME,
  PINNED_MODELS_KEY,
  SESSION_LOCATION_KEY,
  cancelPendingComposerDrafts,
  draftStorageKey,
  draftWorkspace,
  flushComposerDrafts,
  load,
  loadHiddenProviders,
  loadSavedComposerDrafts,
  loadSavedStashes,
  projectDraftKey,
  lastDraft,
  lastMemberKey,
  saveLastChoice,
  save,
  saveComposerDraftsImmediate,
  updateStashes,
  savedDraft,
  scheduleSaveComposerDraft,
  setDraftWorkspace,
  type Draft,
  type QueuedEditState,
  type SessionLocation,
  type StashedPrompt,
} from "./storePersistence";
import { limitKey, sessionLocation, useAgents, type AgentsState } from "./storeState";
import type { SessionScope } from "./sessionListOptions";
import { moveTasksToGroup } from "./storeOrganize";

export {
  HOME,
  flushComposerDrafts,
  loadSavedComposerDrafts,
  loadSavedStashes,
  savedDraft,
  sessionLocation,
  useAgents,
  type Draft,
  type QueuedEditState,
  type SessionLocation,
  type StashedPrompt,
};
export {
  deleteTaskGroup,
  moveTasksToGroup,
  moveTasksToStatusGroup,
  newTaskGroup,
  pinTasks,
  renameTaskGroup,
  reorderTaskGroup,
  reorderTasks,
  taskGroups,
} from "./storeOrganize";

/**
 * Which provider a new task starts with: the one Settings pins (only if installed) > the
 * last used one (only if installed) > the first installed > the first known > claude.
 */
export function resolveDefaultProvider(
  providers: readonly AgentProvider[],
  savedProvider: string | undefined,
  setting: string | undefined,
): string {
  const installed = (id: string) => providers.some((p) => p.id === id && p.installed);
  const candidates = [setting, savedProvider].filter((id): id is string => !!id && installed(id));
  return candidates[0] ?? providers.find((p) => p.installed)?.id ?? providers[0]?.id ?? "claude";
}

export function togglePinnedModel(modelValue: string) {
  const current = useAgents.getState().pinnedModels;
  const next = current.includes(modelValue) ? current.filter((m) => m !== modelValue) : [...current, modelValue];
  useAgents.setState({ pinnedModels: next });
  save(PINNED_MODELS_KEY, next);
}

/** Keep discovery intact for settings and existing conversations. */
export function useVisibleProviders(keep?: string) {
  const providers = useAgents((s) => s.providers);
  const hidden = useAgents((s) => s.hiddenProviders);
  return useMemo(
    () => (hidden.length ? providers.filter((p) => p.id === keep || !hidden.includes(p.id)) : providers),
    [providers, hidden, keep],
  );
}

function visibleDraft(draft: Draft, providers: AgentProvider[], hidden: string[]): Draft {
  if (!hidden.length && draft.provider) return draft;
  if (draft.compareTargets?.some((slot) => hidden.includes(slot.provider))) {
    const targets = draft.compareTargets.filter((slot) => !hidden.includes(slot.provider));
    draft = {
      ...draft,
      compareTargets: targets.length >= 2 ? targets : [],
      compareIsolationChosen: targets.length >= 2 && draft.compareIsolationChosen,
    };
    if (targets.length < 2) draft.compareJudge = null;
  }
  if (draft.compareJudge && hidden.includes(draft.compareJudge.provider)) draft = { ...draft, compareJudge: null };
  if (
    draft.provider &&
    !hidden.includes(draft.provider) &&
    (!providers.length || providers.some((p) => p.id === draft.provider))
  )
    return draft;
  const visible = providers.filter((p) => !hidden.includes(p.id));
  const next = visible.find((p) => p.installed) ?? visible[0];
  return { ...draft, provider: next?.id ?? "", config: {}, thoughtLevels: {} };
}

function applyHiddenProviders(hiddenProviders: string[]) {
  const { draft, providers } = useAgents.getState();
  const next = visibleDraft(draft, providers, hiddenProviders);
  if (next.provider !== draft.provider) draftGeneration++;
  useAgents.setState({ hiddenProviders, draft: next });
}

export async function saveHiddenProviders(ids: string[]) {
  localStorage.setItem(HIDDEN_PROVIDERS_KEY, JSON.stringify(ids));
  applyHiddenProviders(ids);
  return ids;
}

function draftKey(member?: string | null) {
  const project = useProject.getState().project;
  const location = projectLocation(project?.root);
  if (!location) return null;
  return projectDraftKey(location, member && project?.workspace?.projects.includes(member) ? member : null);
}

function restoreProjectDraft(member?: string | null) {
  const project = useProject.getState().project;
  const location = projectLocation(project?.root);
  const members = project?.workspace?.projects;
  const last = location && members?.length ? load<string | null>(lastMemberKey(location), null) : null;
  const root = members?.length ? defaultTaskProject(project, null, member ?? last) : null;
  const key = draftKey(root);
  const saved = key ? load<Partial<Draft> | null>(key, null) : null;
  const current = useAgents.getState().draft;
  const draft = saved ? savedDraft(saved) : lastDraft(current);
  // Switching the project picker keeps the current isolation unless the member has its own choice.
  if (member && !draft.isolationChosen && !draft.compareTargets?.length) {
    draft.isolation = current.isolation;
    draft.isolationChosen = current.isolationChosen;
  }
  draftGeneration++;
  useAgents.setState(({ providers, hiddenProviders }) => ({
    draft: visibleDraft(root ? { ...draft, projectRoot: root } : draft, providers, hiddenProviders),
  }));
}

export function updateDraft(patch: Partial<Draft>) {
  const project = useProject.getState().project;
  const member = patch.projectRoot;
  if (member && project?.workspace?.projects.includes(member) && member !== useAgents.getState().draft.projectRoot) {
    restoreProjectDraft(member);
    const location = projectLocation(project.root);
    if (location) save(lastMemberKey(location), member);
    if (Object.keys(patch).length === 1) return;
  }
  const current = useAgents.getState().draft;
  if (patch.provider && patch.provider !== current.provider) draftGeneration++;
  const draft = {
    ...current,
    ...(patch.provider && patch.provider !== current.provider ? { thoughtLevels: {} } : {}),
    ...patch,
  };
  useAgents.setState({ draft });
  // Never persist worktree paths: they may be deleted or pruned between sessions.
  const { worktreePath: _ephemeral, ...persisted } = draft;
  const key = draftKey(draft.projectRoot);
  if (key) save(key, persisted);
  const { modelCatalogs, providers } = useAgents.getState();
  const options = modelCatalogs.get(draft.provider)?.config ?? providers.find((p) => p.id === draft.provider)?.config;
  saveLastChoice(draft, options?.find((o) => o.category === "model")?.id);
}

/** What Settings › Agents says new tasks of `provider` start with, by option id. */
export const providerDefaults = (provider: string | undefined): Record<string, string> =>
  (provider && useProject.getState().settings?.agents?.defaults?.[provider]) || {};

const NO_MODELS: readonly string[] = [];

/** The model IDs typed in for `provider`; `null` when it only takes the models it lists. */
export const customModels = (
  provider: AgentProvider | undefined,
  settings = useProject.getState().settings,
): readonly string[] | null =>
  provider?.acceptsAnyModel ? (settings?.agents?.customModels?.[provider.id] ?? NO_MODELS) : null;

export async function setCustomModels(provider: string, models: readonly string[]) {
  const { [provider]: _, ...others } = useProject.getState().settings?.agents?.customModels ?? {};
  const next = models.length ? { ...others, [provider]: models } : others;
  useProject.setState({
    settings: await call(commands.settingsSet("global", "agents.customModels", JSON.stringify(next))),
  });
}

/** The logo of agent `id`, also one no longer in the list. */
export const agentIcon = (id: string, providers: readonly AgentProvider[] = useAgents.getState().providers) =>
  providerLogo(providers.find((p) => p.id === id) ?? { id });

/** The logo of the New Task page's selected agent, matching the toolbar New Task button. */
export function draftAgentIcon(
  providers: readonly AgentProvider[] = useAgents.getState().providers,
  providerId: string = useAgents.getState().draft.provider,
): string {
  const selected = providerId && (providers.find((p) => p.id === providerId) ?? providers[0]);
  return selected ? providerLogo(selected) : "toolwindow-agents";
}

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
  const base = withCustomModels(source, customModels(provider)).filter((o) => !isPerModelOption(o));
  const approvals = approvalDefaults(base, newTaskApprovals);
  const config = base.map((o) => {
    const explicit = choices[o.id];
    const choice = explicit ?? (o.id === TASK_ONLY_APPROVAL ? undefined : defaults[o.id]) ?? approvals[o.id];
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

/** Images exist only in memory (storage omits them), so reloading the page would lose them. */
export function hasUnsentImages(): boolean {
  const { composers, stashes, queuedEdits } = useAgents.getState();
  const edits = [...queuedEdits.values()];
  const drafts = [...composers.values(), ...stashes, ...edits.flatMap((edit) => [edit.stashed, edit.original.prompt])];
  return drafts.some((draft) => !!draft?.images?.length);
}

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
      if (empty) saveComposerDraftsImmediate(composers, [key]);
      else scheduleSaveComposerDraft(key, next);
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

/** Clear only the draft we stashed or scheduled, bringing back any draft behind a queued edit. */
export function clearConsumedDraft(task: string, draft: ComposerDraft) {
  if (composerDraft(task) !== draft) return;
  const preserved = useAgents.getState().queuedEdits.get(task)?.stashed;
  useAgents.setState((s) => {
    if (!s.queuedEdits.has(task)) return s;
    const queuedEdits = new Map(s.queuedEdits);
    queuedEdits.delete(task);
    return { queuedEdits };
  });
  updateComposer(task, { ...emptyDraft(), ...preserved });
}

function stashEntry(draft: ComposerDraft): StashedPrompt {
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return {
    id,
    text: draft.text,
    files: draft.files,
    ...(draft.images.length > 0 ? { images: draft.images } : {}),
    savedAtMs: Date.now(),
  };
}

/** Stashing a queued edit brings back the draft that was in the composer before the edit. */
export function stashComposerDraft(key: string): StashedPrompt | null {
  const draft = composerDraft(key);
  if (!canSend(draft)) return null;
  const entry = stashEntry(draft);
  useAgents.setState((s) => ({ stashes: updateStashes(s.stashes, [entry]) }));
  clearConsumedDraft(key, draft);
  focusComposer(key);
  return entry;
}

/** Restores a stashed prompt into composer `key`, stashing any existing unsent draft first. */
export function restoreStashedPrompt(key: string, stashId: string): boolean {
  const state = useAgents.getState();
  const target = state.stashes.find((s) => s.id === stashId);
  if (!target) return false;
  const drafts = [composerDraft(key)];
  const preserved = state.queuedEdits.get(key)?.stashed;
  if (preserved) drafts.push(preserved);
  const swap = drafts.filter(canSend).map(stashEntry);
  useAgents.setState((s) => {
    const stashes = updateStashes(s.stashes, swap, stashId);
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
    if (!s.stashes.some((entry) => entry.id === stashId)) return s;
    return { stashes: updateStashes(s.stashes, [], stashId) };
  });
}

/** An acknowledgement consumes only the submitted revision, in the same project connection. */
function clearSubmittedComposer(key: string, submitted: ComposerDraft, started: number, nextKey = key) {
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
    if (submitted.removedEditor && !queuedEdit?.stashed && (nextKey === key || !composers.has(nextKey))) {
      composers.set(nextKey, {
        ...emptyDraft(),
        removedEditor: { path: submitted.removedEditor.path, untilSend: false },
      });
    }
    saveComposerDraftsImmediate(composers, [key]);
    return { composers, queuedEdits };
  });
}

// Restores for sends still waiting for their acknowledgement; a disconnect runs them.
const pendingRestores = new Set<() => void>();

/**
 * Clears the submitted composer before its acknowledgement arrives, so the prompt leaves the
 * input at once even over a slow (remote) connection. `restore` puts it back (above anything
 * typed meanwhile) when the send fails or the connection changes; `settle` keeps it cleared.
 */
function takeSubmittedComposer(key: string, submitted: ComposerDraft) {
  const before = useAgents.getState();
  if (before.composers.get(key) !== submitted) return { restore: () => {}, settle: () => {} };
  const queuedEdit = before.queuedEdits.get(key);
  clearSubmittedComposer(key, submitted, generation);
  const replacement = useAgents.getState().composers.get(key);
  let done = false;
  const settle = () => {
    done = true;
    pendingRestores.delete(restore);
  };
  const restore = () => {
    if (done) return;
    settle();
    useAgents.setState((s) => {
      const current = s.composers.get(key);
      if (!current) return s;
      const restored =
        current === replacement
          ? submitted
          : {
              ...current,
              ...(current.swarm || submitted.swarm ? { swarm: true } : {}),
              ...prependImagePrompt(current, submitted),
              files: [
                ...submitted.files,
                ...current.files.filter((f) => !submitted.files.some((g) => g.path === f.path)),
              ],
            };
      const composers = new Map(s.composers).set(key, restored);
      saveComposerDraftsImmediate(composers, [key]);
      const queuedEdits =
        queuedEdit && !s.queuedEdits.has(key) ? new Map(s.queuedEdits).set(key, queuedEdit) : s.queuedEdits;
      return { composers, queuedEdits };
    });
  };
  pendingRestores.add(restore);
  return { restore, settle };
}

/** Session tabs on screen; a task can be shown in more than one split. */
const visible = new Map<string, number>();
const windowFocused = () => document.visibilityState !== "hidden" && document.hasFocus();
const viewing = (task: string) => (visible.has(task) && windowFocused()) || taskWindowFocused(task);

const attentionKey = (task: string) => `agent:${task}`;
/** Tasks whose last popup asks for an answer. */
const askedInPopup = new Set<string>();

function setUnread(task: string, value: boolean, syncBackend = true) {
  const s = useAgents.getState();
  if (s.unread.has(task) === value) return;
  const unread = new Set(s.unread);
  if (value) unread.add(task);
  else {
    unread.delete(task);
    notifications().expire?.(attentionKey(task));
    if (syncBackend && isTauri()) void commands.agentMarkRead?.(task)?.catch(() => {});
  }
  useAgents.setState({ unread });
}

/** Marks tasks read or unread from the list's menu. */
export function setTasksUnread(tasks: readonly string[], value: boolean) {
  for (const task of tasks) {
    setUnread(task, value);
    if (value && isTauri()) void commands.agentMarkUnread?.(task)?.catch(() => {});
  }
}

function markUnread(task: string) {
  const { tasks, quietTasks } = useAgents.getState();
  const current = tasks.get(task);
  if (current && current.status !== "archived" && !viewing(task) && !quietTasks.has(task)) setUnread(task, true);
}

// A cancelled turn or refresh can deliver a late task snapshot after deletion.
const retiredTasks = new Set<string>();

/** Internal turns stay observable by their caller, outside the task list and notifications. */
export function runQuietly(task: string): () => void {
  useAgents.setState((s) => ({ quietTasks: new Set(s.quietTasks).add(task) }));
  setUnread(task, false);
  return () => {
    const s = useAgents.getState();
    if (!s.quietTasks.has(task)) return;
    // The delete reply can arrive before the removal event.
    retiredTasks.add(task);
    const tasks = new Map(s.tasks);
    tasks.delete(task);
    const quietTasks = new Set(s.quietTasks);
    quietTasks.delete(task);
    useAgents.setState({ tasks, quietTasks });
  };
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

/** The current project's subscription generation: every `disconnect`/`connect` pair bumps
 * it, so an in-flight wait can tell that its project's store was reset meanwhile. */
export function projectGeneration(): number {
  return generation;
}

let draftGeneration = 0;
const modelFlights = new Map<string, { launch: string; generation: number; draftGeneration: number | null }>();
type OverrideKey = "mcpOverrides" | "skillOverrides" | "memoryOverrides";
type OverrideFlight<K extends OverrideKey> = {
  pending: number;
  confirmed: AgentTask[K];
  confirmedByRpc: boolean;
  optimistic: AgentTask[K];
  tail: Promise<void>;
};
const overrideFlights: { [K in OverrideKey]: Map<string, OverrideFlight<K>> } = {
  mcpOverrides: new Map(),
  skillOverrides: new Map(),
  memoryOverrides: new Map(),
};

function clearOverrideFlights(taskId?: string) {
  for (const map of Object.values(overrideFlights)) {
    if (taskId === undefined) map.clear();
    else map.delete(taskId);
  }
}

function applyPendingOverrides(task: AgentTask): AgentTask {
  let next = task;
  const apply = <K extends OverrideKey>(field: K) => {
    const flight = overrideFlights[field].get(task.id);
    if (!flight) return;
    if (!flight.confirmedByRpc) flight.confirmed = task[field];
    next = { ...next, [field]: flight.optimistic };
  };
  apply("mcpOverrides");
  apply("skillOverrides");
  apply("memoryOverrides");
  return next;
}

const selectedProvider = () => {
  const { providers, draft } = useAgents.getState();
  return draft.provider
    ? (providers.find((p) => p.id === draft.provider) ?? providers.find((p) => p.installed) ?? providers[0])
    : undefined;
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

async function subscribeTasks(channel: Channel<AgentEvent>) {
  if (phoneServes("agent_subscribe_mobile") && typeof DecompressionStream !== "undefined") {
    try {
      const snapshot = await call(commands.agentSubscribeMobile(channel, windowLabel()));
      // An older host sends no subagents.
      const [tasks, commandsByIndex, indices, subagentsByIndex = [], subagentIndices = []] =
        await decodeSnapshot<[AgentTask[], AgentCommand[], number[][], AgentSubagentType[]?, number[][]?]>(snapshot);
      for (const [i, task] of tasks.entries()) {
        task.commands = indices[i]!.map((id) => commandsByIndex[id]!);
        const subagents = subagentIndices[i];
        if (subagents?.length) task.subagentTypes = subagents.map((id) => subagentsByIndex[id]!);
      }
      return tasks;
    } catch (error) {
      if (
        !(error instanceof Error && error.message.includes("command agent_subscribe_mobile is not available remotely"))
      )
        throw error;
    }
  }
  return call(commands.agentSubscribe(channel, windowLabel()));
}

/** Subscribes this window to the project's agents (again after the project changed). */
export async function connect(resume?: AbortSignal): Promise<void> {
  if (!isTauri()) return;
  for (const restore of [...pendingRestores]) restore();
  resetReview();
  const project = useProject.getState().project;
  const key = useActiveWorkspace.getState().current ? projectLocation(project?.root) : null;
  const cached = key ? phoneDrafts.get(key) : undefined;
  if (key !== draftWorkspace()) {
    leaveWorkspace();
    if (key) {
      setDraftWorkspace(key);
      useAgents.setState({
        ...(cached ?? {
          composers: loadSavedComposerDrafts(),
          history: load<string[]>(draftStorageKey(HISTORY_KEY), []),
          stashes: loadSavedStashes(),
        }),
        providers: [],
        limits: new Map(),
      });
      phoneDrafts.delete(key);
    }
  }
  stopOrganizationSync();
  const gen = ++generation;
  clearOverrideFlights();
  // A parked phone draft keeps its live worktree, but not another member's settings.
  const member = cached?.draft.projectRoot;
  const members = project?.workspace?.projects;
  const keepDraft = cached && (member ? members?.includes(member) : !members?.length);
  // Before the first await: the New Task page must not save the previous project's agent here.
  if (!resume && !keepDraft) restoreProjectDraft();
  clearChangeRefreshes();
  const channel = new Channel<AgentEvent>();
  // Events can overtake the snapshot reply; a compressed snapshot widens that window.
  // Buffer every connect and replay after setState. Entry reloads stay resume-only.
  let pending: AgentEvent[] | null = [];
  let accepting = true;
  channel.onmessage = (e) => {
    if (!accepting || gen !== generation || resume?.aborted) return;
    if (pending) pending.push(e);
    else onEvent(e);
  };
  let tasks: AgentTask[];
  try {
    tasks = await subscribeTasks(channel);
  } catch (e) {
    // The callback outlives this function. Drop the buffer so a failed subscribe cannot retain later events.
    accepting = false;
    pending = null;
    if (resume) throw e;
    if (gen === generation)
      useAgents.setState({
        loaded: true,
        error: e instanceof Error ? e.message : String(e),
      });
    return;
  }
  if (gen !== generation || resume?.aborted) {
    accepting = false;
    pending = null;
    return;
  }
  const root = useProject.getState().project?.root;
  const location = key ?? projectLocation(root);
  // Only the main desktop window has a project-local list to seed the host.
  const organizeRoot = phoneServes("agent_organize") || auxiliaryWindow() ? null : location;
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
  const entries = new Map<string, AgentEntry[]>();
  const refresh = new Set<string>();
  if (resume) {
    arrivedWhileLoading.clear();
    const current = useAgents.getState();
    for (const task of tasks) {
      if (!isTaskOpenInUi(task.id)) continue;
      refresh.add(task.id);
      for (const [key, history] of current.entries) {
        if (isTaskKey(key, task.id)) {
          entries.set(key, history);
          refresh.add(key);
        }
      }
      for (const key of current.entryLoads.keys()) if (isTaskKey(key, task.id)) refresh.add(key);
    }
  }
  // Preserve overrides started while a connect(resume) snapshot was in flight.
  const byId = new Map(tasks.map((t) => [t.id, applyPendingOverrides(t)]));
  const previous = useAgents.getState();
  useAgents.setState({
    loaded: true,
    error: null,
    ...filterDockedTabs(previous, (id) => {
      if (id === HOME) return true;
      const task = byId.get(id);
      return !!task && (task.status !== "archived" || previous.tasks.get(id)?.status === "archived");
    }),
    tasks: byId,
    unread: initialUnread,
    entries,
    entryRevisions: new Map(),
    pendingPrompts: new Map(),
    entryLoads: new Map(),
    changes: new Map(),
    recordedChanges: new Map(),
    groupedChanges: new Map(),
    turnChanges: new Map(),
    // The previous list stays until the refresh below replaces it, so pickers don't flash empty.
    ...(useProject.getState().project?.trusted === false ? { providers: [] } : {}),
    organizeRoot,
    organize: pruneOrganize(loadOrganize(organizeRoot), tasks),
  });
  const organizationReady = hostSupports("agent_organize") ? startOrganizationSync(root) : undefined;
  if (pending) {
    for (const key of refresh) {
      const slash = key.indexOf("/");
      if (slash < 0) void loadEntries(key);
      else void loadEntries(key.slice(0, slash), key.slice(slash + 1));
    }
    for (const event of pending) onEvent(event);
    pending = null;
  }
  void loadReview();
  // The task list is usable while the host discovers installed providers.
  const providersReady = useProject.getState().project?.trusted !== false ? refreshProviders() : undefined;
  notifyTabTitlesChanged();
  void loadSwarms(() => gen === generation && !resume?.aborted);
  if (
    !auxiliaryWindow() &&
    useProject.getState().project?.trusted !== false &&
    typeof (commands as Partial<typeof commands>).agentReconcileInterrupted === "function"
  ) {
    void reconcileInterruptedOnConnect(gen, location);
  }
  // Restored tabs of tasks deleted meanwhile close, like editors of deleted files.
  const editors = editorService();
  for (const t of editors.openTabs?.() ?? []) {
    const task = (t.input.data as { task?: string } | undefined)?.task;
    if (
      (t.input.kind === SESSION_KIND ||
        t.input.kind === CHANGES_KIND ||
        t.input.kind === USAGE_KIND ||
        t.input.kind === SWARM_KIND) &&
      task &&
      !useAgents.getState().tasks.has(task)
    ) {
      // oxlint-disable-next-line no-await-in-loop -- closeInput takes a tabs-state snapshot and may await guarded/busy closes; parallel closes could stack prompts/evictions
      await editors.closeInput?.(t.input.key);
      continue;
    }
    const batchId = (t.input.data as { batchId?: string } | undefined)?.batchId;
    if (
      t.input.kind === COMPARE_KIND &&
      batchId &&
      ![...useAgents.getState().tasks.values()].some((item) => item.batch?.id === batchId)
    )
      // oxlint-disable-next-line no-await-in-loop -- closeInput takes a tabs-state snapshot and may await guarded/busy closes; parallel closes could stack prompts/evictions
      await editors.closeInput?.(t.input.key);
  }
  if (!resume) await Promise.all([providersReady, organizationReady]);
}

type EntryEvent = Extract<AgentEvent, { type: "entry" | "append" | "toolOutput" }>;

/** Entry events that arrived while their conversation loaded, applied on top of the copy it loads. */
const arrivedWhileLoading = new Map<string, EntryEvent[]>();

/** `entries` with the event applied; `null` when the copy can't take it. */
function applyEntryEvent(entries: AgentEntry[], e: EntryEvent): AgentEntry[] | null {
  const index = e.index - firstEntry(entries);
  if (index < 0) return entries;
  if (e.type === "append" || e.type === "toolOutput") {
    const next = appendEntry(entries, index, e.from, e.text);
    return next && withPage(next, historyPage(entries));
  }
  const have = entries[index];
  // Sent before the loaded copy was read: that copy already holds more of the message.
  if (
    have &&
    (have.type === "agent" || have.type === "thought") &&
    e.entry.type === have.type &&
    have.text.length > e.entry.text.length &&
    have.text.startsWith(e.entry.text)
  )
    return entries;
  const next = upsertEntry(entries, index, e.entry);
  return next && withPage(next, historyPage(entries));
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
    const index = e.index - firstEntry(current);
    if (index < 0) return;
    // The first nonblank text moves the turn's actions to this reply (replyTurns).
    // Publish a new list for that change. Other chunks only replace individual entries.
    const entry = current[index];
    if (entry?.type !== "agent" || entry.text.trim() || !e.text.trim()) {
      const changed = appendEntryInPlace(current, index, e.from, e.text);
      if (changed === null) void loadEntries(e.task, e.subagent);
      else if (changed) bumpEntryRevision(key);
      return;
    }
  } else {
    const index = e.index - firstEntry(current);
    if (index < 0) return;
    const have = current[index];
    if (
      have &&
      (have.type === "agent" || have.type === "thought") &&
      e.entry.type === have.type &&
      have.text.length > e.entry.text.length &&
      have.text.startsWith(e.entry.text)
    )
      return;
    if (have && updateEntryInPlace(current, index, e.entry)) {
      if (have !== e.entry) bumpEntryRevision(key);
      return;
    }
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

function clearTaskMaps(taskId: string, keepPosition = false) {
  forgetClosed(taskId);
  for (const key of [...arrivedWhileLoading.keys()]) {
    if (isTaskKey(key, taskId)) arrivedWhileLoading.delete(key);
  }
  // Mounted streams write into this map directly, so it is pruned in place rather than replaced.
  const positions = useAgents.getState().scrollPositions;
  if (!keepPosition)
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
  let recordedChanges: Map<string, AgentRecordedChange[]> | undefined;
  if (s.recordedChanges.has(taskId)) {
    recordedChanges = new Map(s.recordedChanges);
    recordedChanges.delete(taskId);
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
  if (!entries && !entryLoads && !changes && !recordedChanges && !groupedChanges && !turnChanges) return null;
  return {
    ...(entries ? { entries } : {}),
    ...(entryLoads ? { entryLoads } : {}),
    ...(changes ? { changes } : {}),
    ...(recordedChanges ? { recordedChanges } : {}),
    ...(groupedChanges ? { groupedChanges } : {}),
    ...(turnChanges ? { turnChanges } : {}),
  };
}

function dropTaskCache(taskId: string, keepPosition = false) {
  clearTaskMaps(taskId, keepPosition);
  useAgents.setState((s) => withoutTaskCache(s, taskId) ?? s);
}

function closeTaskTabs(taskId: string) {
  const editors = editorService();
  const close = editors.closeInput;
  if (!close) return;
  const tabs = editors.openTabs?.();
  let pending = Promise.resolve(close(sessionKey(taskId)));
  for (const key of [changesKey(taskId), usageKey(taskId)]) {
    if (tabs?.some((t) => t.input.key === key)) pending = pending.then(() => close(key));
  }
}

function isTaskOpenInUi(taskId: string): boolean {
  const s = useAgents.getState();
  if (s.docked === taskId) return true;
  const batchId = s.tasks.get(taskId)?.batch?.id ?? null;
  return (editorService().openTabs?.() ?? []).some((t) => {
    if (t.input.kind === SESSION_KIND || t.input.kind === CHANGES_KIND || t.input.kind === USAGE_KIND) {
      return (t.input.data as { task?: string } | undefined)?.task === taskId;
    }
    if (batchId && t.input.kind === COMPARE_KIND) {
      return (t.input.data as { batchId?: string } | undefined)?.batchId === batchId;
    }
    return false;
  });
}

/** Whether a background trigger should reload a task's changes: only while they are shown or still cached. */
function wantsChanges(taskId: string): boolean {
  const s = useAgents.getState();
  return (
    s.changes.has(taskId) ||
    s.recordedChanges.has(taskId) ||
    s.groupedChanges.has(taskId) ||
    s.turnChanges.has(taskId) ||
    isTaskOpenInUi(taskId)
  );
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
    if (!isTaskOpenInUi(oldest))
      dropTaskCache(oldest, !!draftWorkspace() || useAgents.getState().dockedTabs.includes(oldest));
  }
}

// Keep image attachments, queue edits and reading positions in memory; the usual
// debounced text/file persistence remains the fallback after a cold launch.
type PhoneDrafts = Pick<
  AgentsState,
  | "draft"
  | "composers"
  | "stashes"
  | "history"
  | "queuedEdits"
  | "scrollPositions"
  | "docked"
  | "homeOpen"
  | "lastComposer"
  | "lastTask"
>;
const phoneDrafts = new Map<string, PhoneDrafts>();

function leaveWorkspace() {
  const workspace = draftWorkspace();
  if (!workspace) return;
  const { draft, composers, stashes, history, queuedEdits, scrollPositions, docked, homeOpen, lastComposer, lastTask } =
    useAgents.getState();
  phoneDrafts.set(workspace, {
    draft,
    composers,
    stashes,
    history,
    queuedEdits,
    scrollPositions,
    docked,
    homeOpen,
    lastComposer,
    lastTask,
  });
  setDraftWorkspace(null);
  submittedDrafts.clear();
  shellRuns.clear();
  useAgents.setState({
    draft: savedDraft({}),
    composers: new Map(),
    stashes: [],
    history: [],
    queuedEdits: new Map(),
    scrollPositions: new Map(),
    shellRunning: new Set(),
    lastComposer: HOME,
    lastTask: null,
    homeOpen: false,
    homeGroup: null,
    docked: null,
    focus: null,
  });
}

export function disconnect() {
  retiredTasks.clear();
  for (const restore of [...pendingRestores]) restore();
  leaveWorkspace();
  stopOrganizationSync();
  resetReview();
  generation++;
  arrivedWhileLoading.clear();
  clearMobileImages();
  modelFlights.clear();
  clearOverrideFlights();
  closedTaskMru.length = 0;
  clearChangeRefreshes();
  resetAllAgentFontZoom();
  resetAgentDiffComments();
  resetSwarms();
  resetMcpCatalog();
  resetSkillsCatalog();
  resetMemoryCatalog();
  useAgents.setState({
    limits: new Map(),
    limitInfo: new Map(),
    loaded: false,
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
    modelCatalogs: new Map(),
    modelRequests: new Set(),
    modelRequestTargets: new Map(),
    queuedEdits: new Map(),
    organize: EMPTY_ORGANIZE,
    organizeRoot: null,
    docked: null,
    dockedTabs: [],
    lastTask: null,
    homeOpen: false,
    homeGroup: null,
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
    case "review":
      receiveReview(e.files);
      if (e.leftOut && !auxiliaryWindow()) warnLeftOut();
      break;
    case "taskOrganization":
      receiveOrganization(e.revision, e.organization);
      break;
    case "task": {
      if (retiredTasks.has(e.task.id)) return;
      const prev = s.tasks.get(e.task.id);
      useAgents.setState({ tasks: new Map(s.tasks).set(e.task.id, applyPendingOverrides(e.task)) });
      if (
        prev &&
        (prev.title !== e.task.title ||
          prev.status !== e.task.status ||
          isInterrupted(prev) !== isInterrupted(e.task) ||
          isWaitingForNetwork(prev) !== isWaitingForNetwork(e.task))
      )
        notifyTabTitlesChanged();
      if (prev && !isBusy(prev.status) && isBusy(e.task.status)) forgetAnswered();
      if (e.task.status !== "needsInput" && askedInPopup.delete(e.task.id))
        notifications().expire?.(attentionKey(e.task.id));
      if (e.task.unread && !prev?.unread) markUnread(e.task.id);
      else if (prev?.unread && !e.task.unread) setUnread(e.task.id, false, false);
      if (e.task.status === "archived") {
        setUnread(e.task.id, false, false);
        if (prev && prev.status !== "archived") {
          useAgents.setState(retireTaskTab(s, e.task.id));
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
      if (retiredTasks.has(e.task)) return;
      markUnread(e.task);
      const current = s.tasks.get(e.task);
      if (current && current.status !== "archived" && viewing(e.task) && !s.quietTasks.has(e.task) && isTauri())
        void commands.agentMarkRead?.(e.task)?.catch(() => {});
      notifyAttention(e.task, e.eventId, e.reason);
      break;
    }
    case "notice": {
      if (auxiliaryWindow() || retiredTasks.has(e.task) || s.quietTasks.has(e.task)) return;
      const level = e.severity === "error" || e.severity === "warning" ? e.severity : "info";
      notifications().notify({
        level,
        title:
          e.title === "Files saved in the IDE were kept during rollback"
            ? tx("Files saved in the IDE were kept during rollback")
            : e.title,
        body: e.description ?? undefined,
        group: "tools",
        verbatim: true,
      });
      break;
    }
    case "removed": {
      if (s.quietTasks.has(e.id) || s.tasks.get(e.id)?.imported) retiredTasks.add(e.id);
      clearTaskMaps(e.id);
      clearOverrideFlights(e.id);
      clearAgentDiffComments(e.id);
      const tasks = new Map(s.tasks);
      tasks.delete(e.id);
      const composers = new Map(s.composers);
      composers.delete(e.id);
      // The comparison's shared composer can't be reopened once its last attempt is gone.
      const batch = s.tasks.get(e.id)?.batch?.id;
      const gone = batch && ![...tasks.values()].some((t) => t.batch?.id === batch) ? [compareKey(batch)] : [];
      for (const key of gone) composers.delete(key);
      const removed = [e.id, ...gone];
      saveComposerDraftsImmediate(composers, removed);
      announceRemoved(removed);
      const queuedEdits = new Map(s.queuedEdits);
      queuedEdits.delete(e.id);
      const unread = new Set(s.unread);
      unread.delete(e.id);
      // A deleted task leaves its group and the pinned area.
      const organize = pruneOrganize(s.organize, tasks.values());
      if (organize !== s.organize) saveOrganize(s.organizeRoot, organize);
      useAgents.setState({
        tasks,
        composers,
        queuedEdits,
        unread,
        ...withoutTaskCache(s, e.id),
        organize,
        ...retireTaskTab(s, e.id),
      });
      clearAgentTaskFontZoom(sessionKey(e.id));
      clearDismissedAssets(e.id);
      forgetHiddenEdits(e.id);
      closeTaskTabs(e.id);
      break;
    }
    case "truncated": {
      const current = s.entries.get(e.task);
      if (current || s.entryLoads.has(e.task)) {
        const start = firstEntry(current);
        const page = historyPage(current);
        if (!current || (start > 0 && e.length <= start) || s.entryLoads.has(e.task)) {
          const entryLoads = new Map(s.entryLoads);
          entryLoads.delete(e.task);
          arrivedWhileLoading.delete(e.task);
          useAgents.setState({ entryLoads });
          void loadEntries(e.task);
        } else {
          const kept = withPage(current.slice(0, e.length - start), page && { start, earlier: page.earlier });
          useAgents.setState({ entries: new Map(s.entries).set(e.task, kept) });
        }
      }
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
      const limits = new Map(s.limits);
      const limitInfo = new Map(s.limitInfo);
      const key = limitKey(e.provider, e.task, e.model);
      if (e.limits.length) {
        limits.set(key, e.limits);
        limitInfo.set(key, { plan: e.plan, updated: Date.now() });
      } else {
        for (const id of limits.keys()) {
          if (id === key || (!e.task && id.startsWith(e.provider + "\0"))) {
            limits.delete(id);
            limitInfo.delete(id);
          }
        }
      }
      useAgents.setState({ limits, limitInfo });
      break;
    }
    case "entry": {
      onEntryEvent(s, e);
      if (
        e.entry.type === "tool" &&
        e.entry.status === "completed" &&
        (e.entry.diffs.length || e.entry.locations.some((loc) => parseClaudeWorktreePath(loc) !== null))
      ) {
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
function notifyAttention(taskId: string, eventId: string, reason: "finished" | "input" | "failed") {
  // The project window remains responsible for task notifications.
  if (auxiliaryWindow() || useActiveWorkspace.getState().current) return;
  if (viewing(taskId) || useAgents.getState().quietTasks.has(taskId)) return;
  const { tasks, providers } = useAgents.getState();
  const task = tasks.get(taskId);
  // A swarm member reports to its coordinator, whose own turn end is the news.
  if (reason === "finished" && task?.swarm && task.swarm.member !== "coordinator") return;
  if (reason === "input") flashTaskbarForRequest();
  const title = task?.title ?? "Agent";
  const icon =
    task?.swarm?.member === "coordinator" ? "swarm" : task ? agentIcon(task.provider, providers) : "toolwindow-agents";
  const body =
    reason === "input"
      ? "Waiting for your answer"
      : reason === "failed"
        ? (task?.error ?? "The agent stopped")
        : "Finished";
  const key = attentionKey(taskId);
  if (reason === "input") askedInPopup.add(taskId);
  else askedInPopup.delete(taskId);
  // Whatever the popup type of the group; only muting the notification itself silences it.
  const silent = !isMuted({ key }) && playAgentSound(eventId, reason);
  notifications().notify({
    level: reason === "failed" ? "error" : "info",
    icon,
    title,
    body,
    key,
    silent,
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

async function decodeSnapshot<T>(encoded: string): Promise<T> {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  const stream = new Response(bytes).body!.pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).json();
}

/** Most entries requested per explicit range page so even older servers stay well under the JSON-RPC wire budget. */
const MAX_HISTORY_PAGE_RANGE = 500;

function isMissingRemoteCommand(error: unknown, command: string): boolean {
  return error instanceof Error && error.message.includes(`command ${command} is not available remotely`);
}

async function readPage(task: string, subagent: string | null, before: number | null, from: number | null) {
  const page = await withHistoryTimeout(call(commands.agentEntriesMobile(task, subagent, before, from)));
  const entries = await decodeSnapshot<AgentEntry[]>(page.entries);
  bindMobileImages(task, subagent, entries, page.images, page.start);
  return { entries, start: page.start, earlier: page.earlier };
}

/** One decoded page of a conversation, with the absolute index of its first entry. */
export interface EntriesPage {
  entries: AgentEntry[];
  start: number;
}

/**
 * One page of a conversation: compressed and bounded when the host supports `agent_entries_mobile`.
 * A host without it falls back to unpaged entries with `start: 0`.
 */
export async function readEntriesPage(
  task: string,
  subagent: string | null,
  before: number | null,
  from: number | null,
): Promise<EntriesPage> {
  if (hostSupports("agent_entries_mobile") && typeof DecompressionStream !== "undefined") {
    try {
      return await readPage(task, subagent, before, from);
    } catch (error) {
      if (!isMissingRemoteCommand(error, "agent_entries_mobile")) throw error;
    }
  }
  const entries = await withHistoryTimeout(readUnpagedEntries(task, subagent));
  return { entries, start: 0 };
}

/** Over a network, pages arrive compressed and images are read as they are shown. */
function pagesHistory() {
  return (
    phoneServes("agent_entries_mobile") ||
    (!!commandSession() && hostSupports("agent_entries_mobile") && typeof DecompressionStream !== "undefined")
  );
}

async function readUnpagedEntries(task: string, subagent: string | null): Promise<AgentEntry[]> {
  // A host built before the command sends every image in the response.
  if (hostSupports("agent_conversation")) {
    try {
      const { entries, images } = await call(commands.agentConversation(task, subagent));
      bindMobileImages(task, subagent, entries, images, 0);
      return entries;
    } catch (error) {
      if (!isMissingRemoteCommand(error, "agent_conversation")) throw error;
    }
  }
  return call(commands.agentEntries(task, subagent));
}

async function readRangeBefore(
  task: string,
  subagent: string | null,
  before: number,
  from: number,
  isCurrent: () => boolean = () => true,
): Promise<{ entries: AgentEntry[]; start: number }> {
  const chunks: AgentEntry[][] = [];
  let cursor = before;
  while (cursor > from && isCurrent()) {
    const target = Math.max(from, cursor - MAX_HISTORY_PAGE_RANGE);
    // oxlint-disable-next-line no-await-in-loop -- pages are read sequentially backwards so each reply stays within the wire budget
    const older = await readPage(task, subagent, cursor, target);
    if (older.start + older.entries.length !== cursor || !older.entries.length) {
      throw new Error(tx("Unknown error"));
    }
    chunks.push(older.entries);
    cursor = older.start;
  }
  return { entries: chunks.length ? chunks.reverse().flat() : [], start: cursor };
}

/** The whole conversation. When it has too many images for one response, they are read as they are shown. */
export async function readEntries(task: string, subagent: string | null): Promise<AgentEntry[]> {
  if (pagesHistory()) {
    try {
      const first = await readPage(task, subagent, null, null);
      if (first.start === 0) return first.entries;
      const older = await readRangeBefore(task, subagent, first.start, 0);
      return older.entries.concat(first.entries);
    } catch (error) {
      if (!isMissingRemoteCommand(error, "agent_entries_mobile")) throw error;
    }
  }
  return readUnpagedEntries(task, subagent);
}

async function readConversation(task: string, subagent: string | null, isCurrent: () => boolean) {
  if (pagesHistory()) {
    try {
      const saved = useAgents.getState().scrollPositions.get(entriesKey(task, subagent));
      const from = saved?.stick === false ? (saved.from ?? null) : null;
      let { entries, start, earlier } = await readPage(task, subagent, null, null);
      if (from !== null && from < start) {
        const older = await readRangeBefore(task, subagent, start, from, isCurrent);
        if (older.entries.length) {
          entries = older.entries.concat(entries);
          start = older.start;
          earlier = earlier.filter(([i]) => i < start);
        }
      }
      return withPage(entries, { start, earlier });
    } catch (error) {
      if (!isMissingRemoteCommand(error, "agent_entries_mobile")) throw error;
    }
  }
  return withHistoryTimeout(readUnpagedEntries(task, subagent));
}

/** Read only the missing range, keeping live updates to the tail while the request is in flight. */
export async function loadEarlierEntries(
  task: string,
  subagent: string | null,
  from: number | null = null,
): Promise<void> {
  const key = entriesKey(task, subagent);
  while (true) {
    const page = historyPage(useAgents.getState().entries.get(key));
    if (!page || (from !== null && from >= page.start)) return;
    if (page.loading) {
      const before = page.start;
      // oxlint-disable-next-line no-await-in-loop -- coalesce with the in-flight page before deciding whether another chunk is needed
      await page.loading;
      if (from === null || (historyPage(useAgents.getState().entries.get(key))?.start ?? 0) >= before) return;
      continue;
    }
    const target = from !== null ? Math.max(from, page.start - MAX_HISTORY_PAGE_RANGE) : null;
    let advanced = false;
    page.loading = readPage(task, subagent, page.start, target)
      .then(({ entries, start }) => {
        const state = useAgents.getState();
        const tail = state.entries.get(key);
        if (!tail || historyPage(tail) !== page || state.entryLoads.has(key)) return;
        if (start + entries.length !== page.start || !entries.length) throw new Error(tx("Unknown error"));
        const combined = withPage(entries.concat(tail), { start, earlier: page.earlier.filter(([i]) => i < start) });
        useAgents.setState({ entries: new Map(state.entries).set(key, combined) });
        advanced = true;
      })
      .catch((error) => {
        if (historyPage(useAgents.getState().entries.get(key)) === page) {
          notifications().notify({ level: "error", title: tx`Couldn't load the conversation: ${String(error)}` });
        }
      })
      .finally(() => {
        delete page.loading;
      });
    // oxlint-disable-next-line no-await-in-loop -- each chunk advances `page.start` before requesting the next slice
    await page.loading;
    if (!advanced || from === null) return;
  }
}

/** Loads the entries of the task's conversation, or of its subagent `subagent`'s. */
export async function loadEntries(task: string, subagent: string | null = null, replacePending = false): Promise<void> {
  const key = entriesKey(task, subagent);
  if (!replacePending && useAgents.getState().entryLoads.get(key)?.error === null) return;
  const load = { error: null };
  useAgents.setState((s) => ({
    entryLoads: new Map(s.entryLoads).set(key, load),
  }));
  try {
    const entries = await readConversation(task, subagent, () => useAgents.getState().entryLoads.get(key) === load);
    if (useAgents.getState().entryLoads.get(key) !== load) return;
    let loaded: AgentEntry[] = entries;
    for (const event of arrivedWhileLoading.get(key) ?? []) loaded = applyEntryEvent(loaded, event) ?? loaded;
    arrivedWhileLoading.delete(key);
    useAgents.setState((s) => {
      const entryLoads = new Map(s.entryLoads);
      entryLoads.delete(key);
      return { entries: new Map(s.entries).set(key, loaded), entryLoads };
    });
    // The desktop's assets, usage and prompt history cover the whole conversation.
    if (!phoneServes("agent_entries_mobile")) void loadEarlierEntries(task, subagent, 0);
    if (subagent === null) {
      const taskMeta = useAgents.getState().tasks.get(task);
      if (
        taskMeta?.isolation === "local" &&
        (historyPage(loaded) != null ||
          loaded.some(
            (entry) =>
              entry.type === "subagent" ||
              (entry.type === "tool" &&
                (entry.diffs.some((d) => parseClaudeWorktreePath(d.path) !== null) ||
                  entry.locations.some((loc) => parseClaudeWorktreePath(loc) !== null))),
          ))
      ) {
        void refreshChanges(task);
      }
    }
  } catch (e) {
    if (useAgents.getState().entryLoads.get(key) !== load) return;
    arrivedWhileLoading.delete(key);
    const error = (e instanceof Error ? e.message : String(e)).trim() || tx("Unknown error");
    useAgents.setState((s) => ({
      entryLoads: new Map(s.entryLoads).set(key, { error }),
    }));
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

/** Always loads the task's net changes since `base_commit` into `s.changes`, independent of `groupByCommit`. */
export async function refreshSinceStartChanges(task: string): Promise<void> {
  if (!useAgents.getState().tasks.has(task)) return;
  const gen = generation;
  const list = await call(commands.agentChanges(task, null)).catch(() => []);
  if (gen !== generation || !useAgents.getState().tasks.has(task)) return;
  useAgents.setState((s) => ({ changes: new Map(s.changes).set(task, list) }));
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
        refreshRecordedChanges(task, stillWanted),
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

async function refreshRecordedChanges(task: string, stillWanted: () => boolean): Promise<void> {
  if (typeof commands.agentRecordedChanges !== "function") return;
  try {
    const recorded = await call(commands.agentRecordedChanges(task));
    if (!stillWanted()) return;
    useAgents.setState((s) => ({ recordedChanges: new Map(s.recordedChanges).set(task, recorded) }));
  } catch (e) {
    // Older remote servers without `agent_recorded_changes` return `protocol` (METHOD_NOT_FOUND)
    // or `unavailable`: leave the entry unset so the UI falls back to conversation entries.
    if (!stillWanted() || isErrorKind(e, "unavailable") || isErrorKind(e, "protocol")) return;
    useAgents.setState((s) => ({ recordedChanges: new Map(s.recordedChanges).set(task, []) }));
  }
}

async function refreshTaskChanges(task: string, stillWanted: () => boolean): Promise<void> {
  // Local tasks have no commits of their own to group: the flat list is their only view.
  const taskMeta = useAgents.getState().tasks.get(task);
  const projectRoot = useProject.getState().project?.root ?? null;
  const grouped = useChangesOptions.getState().groupByCommit && !!taskMeta && isWorktreeSession(taskMeta, projectRoot);
  if (grouped) {
    try {
      const [review, flat] = await Promise.all([
        call(commands.agentGroupedChanges(task)),
        taskMeta?.batch ? call(commands.agentChanges(task, null)).catch(() => []) : Promise.resolve(null),
      ]);
      if (!stillWanted()) return;
      useAgents.setState((s) => ({
        groupedChanges: new Map(s.groupedChanges).set(task, review),
        ...(flat ? { changes: new Map(s.changes).set(task, flat) } : {}),
      }));
    } catch {
      if (!stillWanted()) return;
      // The worktree is gone or not a repository: nothing to list.
      useAgents.setState((s) => ({
        groupedChanges: new Map(s.groupedChanges).set(task, { uncommitted: [], commits: [] }),
        ...(taskMeta?.batch ? { changes: new Map(s.changes).set(task, []) } : {}),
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

/** Runs a copy to or from the checkout, and shows it until the list was read again or that takes long. */
async function copying<T>(task: string, paths: readonly string[] | null, copy: () => Promise<T>) {
  const mine = { task, paths };
  useAgents.setState((s) => ({ copies: [...s.copies, mine] }));
  try {
    return await copy();
  } finally {
    // An older list can do no harm: its versions are refused.
    await Promise.race([refreshChanges(task), new Promise((done) => setTimeout(done, 10_000))]);
    useAgents.setState((s) => ({ copies: s.copies.filter((other) => other !== mine) }));
  }
}

/** A file to accept, with its row when the list has one. */
export type AcceptedFile = Pick<AgentChange, "relPath"> & Partial<AgentChange>;

/** Copies `files` as their rows show them, the first with this `text`, into the local checkout, uncommitted. */
export function acceptChanges(
  task: string,
  files: readonly AcceptedFile[] | null,
  text: KnownText | null = null,
): Promise<AgentAcceptOutcome> {
  const paths = files && files.map((file) => file.relPath);
  // A rename shows its old name gone.
  const old = (files ?? []).flatMap((f): [string, string][] => (f.oldPath ? [[f.oldPath, ""]] : []));
  const own = (files ?? []).flatMap((f): [string, string][] => (f.accept ? [[f.relPath, f.accept.version]] : []));
  const versions = files && Object.fromEntries([...old, ...own]);
  return copying(task, paths, async () => {
    // What is typed in either file must be known there, to be left alone.
    await whenAllSynced().catch(() => {});
    return call(commands.agentAcceptChanges(task, paths, versions, text));
  });
}

/** Puts back the files that accepting `task` replaced, leaving later edits by the user alone. */
export function unacceptChanges(task: string): Promise<AgentAcceptOutcome> {
  return copying(task, [], () => call(commands.agentUnacceptChanges(task)));
}

/** Swaps accepted changes in the local checkout from `fromTask` to `toTask`. */
export async function swapAcceptedChanges(
  fromTask: string,
  toTask: string,
  relPaths: string[] | null = null,
): Promise<AgentAcceptOutcome> {
  try {
    return await call(commands.agentSwapAcceptedChanges(fromTask, toTask, relPaths));
  } finally {
    await Promise.all([refreshChanges(fromTask), refreshChanges(toTask)]);
  }
}

/** Runs or re-runs an AI Judge evaluation over the finished attempts of `batchId`. */
export async function judgeComparisonBatch(
  batchId: string,
  target: NewAgentBatchTarget | null = null,
): Promise<AgentTask> {
  const judge = await call(commands.agentJudgeBatch(batchId, target));
  useAgents.setState((s) => ({
    tasks: s.tasks.has(judge.id) ? s.tasks : new Map(s.tasks).set(judge.id, judge),
  }));
  return judge;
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
  const before = useAgents.getState().providers;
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
    return {
      providers,
      modelCatalogs,
      modelRequestTargets,
      draft: visibleDraft(s.draft, providers, s.hiddenProviders),
    };
  });
  // Session tabs show their agent's logo.
  if ([...before, ...providers].some(({ id }) => agentIcon(id, before) !== agentIcon(id, providers)))
    notifyTabTitlesChanged();
  // Heal the draft's provider once the real list is in: settings pin > last used > installed.
  // An empty list is discovery still pending, not evidence the chosen provider is gone.
  const { draft } = useAgents.getState();
  if (providers.length && !providers.some((p) => p.id === draft.provider && p.installed)) {
    updateDraft({
      provider: resolveDefaultProvider(providers, draft.provider, useProject.getState().settings?.agents?.defaultAgent),
    });
  }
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
export function openTask(task: string, options: { focus?: boolean; replaceHome?: boolean } = {}) {
  if (routeToWindow(task)) return;
  if (sessionLocation() === "toolWindow") {
    showDockedTask(task, options.replaceHome);
    return;
  }
  forgetClosed(task);
  useAgents.setState({ lastTask: task, homeOpen: false, lastComposer: task });
  openTaskInEditor(task, options.focus ?? true);
}

/**
 * Opens a subagent's read-only page: its own tab beside the parent (the docked session shows it in
 * place). A subagent is not a task, so the tab keys on `agent:<task>/<subagent>`.
 */
export function openSubagent(task: string, subagent: string, options: { focus?: boolean } = {}) {
  if (routeToWindow(task)) return;
  forgetClosed(task);
  if (sessionLocation() === "toolWindow") {
    showDockedTask(task, false, subagent);
    return;
  }
  useAgents.setState({ lastTask: task, homeOpen: false, lastComposer: task });
  const parent = useAgents.getState().tasks.get(task);
  const sub = parent?.subagents?.find((s) => s.id === subagent);
  void editorService().openInput(
    {
      kind: SESSION_KIND,
      key: subagentKey(task, subagent),
      data: { task, subagent, title: parent?.title, subTitle: sub ? subagentSummaryTitle(sub) : undefined },
    },
    { focus: options.focus ?? true },
  );
}

function openTaskInEditor(task: string, focus = true) {
  // The title rides along so a restored tab has it before the tasks load.
  const title = useAgents.getState().tasks.get(task)?.title;
  void editorService().openInput({ kind: SESSION_KIND, key: sessionKey(task), data: { task, title } }, { focus });
}

function dockedSelection(id?: string) {
  if (!id) return { docked: null, dockedSubagent: null, homeOpen: false };
  if (id === HOME) return { docked: null, dockedSubagent: null, homeOpen: true, lastComposer: HOME };
  forgetClosed(id);
  return { docked: id, dockedSubagent: null, homeOpen: false, lastTask: id, lastComposer: id };
}

/** Prefer the tab to the right of the selection, then its left neighbour. */
function filterDockedTabs(s: AgentsState, keep: (id: string) => boolean) {
  const active = s.homeOpen ? HOME : s.docked;
  const dockedTabs = s.dockedTabs.filter(keep);
  if (!active || keep(active)) return { dockedTabs };
  const index = s.dockedTabs.indexOf(active);
  const next = s.dockedTabs.slice(index + 1).find(keep) ?? dockedTabs.at(-1);
  return { dockedTabs, ...dockedSelection(next) };
}

function retireTaskTab(s: AgentsState, id: string) {
  return {
    ...(s.lastTask === id ? { lastTask: null } : {}),
    ...(s.lastComposer === id ? { lastComposer: HOME } : {}),
    ...filterDockedTabs(s, (key) => key !== id),
  };
}

/** Switch views without resetting the New Task draft's group or project. */
export function activateDockedTab(id: string, replaceHome = false) {
  const { docked, dockedTabs, focus } = useAgents.getState();
  let tabs = dockedTabs;
  if (useFormFactor.getState().formFactor === "phone") tabs = [];
  else if (!tabs.includes(id)) {
    tabs =
      replaceHome && tabs.includes(HOME) && !canSend(composerDraft(HOME))
        ? tabs.map((key) => (key === HOME ? id : key))
        : [...tabs, id];
  }
  // A previous Send to Agent focus request must not fire again when switching back with the arrow keys.
  useAgents.setState({ dockedTabs: tabs, focus: focus?.key === id ? focus : null, ...dockedSelection(id) });
  if (docked && docked !== id) releaseClosedTaskCache(docked);
}

/** Closing a tab leaves the task, its draft and any running turn intact. */
export function closeDockedTab(id: string) {
  const s = useAgents.getState();
  if (!s.dockedTabs.includes(id) && (s.homeOpen ? HOME : s.docked) !== id) return;
  useAgents.setState(filterDockedTabs(s, (key) => key !== id));
  if (id !== HOME) releaseClosedTaskCache(id);
}

function showDockedTask(task: string, replaceHome = false, subagent: string | null = null) {
  activateDockedTab(task, replaceHome);
  if (subagent) useAgents.setState({ dockedSubagent: subagent });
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
  useAgents.setState({ docked: null, dockedSubagent: null, homeOpen: false, dockedTabs: [] });
  // The docked task itself reopens in the new location unless the New Task page takes its place.
  if (previousDocked && (home || previousDocked !== task)) releaseClosedTaskCache(previousDocked);
  if (home) {
    openHome(undefined, s.homeGroup?.id);
  } else if (task) {
    openTask(task);
  } else if (location === "toolWindow") {
    openHome();
  }
}

/** Back from the session or New Task page shown in the tool window to the task list (a phone). */
export function closeInline() {
  const { docked } = useAgents.getState();
  useAgents.setState({ docked: null, dockedSubagent: null, homeOpen: false, dockedTabs: [] });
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
  useAgents.setState({ docked: null, dockedSubagent: null, homeOpen: false, dockedTabs: [] });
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
  startNewTask();
}

/**
 * Opens the New Task page for a brand-new task: the settings pin (`agents.defaultAgent`)
 * overrides the last-used agent when it is installed and differs. Explicit picks (the
 * chevron menu, mid-composition relocation via `openHome`) never pass through here.
 */
export function startNewTask(prompt?: string, group?: string) {
  const pin = useProject.getState().settings?.agents?.defaultAgent;
  const { providers, draft } = useAgents.getState();
  if (pin && pin !== draft.provider && providers.some((p) => p.id === pin && p.installed)) {
    updateDraft({ provider: pin, config: {} });
  }
  openHome(prompt, group);
}

/** Opens the New Task page; `prompt` pre-fills it, and its task starts in the user's `group`. */
export function openHome(prompt?: string, group?: string) {
  if (routeToWindow(null, prompt, group)) return;
  if (prompt === undefined && group === undefined && useAgents.getState().dockedTabs.includes(HOME)) {
    activateDockedTab(HOME);
    toolWindowService().show(TOOL_WINDOW, true);
    return;
  }
  const project = useProject.getState().project;
  useAgents.setState({ lastComposer: HOME, homeGroup: group ? { id: group } : null });
  if (project?.workspace) {
    const previous = useAgents.getState().draft.projectRoot;
    const external = useAgents.getState().draft.chosenRoot;
    // An externally chosen root survives: the picker owns it until the user picks elsewhere.
    if (!external) {
      const projectRoot = defaultTaskProject(project, editorService().activePath(), previous);
      if (projectRoot !== previous) updateDraft({ projectRoot, base: null });
    }
  }
  if (prompt !== undefined) updateComposer(HOME, { text: prompt });
  if (sessionLocation() === "toolWindow") {
    activateDockedTab(HOME);
    toolWindowService().show(TOOL_WINDOW, true);
    void editorService().closeInput?.(HOME_KEY);
    return;
  }
  void editorService().openInput({ kind: HOME_KIND, key: HOME_KEY, data: {} }, { focus: true });
}

/** Shows the New Task page to add to its message: unlike a new task, an open one keeps its group. */
function showHome() {
  const { homeGroup, homeOpen } = useAgents.getState();
  const open =
    homeOpen ||
    editorService()
      .openTabs?.()
      .some((tab) => tab.input.kind === HOME_KIND);
  openHome(undefined, open ? homeGroup?.id : undefined);
}

/** Puts what the New Task page just started in the group it was opened from. */
function joinHomeGroup(group: { id: string } | null, tasks: string[]) {
  if (!group) return;
  moveTasksToGroup(tasks, group.id);
  useAgents.setState((s) => (s.homeGroup === group ? { homeGroup: null } : {}));
}

function sessionChoices(options: AgentConfigOption[], serviceTier?: string): AgentConfigChoice[] {
  return options.flatMap((o) => {
    // An untouched Codex tier inherits the runtime's default; explicit Off must still be sent.
    const value = o.id === "service_tier" ? (serviceTier ?? null) : o.current;
    return value !== null && o.values.some((v) => v.value === value) ? [{ id: o.id, value }] : [];
  });
}

/**
 * Agents read and edit the files on disk, so a selection or file sent with a message must not be
 * older there than in the editor: unsaved documents are saved first, as before running a tool.
 * Undefined without an editor service, so callers only wait when there is something to save.
 */
function saveDocumentsForAgent(): Promise<void> | undefined {
  const editor = maybeEditorService();
  return editor?.saveAll?.({ skipUntitled: true }).catch(() => undefined);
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
  if (!providerId) return;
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
  await createNewTask(
    {
      projectRoot,
      prompt: outgoingPrompt(HOME, sent),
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
    },
    started,
    sent,
  ).then((task) => {
    if (command !== null && task && generation === started)
      void execShell(task.id, command).catch((e: unknown) =>
        notifications().notify({ level: "error", title: "Couldn't send the message", body: String(e) }),
      );
  });
}

/** What `agentCreate` sends; the launch flow reuses the draft's shape to start a task in the opened project. */
export interface NewTaskSpec {
  prompt: AgentPrompt;
  provider: string;
  config: { id: string; value: string }[];
  isolation: Isolation;
  base: string | null;
  worktreePath: string | null;
  mcpOverrides: Record<string, boolean>;
  skillOverrides: Record<string, AgentSkillMode>;
  memoryOverrides: AgentMemoryOverrides | null;
  idle: boolean;
  /** Swarm mode, with the prompt already normalized (`/swarm` stripped). */
  swarm?: boolean;
  /** Two or more targets (and an optional judge) start a comparison batch instead. */
  compareTargets?: { provider: string; config: Record<string, string> }[];
  compareJudge?: { provider: string; config: Record<string, string> } | null;
}

/** Starts the task a launch carried into this window. The carried prompt goes straight to
 * `agentCreate` through a launch-owned draft: the HOME composer is only a display for it, so
 * a draft the destination user is typing there is neither replaced nor cleared afterwards. */
export async function startCarriedTask(spec: NewTaskSpec): Promise<void> {
  // Two or more carried targets are a comparison: dispatch it like Compare Models does.
  if ((spec.compareTargets?.length ?? 0) >= 2) {
    const started = generation;
    // A launch is consumed as soon as the project opens, which can be before the host's provider
    // discovery lands. An empty list is discovery still pending, not evidence the slots are gone:
    // building from it would refuse every carried comparison, so wait for the real list first.
    if (useAgents.getState().providers.length === 0) await refreshProviders();
    if (generation !== started) return;
    // The same overrides and choice resolution a local Compare start applies: the carried
    // draft is only the spec, so it seeds a synthetic draft `buildTargetRequest` maps from
    // (it replaces `provider`/`config` with each slot's own).
    const carriedDraft: Draft = {
      provider: "",
      config: {},
      isolation: spec.isolation,
      base: null,
      mcpOverrides: spec.mcpOverrides,
      skillOverrides: spec.skillOverrides,
      memoryOverrides: spec.memoryOverrides ?? undefined,
    };
    const builtTargets: NewAgentBatchTarget[] = [];
    // A slot whose model choice this window no longer offers refuses to start; say so rather
    // than returning silently, the carried prompt stays in the home composer either way.
    for (const slot of spec.compareTargets ?? []) {
      const req = buildTargetRequest(slot.provider, slot.config, carriedDraft);
      if (!req) {
        notifications().notify({ level: "error", title: t("app.window.compareSlotUnavailable") });
        return;
      }
      builtTargets.push(req);
    }
    const builtJudge = spec.compareJudge
      ? buildTargetRequest(spec.compareJudge.provider, spec.compareJudge.config, carriedDraft)
      : null;
    if (builtJudge === null && spec.compareJudge) {
      notifications().notify({ level: "error", title: t("app.window.compareJudgeUnavailable") });
      return;
    }
    try {
      const created = await call(
        commands.agentCreateBatch({
          projectRoot: null,
          prompt: spec.prompt,
          isolation: spec.isolation,
          base: spec.isolation === "worktree" ? spec.base : null,
          targets: builtTargets,
          judge: builtJudge,
          idle: spec.idle,
        }),
      );
      if (generation !== started) return;
      useAgents.setState((s) => {
        const next = new Map(s.tasks);
        for (const task of created.tasks) {
          if (!next.has(task.id)) next.set(task.id, task);
        }
        return { tasks: next };
      });
      if (created.tasks.length > 1 || builtJudge) {
        openComparison(created.batchId, { title: created.tasks[0]?.title });
      } else if (created.tasks[0]) {
        openTask(created.tasks[0].id);
      }
      if (created.failures.length > 0) {
        notifications().notify({
          level: "warning",
          title: tx("Some comparison attempts could not start"),
          body: created.failures.map((f) => `${f.provider}: ${f.error}`).join("\n"),
        });
      }
    } catch (e) {
      if (generation === started) throw e;
    }
    return;
  }
  // A key no real composer uses: `clearSubmittedComposer` finds no match and keeps the
  // destination's own HOME draft, and the HOME editor is not force-closed around it.
  const carriedKey = "carried-launch";
  const carried: ComposerDraft = { ...emptyDraft(), text: spec.prompt.text };
  await createNewTask(
    { ephemeral: false, projectRoot: null, ...spec, swarm: spec.swarm ?? false },
    generation,
    carried,
    carriedKey,
  );
}

/** `agentCreate` with the post-start bookkeeping of the New Task page. Returns the started task.
 * `composerKey` is the composer `composer` came from; a launch-owned draft passes a key that
 * matches no real composer, so its bookkeeping never touches a window's own draft. */
async function createNewTask(
  request: NewAgentTask,
  started: number,
  composer: ComposerDraft,
  composerKey: string = HOME,
): Promise<AgentTask | null> {
  // What the New Task page was opened from: the new task joins that group.
  const group = useAgents.getState().homeGroup;
  try {
    const saving = saveDocumentsForAgent();
    if (saving) await saving;
    const task = await call(commands.agentCreate(request));
    if (generation !== started) return null;
    // Its first entry event can precede this reply. Let the session load its history on open.
    useAgents.setState((s) => ({
      tasks: s.tasks.has(task.id) ? s.tasks : new Map(s.tasks).set(task.id, task),
    }));
    joinHomeGroup(group, [task.id]);
    // Each swarm is chosen on purpose: it costs several agents' usage.
    updateDraft({ projectRoot: request.projectRoot, worktreePath: null, swarm: false });
    remember(composer.text.trim());
    clearSubmittedComposer(composerKey, composer, started, task.id);
    const closed = composerKey === HOME ? await editorService().closeInput?.(HOME_KEY) : true;
    if (generation === started && closed !== false) openTask(task.id, { replaceHome: composerKey === HOME });
    return task;
  } catch (e) {
    if (generation === started) throw e;
    return null;
  }
}

/** Opens the Parallel Comparison tab for `batchId` in the editor area. */
export function openComparison(batchId: string, options: { focus?: boolean; title?: string } = {}) {
  const state = useAgents.getState();
  const { title: batchTitle, attempts } = collectBatchTasks(state.tasks.values(), batchId, true);
  for (const t of attempts) forgetClosed(t.id);
  const title = options.title ?? (batchTitle || undefined);
  useAgents.setState({ lastComposer: compareKey(batchId) });
  void editorService().openInput(
    { kind: COMPARE_KIND, key: compareKey(batchId), data: { batchId, title } },
    { focus: options.focus ?? true },
  );
}

/** Updates Compare Models targets on the New Task draft, auto-switching to New worktree when entering compare mode. */
export function setCompareTargets(targets: CompareAttemptTarget[], judge?: CompareJudgeTarget | null) {
  const current = useAgents.getState().draft;
  const wasCompare = (current.compareTargets?.length ?? 0) >= 2;
  const isCompare = targets.length >= 2;
  const patch: Partial<Draft> = {
    compareTargets: targets,
    ...(judge !== undefined ? { compareJudge: judge } : {}),
  };
  if (isCompare && !wasCompare && !current.compareIsolationChosen) {
    patch.isolation = "worktree";
    patch.worktreePath = null;
  }
  if (!isCompare) {
    patch.compareIsolationChosen = false;
  }
  updateDraft(patch);
}

export function clearCompareTargets() {
  updateDraft({ compareTargets: [], compareJudge: null, compareIsolationChosen: false });
}

function buildTargetRequest(
  providerId: string,
  slotConfig: Record<string, string>,
  draft: Draft,
): NewAgentBatchTarget | null {
  const providers = useAgents.getState().providers;
  const provider = providers.find((p) => p.id === providerId);
  const slotChoices: AgentConfigChoice[] = Object.entries(slotConfig).map(([id, value]) => ({ id, value }));
  const options = draftConfig(provider, slotChoices);
  if (
    options.some(
      (o) =>
        o.category === "model" && slotConfig[o.id] !== undefined && !o.values.some((v) => v.value === slotConfig[o.id]),
    )
  ) {
    return null;
  }
  const config = sessionChoices(options, slotConfig.service_tier ?? providerDefaults(providerId).service_tier);
  return {
    provider: providerId,
    config,
    mcpOverrides: draft.mcpOverrides ?? {},
    skillOverrides: draft.skillOverrides ?? {},
    memoryOverrides: draft.memoryOverrides ?? null,
  };
}

/** Starts a parallel multi-model comparison batch and opens its Comparison tab. */
export async function startCompareTasks(
  isolation: Isolation = useAgents.getState().draft.isolation,
  projectRoot: string | null = null,
): Promise<void> {
  const { draft } = useAgents.getState();
  const targets = draft.compareTargets ?? [];
  if (targets.length < 2) return startTask(isolation, projectRoot, null);
  const composer = composerDraft(HOME);
  if (!canSend(composer)) return;
  const started = generation;
  const group = useAgents.getState().homeGroup;
  const command = shellCommand(composer);

  const builtTargets: NewAgentBatchTarget[] = [];
  for (const slot of targets) {
    const req = buildTargetRequest(slot.provider, slot.config, draft);
    if (!req) return;
    builtTargets.push(req);
  }
  const builtJudge = draft.compareJudge
    ? buildTargetRequest(draft.compareJudge.provider, draft.compareJudge.config, draft)
    : null;

  try {
    const saving = saveDocumentsForAgent();
    if (saving) await saving;
    const created = await call(
      commands.agentCreateBatch({
        projectRoot,
        prompt: outgoingPrompt(HOME, composer),
        isolation,
        base: isolation === "worktree" ? draft.base : null,
        targets: builtTargets,
        judge: builtJudge,
        idle: command !== null,
      }),
    );
    if (generation !== started) return;
    useAgents.setState((s) => {
      const next = new Map(s.tasks);
      for (const task of created.tasks) {
        if (!next.has(task.id)) next.set(task.id, task);
      }
      return { tasks: next };
    });
    joinHomeGroup(
      group,
      created.tasks.map((t) => t.id),
    );
    updateDraft({ projectRoot, worktreePath: null });
    remember(composer.text.trim());
    clearSubmittedComposer(
      HOME,
      composer,
      started,
      created.tasks.length > 1 || builtJudge ? compareKey(created.batchId) : created.tasks[0]?.id,
    );
    if (created.failures.length > 0) {
      notifications().notify({
        level: "warning",
        title: tx("Some comparison attempts could not start"),
        body: created.failures.map((f) => `${f.provider}: ${f.error}`).join("\n"),
      });
    }
    const closed = await editorService().closeInput?.(HOME_KEY);
    if (generation === started && closed !== false) {
      if (created.tasks.length > 1 || builtJudge) {
        if (!canSend(composerDraft(HOME))) closeDockedTab(HOME);
        openComparison(created.batchId, { title: created.tasks[0]?.title });
      } else if (created.tasks[0]) {
        openTask(created.tasks[0].id, { replaceHome: true });
      }
    }
    if (command !== null && generation === started) {
      for (const task of created.tasks) {
        void execShell(task.id, command).catch((e: unknown) =>
          notifications().notify({ level: "error", title: "Couldn't send the message", body: String(e) }),
        );
      }
    }
  } catch (e) {
    if (generation === started) throw e;
  }
}

/** Sends the composer draft `composerKey` to multiple comparison tasks in parallel. */
export async function sendComparisonPrompt(
  composerKey: string,
  taskIds: readonly string[],
  now: boolean,
): Promise<void> {
  if (!taskIds.length) return;
  const composer = composerDraft(composerKey);
  if (!canSend(composer)) return;
  const started = generation;
  const prompt = outgoingPrompt(composerKey, composer);
  const clearPreviews = taskIds.map((id) => previewSubmittedPrompt(id, prompt));
  const saving = saveDocumentsForAgent();
  if (saving) await saving;
  const results = await Promise.allSettled(taskIds.map((id) => call(commands.agentPrompt(id, prompt, now))));
  const failures: string[] = [];
  results.forEach((res, idx) => {
    if (res.status === "rejected") {
      clearPreviews[idx]?.();
      failures.push(res.reason instanceof Error ? res.reason.message : String(res.reason));
    }
  });
  if (failures.length === taskIds.length) {
    throw new Error(failures[0]);
  }
  if (failures.length > 0) {
    notifications().notify({
      level: "warning",
      title: tx("Couldn't send the message"),
      body: failures.join("\n"),
    });
  }
  remember(composer.text.trim());
  clearSubmittedComposer(composerKey, composer, started);
}

export async function refreshSession(task: string) {
  const started = generation;
  try {
    await call(commands.agentRefreshSession(task));
    if (started === generation && useAgents.getState().tasks.has(task)) await loadEntries(task, null, true);
  } catch (error) {
    if (started === generation && useAgents.getState().tasks.has(task))
      await showError(tx("Couldn't refresh the session"), error instanceof Error ? error.message : String(error));
  }
}

let externalScanSeq = 0;

export async function refreshExternalSessions(scope: SessionScope = useAgents.getState().externalScope) {
  const started = generation;
  const seq = ++externalScanSeq;
  try {
    const external = await call(commands.agentExternalSessions(scope));
    if (generation === started && seq === externalScanSeq)
      useAgents.setState({ external, externalScope: scope, externalError: null });
  } catch (e) {
    if (generation === started && seq === externalScanSeq)
      useAgents.setState({ externalError: e instanceof Error ? e.message : String(e) });
  }
}

export const showImportSessions = () => useAgents.setState({ importOpen: true });
export const hideImportSessions = () => useAgents.setState({ importOpen: false });

export const externalKey = (provider: string, sessionId: string) => `${provider}:${sessionId}`;

const parentKey = (s: ExternalSession) => (s.parentSessionId ? externalKey(s.provider, s.parentSessionId) : null);

/** `sessions` without the ones `gone` names and the subagents' sessions they started. */
export function withoutSessions(sessions: readonly ExternalSession[], gone: ReadonlySet<string>): ExternalSession[] {
  if (!gone.size) return [...sessions];
  const parents = new Map(sessions.map((s) => [externalKey(s.provider, s.sessionId), parentKey(s)]));
  return sessions.filter((s) => {
    let key: string | null = externalKey(s.provider, s.sessionId);
    // Bounded: recorded parents may form a cycle.
    for (let steps = 0; key && steps <= parents.size; steps++) {
      if (gone.has(key)) return false;
      key = parents.get(key) ?? null;
    }
    return true;
  });
}

/** The sessions to offer on their own: a subagent's belongs to the listed session that started it. */
export function ownSessions(sessions: readonly ExternalSession[]): ExternalSession[] {
  const listed = new Set(sessions.map((s) => externalKey(s.provider, s.sessionId)));
  return sessions.filter((s) => {
    const parent = parentKey(s);
    return !parent || !listed.has(parent);
  });
}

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
    external: withoutSessions(s.external, new Set([externalKey(provider, sessionId)])),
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

function outgoingPrompt(key: string, draft: ComposerDraft): AgentPrompt {
  const prompt = promptOf(key, draft);
  const editor = editorContext(key);
  return editor ? { ...prompt, editor } : prompt;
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
  save(draftStorageKey(HISTORY_KEY), history);
}

/** Sync agent visibility from Settings and prompts from other project windows. */
export function trackAgentPreferences(): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === HIDDEN_PROVIDERS_KEY || e.key === null) applyHiddenProviders(loadHiddenProviders());
    if (e.key === draftStorageKey(HISTORY_KEY)) useAgents.setState({ history: load<string[]>(e.key, []) });
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

/** Written when a task is deleted, so a window showing another project drops that task's drafts too. */
const REMOVED_KEY = "openidea.agents.removed.v1";

function announceRemoved(keys: string[]) {
  try {
    localStorage.setItem(REMOVED_KEY, JSON.stringify({ keys, at: Date.now() }));
  } catch {
    // Storage unavailable: other windows keep the drafts until they reload.
  }
}

/** Drops the drafts of tasks another window deleted; their ids are unique across projects. */
export function trackRemovedElsewhere(): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key !== REMOVED_KEY || !e.newValue) return;
    const { keys } = JSON.parse(e.newValue) as { keys: string[] };
    cancelPendingComposerDrafts(keys);
    const owned = (key: string) => keys.some((k) => key === k || key.startsWith(`edit:${k}:`));
    useAgents.setState((s) => {
      if (![...s.composers.keys()].some(owned)) return s;
      return { composers: new Map([...s.composers].filter(([key]) => !owned(key))) };
    });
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
  const history = state.entries.get(task);
  const index = history && firstEntry(history) + history.length;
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
      firstEntry(entries) + entries.length < index ||
      (firstEntry(entries) + entries.length > index &&
        entries.slice(index - firstEntry(entries)).some((e) => e.type === "user" && e.text === entry.text)) ||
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
  const currentTask = useAgents.getState().tasks.get(task);
  const canStartSwarm = !!currentTask && !currentTask.swarm && !currentTask.remote && !isRemoteWindow();
  const typedSwarm = canStartSwarm ? stripSwarmCommand(composer.text) : null;
  const swarm = canStartSwarm && ((composer.swarm ?? false) || typedSwarm !== null);
  const sent =
    typedSwarm !== null
      ? { ...composer, text: typedSwarm, swarm: swarm || undefined }
      : { ...composer, swarm: swarm || undefined };
  if (typedSwarm !== null && !canSend(sent)) return;
  const prompt = outgoingPrompt(task, sent);
  const clearPreview = previewSubmittedPrompt(task, prompt);
  const taken = takeSubmittedComposer(task, composer);
  try {
    const saving = saveDocumentsForAgent();
    if (saving) await saving;
    await call(commands.agentPrompt(task, prompt, now));
  } catch (error) {
    clearPreview?.();
    taken.restore();
    throw error;
  }
  if (generation !== started) return taken.restore();
  taken.settle();
  submittedDrafts.set(task, { draft: composer, prompt });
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

function turnActive(id: string) {
  const task = useAgents.getState().tasks.get(id);
  return !!task && isBusy(task.status) && !task.turnEnded;
}

/** Waits until a running turn has stopped, so it can be dropped. */
async function stopForEdit(task: string) {
  if (!turnActive(task)) return;
  await cancelTask(task);
  await settled(task);
  if (turnActive(task)) throw new Error(tx("The agent is still stopping. Try again once it has stopped."));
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
  // Resolve before rolling back: the rollback removes the source attachment.
  images = await originalImages(images);
  try {
    await stopForEdit(task);
    await call(commands.agentRollback(task, turn, true));
    const saving = saveDocumentsForAgent();
    if (saving) await saving;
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
  // Resolve before rolling back: the rollback removes the source attachment.
  images = await originalImages(images);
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
  const done = () => !turnActive(task);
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
  if (prior && turnActive(task)) {
    await call(commands.agentPrompt(task, prior.original.prompt, false)).catch(() => {
      /* best-effort re-queue of prior item before opening the next one */
    });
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
    swarm: item.prompt.swarm || undefined,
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
  // Only re-queue while the turn still runs; once it has ended, calling `agentPrompt` would
  // unexpectedly start a new turn instead of canceling.
  if (turnActive(task)) {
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

const patchTaskOverride = <K extends OverrideKey>(task: string, field: K, value: AgentTask[K]) =>
  useAgents.setState((s) => {
    const current = s.tasks.get(task);
    return current ? { tasks: new Map(s.tasks).set(task, { ...current, [field]: value }) } : s;
  });

function setTaskOverride<K extends OverrideKey>(id: string, key: K, next: AgentTask[K], rpc: () => Promise<AgentTask>) {
  const flights = overrideFlights[key];
  const gen = generation;
  let flight = flights.get(id);
  if (flight) {
    flight.pending += 1;
    flight.optimistic = next;
  } else {
    const prev = useAgents.getState().tasks.get(id);
    if (!prev) return Promise.resolve();
    flight = {
      pending: 1,
      confirmed: prev[key],
      confirmedByRpc: false,
      optimistic: next,
      tail: Promise.resolve(),
    };
    flights.set(id, flight);
  }
  const live = () => gen === generation && flights.get(id) === flight;
  patchTaskOverride(id, key, next);
  const run = flight.tail.then(async () => {
    try {
      if (!live() || !useAgents.getState().tasks.has(id)) return;
      const updated = await rpc();
      if (!live()) return;
      flight.confirmed = updated[key];
      flight.confirmedByRpc = true;
      if (flight.pending === 1) patchTaskOverride(id, key, updated[key]);
    } catch (err) {
      if (flight.pending === 1 && live()) patchTaskOverride(id, key, flight.confirmed);
      throw err;
    } finally {
      flight.pending -= 1;
      if (flight.pending === 0 && flights.get(id) === flight) flights.delete(id);
    }
  });
  flight.tail = run.catch(() => {});
  return run;
}

export const setTaskMcpOverrides = (task: string, overrides: Record<string, boolean>) =>
  setTaskOverride(task, "mcpOverrides", overrides, () => call(commands.agentSetMcpOverrides(task, overrides)));
export const setTaskSkillOverrides = (task: string, overrides: Record<string, AgentSkillMode>) =>
  setTaskOverride(task, "skillOverrides", overrides, () => call(commands.agentSetSkillOverrides(task, overrides)));
export const setTaskMemoryOverrides = (task: string, overrides: AgentMemoryOverrides) =>
  setTaskOverride(task, "memoryOverrides", overrides.autoMemory == null ? null : overrides, () =>
    call(commands.agentSetMemoryOverrides(task, overrides)),
  );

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
  const external = useAgents.getState().draft.chosenRoot;
  if (external) return external;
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

/** The task (null: New Task) "Send to Agent" adds to; null when no agent task or message is in use. */
export function agentMessageTarget(): { task: AgentTask | null } | null {
  const { task } = composerReferenceContext();
  const { tasks, homeOpen } = useAgents.getState();
  const home = composerDraft(HOME);
  const used =
    homeOpen ||
    !!home.text.trim() ||
    home.files.length > 0 ||
    [...tasks.values()].some((t) => t.status !== "archived") ||
    !!editorService()
      .openTabs?.()
      .some((tab) => tab.input.kind === HOME_KIND);
  return task || used ? { task } : null;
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

/** Whether `path` can be an `@` reference: inside the task's folder or one of this window's projects. */
export function canReference(path: string): boolean {
  const { roots } = composerReferenceContext();
  return !!roots.root && !!referenceOf(roots, path);
}

/**
 * Adds code from a file no `@` reference reaches (a library's source, the standard library) to
 * the agent message typed last, as a fenced block under its `path:from-to`.
 */
export function addSnippet(path: string, lines: { from: number; to: number }, code: string): void {
  const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  const where = lines.from === lines.to ? `${lines.from}` : `${lines.from}-${lines.to}`;
  appendToComposer(() => `${path}:${where}\n${fence}\n${code.replace(/\n$/, "")}\n${fence}`);
}

/**
 * Attaches a whole file no `@` reference reaches to the agent message typed last, as dropping
 * it on the message does. A remote window can't attach a desktop file: it shows a notice.
 */
export function attachOutsideFile(path: string): boolean {
  if (isRemoteWindow()) {
    notifications().notify({ level: "info", title: tx("Only files of this window's projects can be referenced") });
    return false;
  }
  const { key, task } = composerReferenceContext();
  const current = composerDraft(key);
  if (!current.files.some((f) => f.path === path))
    updateComposer(key, { files: [...current.files, { path, rel: basename(path), attached: true }] });
  if (task) openTask(task.id);
  else showHome();
  focusComposer(key);
  return true;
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
    else showHome();
    focusComposer(key);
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
  else showHome();
  // The caret goes to the end of the message, ready to type, as after Add to Chat in other agents.
  focusComposer(key);
  return files.length;
}

/**
 * Formats all queued diff review comments for `taskId` using Send to Agent `@file:lines`
 * references, appends them to that task's composer draft (never another task's), clears the
 * sent comments, and opens/focuses the task's composer (#8979). Returns how many comments were sent.
 */
export function sendAgentDiffComments(taskId: string): number {
  const s = useAgents.getState();
  const task = s.tasks.get(taskId);
  if (!task || task.status === "archived") return 0;
  commitEditingAgentDiffComments(taskId);
  const comments = taskDiffComments(taskId);
  if (!comments.length) return 0;
  const project = useProject.getState().project;
  const root = task.cwd || project?.root || "";
  const roots = {
    root,
    projectRoot: task.projectRoot ?? project?.root ?? root,
    members: project?.workspace?.projects,
  };
  const grouped = s.groupedChanges.get(taskId);
  const flat = s.changes.get(taskId);
  const fileOrder = [
    ...(flat?.map((c) => c.path) ?? []),
    ...(grouped?.uncommitted.map((c) => c.path) ?? []),
    ...(grouped?.commits.flatMap((c) => c.files.map((f) => f.path)) ?? []),
  ];
  const formatted = formatAgentDiffComments(comments, roots, fileOrder);
  if (!formatted.text) return 0;
  const current = composerDraft(taskId);
  const prefix = current.text.trimEnd();
  const text = `${prefix ? `${prefix}\n\n` : ""}${formatted.text}\n`;
  const added = formatted.files.filter(
    (f, i) =>
      !current.files.some((c) => c.path === f.path && c.rel === f.rel) &&
      formatted.files.findIndex((o) => o.path === f.path && o.rel === f.rel) === i,
  );
  updateComposer(taskId, { text, files: [...current.files, ...added] });
  clearAgentDiffComments(taskId, { keepDrafts: true });
  openTask(taskId);
  focusComposer(taskId);
  return formatted.count;
}

/** Stops the task's turn, or with `subagent` only that subagent's work. */
export const cancelTask = (task: string, subagent: string | null = null) => call(commands.agentCancel(task, subagent));
export const stopBackgroundTask = (task: string, background: string) =>
  call(commands.agentStopBackground(task, background));
/** What a background task printed after byte `from`; `null`: its last part. */
export const backgroundOutput = (task: string, background: string, from: number | null) =>
  call(commands.agentBackgroundOutput(task, background, from));
export const respond = (task: string, permission: number, option: string | null) =>
  call(commands.agentRespond(task, permission, option));

/**
 * Denies the pending permission requests of `task` that aren't in `denied` yet: the first reject
 * option of each, else a cancel. Resolves to whether something else waits for a person (a question,
 * a form), which is left unanswered.
 */
export async function denyPendingPermissions(task: string, denied: Set<number>): Promise<boolean> {
  const entries = useAgents.getState().entries.get(task) ?? (await readEntries(task, null).catch(() => []));
  const pending = entries.filter(
    (entry): entry is Extract<AgentEntry, { type: "permission" }> =>
      entry.type === "permission" && entry.chosen === null && !denied.has(entry.id),
  );
  for (const entry of pending) {
    if (asksInCard(entry)) continue;
    denied.add(entry.id);
    const reject = entry.options.find((o) => o.kind.startsWith("reject"))?.id ?? null;
    respond(task, entry.id, reject).catch(() => denied.delete(entry.id));
  }
  return pending.some(asksInCard);
}
export const answerQuestion = (task: string, question: string, answer: string | null) =>
  call(commands.agentAnswerQuestion(task, question, answer));
export const unarchiveTask = (task: string) => call(commands.agentUnarchive(task));
export const renameTask = (task: string, title: string) => call(commands.agentRename(task, title));
export const renameComparison = (batchId: string, title: string) => call(commands.agentRenameBatch(batchId, title));
export const archiveTask = (task: string) => call(commands.agentArchive(task));
export const deleteTask = (task: string, removeWorktree: boolean, deleteSession = false) =>
  call(commands.agentDelete(task, removeWorktree, deleteSession));
