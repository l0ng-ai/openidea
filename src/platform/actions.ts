/**
 * The action system ("everything is an action"), modelled on IDEA's ActionManager.
 *
 * Menus, keybindings, toolbar buttons, context menus and the Actions tab of
 * Search Everywhere all resolve to the same registry, so a feature registers
 * its behaviour once:
 *
 *   registerAction({ id: "editor.formatDocument", title: "Reformat Code",
 *                    category: "Code", when: "editorFocus", run: () => … });
 *
 * Default keybindings live in keymaps (`keymap.ts`), not on the action.
 *
 * Titles are written in English; `action.<id>`, `action.<id>.description` and
 * `action.category.<category>` catalog keys, else the source-text catalog
 * (`tx`), translate them, and the registry re-localises on locale change. The
 * English title stays searchable.
 */
import { create } from "zustand";
import { evaluateWhen, getContext, type ContextKeys } from "./context";
import { formatMessage, lookup, tx, useI18n } from "./i18n";

export interface ActionContext {
  ctx: ContextKeys;
  /** Optional argument from the invoker (e.g. a menu passing a file path). */
  arg?: unknown;
}

export interface Action {
  /** Dotted, stable id, e.g. `navigate.searchEverywhere`. */
  id: string;
  title: string;
  /** Group shown in Search Everywhere and the keymap editor, e.g. `Navigate`. */
  category?: string;
  description?: string;
  /** Icon name from `ui/icons`. */
  icon?: string;
  /** Enablement; evaluated against context keys. */
  when?: string;
  /**
   * Menus and popups leave the action out while this is false (a Git-only action in a
   * Subversion working copy); a false `when` only disables it.
   */
  visibleWhen?: string;
  /** Additional enablement for a parameterised action or the current selection. */
  enabled?: (c: ActionContext) => boolean;
  /**
   * Stays enabled while a project opens (`projectOpening`), when every other action is off:
   * answers to a prompt the open itself waits for (Trust and Open Project?), or grouped
   * project-tab navigation and management while a tab opens in the background.
   */
  whileProjectOpens?: boolean;
  /**
   * Extra condition for keyboard shortcuts only (menus and Find Action ignore
   * it), e.g. to yield a shared shortcut to an editor action while typing.
   */
  keyWhen?: string;
  /** Focus condition for preset and inherited keys when independent shortcuts can run project-wide. */
  sharedKeyWhen?: string;
  /**
   * The same edit on the selection of a focused text field (a search field, say), where the
   * keyboard runs it when the editor action itself is off. With no selection it takes the word
   * at the caret, made of `word` characters. The result stays selected.
   */
  fieldEdit?: { edit: (text: string) => string | null; word: RegExp };
  /** Extra search terms for the Actions tab. */
  keywords?: string[];
  /** The title comes from outside the IDE (a plugin) and is shown as written; the category still names an IDE group. */
  verbatim?: boolean;
  /** Hidden from Search Everywhere (internal / parameterised actions). */
  hidden?: boolean;
  /** Listed in Settings › Keymap although `hidden`, so it can get a shortcut (Cut / Copy / Paste). */
  keymap?: boolean;
  /**
   * Marks a toggle action (IDEA's ToggleAction): returns the current state.
   * Search Everywhere shows an ON/OFF switch and keeps the popup open.
   */
  toggled?: () => boolean;
  /**
   * The run takes long enough to need feedback where it was clicked: toolbar buttons of this
   * action show a spinner and ignore clicks until `run` settles. Only for actions that finish
   * by themselves, not ones that wait on the user (a dialog).
   */
  indicatesRunning?: boolean;
  run: (c: ActionContext) => void | Promise<void>;
}

interface ActionStore {
  actions: Map<string, Action>;
}

export const useActions = create<ActionStore>(() => ({ actions: new Map() }));

/** Ids of `indicatesRunning` actions with a run in flight, with how many. */
export const useRunningActions = create<{ running: ReadonlyMap<string, number> }>(() => ({ running: new Map() }));

function trackRun(id: string, delta: 1 | -1) {
  useRunningActions.setState(({ running }) => {
    const next = new Map(running);
    const count = (next.get(id) ?? 0) + delta;
    if (count > 0) next.set(id, count);
    else next.delete(id);
    return { running: next };
  });
}

/** Registered actions as written (English), by id; the store holds their localised copies. */
const sources = new Map<string, Action>();

function translated(key: string): string | undefined {
  const message = lookup(key);
  return message === undefined ? undefined : formatMessage(message, {}, useI18n.getState().locale);
}

/** Catalog key, else the source-text catalog; `undefined` when untranslated. */
function localized(key: string | null, text: string | undefined): string | undefined {
  if (!text) return undefined;
  const v = (key === null ? undefined : translated(key)) ?? tx(text);
  return v === text ? undefined : v;
}

/** Titles that follow state ({@link retitleAction}), as written (English). */
const titleOverrides = new Map<string, string>();

function localize(source: Action): Action {
  const override = titleOverrides.get(source.id);
  const action = override ? { ...source, title: override } : source;
  // An override is text, not the id's catalog entry (which names the registered title).
  const title = action.verbatim ? undefined : localized(override ? null : `action.${action.id}`, action.title);
  const description = localized(`action.${action.id}.description`, action.description);
  const category = localized(`action.category.${action.category}`, action.category);
  if (!title && !description && !category) return action;
  return {
    ...action,
    title: title ?? action.title,
    description: description ?? action.description,
    category: category ?? action.category,
    keywords: title ? [...(action.keywords ?? []), action.title] : action.keywords,
  };
}

useI18n.subscribe((s, prev) => {
  if ((s.messages === prev.messages && s.texts === prev.texts) || !sources.size) return;
  useActions.setState({ actions: new Map([...sources].map(([id, a]) => [id, localize(a)])) });
});

/**
 * Shows action `id` as `title` (English, translated through the text catalog) while its
 * state calls for it, e.g. Hide All Tool Windows as "Restore Tool Windows"; `undefined`
 * returns to the registered title.
 */
export function retitleAction(id: string, title: string | undefined) {
  if (titleOverrides.get(id) === title) return;
  if (title) titleOverrides.set(id, title);
  else titleOverrides.delete(id);
  const source = sources.get(id);
  if (source) publishActions((next) => next.set(id, localize(source)));
}

/** Adds `action` to the written sources; returns a disposer that removes it. */
function addSource(action: Action): () => void {
  sources.set(action.id, action);
  return () => {
    if (sources.get(action.id) !== action) return;
    sources.delete(action.id);
    publishActions((next) => next.delete(action.id));
  };
}

/** Depth of nested `batchActionRegistrations` calls; >0 defers `useActions.setState` until the outermost batch ends. */
let batchDepth = 0;
let batchDirty = false;
let batchPending: Map<string, Action> | null = null;

function flushActionsBatch() {
  if (!batchDirty) return;
  batchDirty = false;
  const pending = batchPending;
  batchPending = null;
  if (pending) useActions.setState({ actions: pending });
}

/**
 * Coalesces multiple `registerAction` / `registerActions` calls (e.g. feature activation at
 * start-up) into a single `useActions` Map allocation and store notification.
 */
export function batchActionRegistrations<T>(fn: () => T): T {
  batchDepth++;
  try {
    return fn();
  } finally {
    batchDepth--;
    if (batchDepth === 0) flushActionsBatch();
  }
}

function publishActions(mutate: (next: Map<string, Action>) => void) {
  if (batchDepth > 0) {
    const next = (batchPending ??= new Map(useActions.getState().actions));
    mutate(next);
    batchDirty = true;
    return;
  }
  useActions.setState((s) => {
    const next = new Map(s.actions);
    mutate(next);
    return { actions: next };
  });
}

/** Registers an action; returns a disposer. Re-registering an id replaces it. */
export function registerAction(action: Action): () => void {
  const dispose = addSource(action);
  publishActions((next) => next.set(action.id, localize(action)));
  return dispose;
}

export function registerActions(actions: Action[]): () => void {
  const owned = new Map<string, Action>();
  for (const action of actions) {
    sources.set(action.id, action);
    owned.set(action.id, action);
  }
  // One state update for the batch: features register dozens of actions at start-up,
  // and cloning the whole map per action made that O(n²).
  if (owned.size) {
    publishActions((next) => {
      for (const [id, action] of owned) next.set(id, localize(action));
    });
  }
  return () => {
    const removed: string[] = [];
    for (const [id, action] of owned) {
      if (sources.get(id) !== action) continue;
      sources.delete(id);
      removed.push(id);
    }
    if (!removed.length) return;
    publishActions((next) => {
      for (const id of removed) next.delete(id);
    });
  };
}

/**
 * Registers `actions` over the ones currently registered under the same ids; the disposer
 * removes them and puts the earlier registrations back, so their owners' own disposers
 * still remove them later.
 */
export function overrideActions(actions: Action[]): () => void {
  const shadowed = actions.map((a) => sources.get(a.id)).filter((a): a is Action => !!a);
  const dispose = registerActions(actions);
  return () => {
    const mine = new Set(actions);
    const restore = shadowed.filter((a) => mine.has(sources.get(a.id)!));
    dispose();
    if (!restore.length) return;
    for (const action of restore) sources.set(action.id, action);
    useActions.setState((s) => {
      const next = new Map(s.actions);
      for (const action of restore) next.set(action.id, localize(action));
      return { actions: next };
    });
  };
}

export function getAction(id: string): Action | undefined {
  return (batchPending ?? useActions.getState().actions).get(id);
}

export function allActions(): Action[] {
  return [...(batchPending ?? useActions.getState().actions).values()];
}

/** Context keys an action's argument implies (the paths or commits it acts on). */
export type ArgContext = (arg: unknown) => Partial<ContextKeys> | null;
const argContexts: ArgContext[] = [];

/**
 * Lets the context keys follow what an action acts on: a menu row's paths or commits may
 * belong to another repository than the selected one (a Git file while a Subversion root is
 * selected). The keys it returns override the window's for that action call.
 */
export function registerArgContext(fn: ArgContext): () => void {
  argContexts.push(fn);
  return () => {
    const i = argContexts.indexOf(fn);
    if (i >= 0) argContexts.splice(i, 1);
  };
}

/** The keys `arg` implies, to lay over the window's. */
export function argKeys(arg: unknown): Partial<ContextKeys> {
  if (arg === undefined) return {};
  return Object.assign({}, ...argContexts.map((fn) => fn(arg)));
}

/** `ctx` with the keys `arg` implies. */
export function contextFor(arg: unknown, ctx: ContextKeys = getContext()): ContextKeys {
  return arg === undefined || !argContexts.length ? ctx : { ...ctx, ...argKeys(arg) };
}

export function isActionEnabled(action: Action, ctx: ContextKeys = getContext(), arg?: unknown): boolean {
  ctx = contextFor(arg, ctx);
  if (
    ctx.projectOpening &&
    !action.whileProjectOpens &&
    !["app.quit", "window.next", "window.previous", "window.toggleFullScreen"].includes(action.id)
  )
    return false;
  return evaluateWhen(action.when, ctx) && (action.enabled?.({ ctx, arg }) ?? true);
}

/** Whether menus and popups list `action` (`visibleWhen`). */
export function isActionVisible(action: Action, ctx: ContextKeys = getContext(), arg?: unknown): boolean {
  return evaluateWhen(action.visibleWhen, contextFor(arg, ctx));
}

/** Whether a keyboard shortcut may run `action` (`when` and `keyWhen`). */
export function isActionKeyEnabled(action: Action, ctx: ContextKeys = getContext()): boolean {
  return isActionEnabled(action, ctx) && evaluateWhen(action.keyWhen, ctx);
}

/** Current state of a toggle action, or `undefined` for plain actions. */
export function actionToggled(action: Action | undefined): boolean | undefined {
  if (!action?.toggled) return undefined;
  try {
    return action.toggled();
  } catch {
    return false;
  }
}

/** How the user started an action (for listeners such as plugins' `action-performed`). */
export type ActionSource = "keyboard" | "menu" | "toolbar" | "contextMenu" | "search" | "other";

type ActionListener = (id: string, arg: unknown, source: ActionSource) => void;
const listeners = new Set<ActionListener>();
const lazyActionLoaders = new Set<{ prefix: string; load: () => Promise<void> }>();

/**
 * Registers an on-demand loader for actions whose id equals or starts with `prefix`.
 * When `executeAction` is invoked for an unregistered matching id, the loader runs first.
 */
export function registerLazyActionPrefix(prefix: string, load: () => Promise<void>): () => void {
  const entry = { prefix, load };
  lazyActionLoaders.add(entry);
  return () => void lazyActionLoaders.delete(entry);
}
/** Set by `executeActionFrom` for the duration of the synchronous dispatch. */
let currentSource: ActionSource = "other";
/** Actions running synchronously inside another action's `run`. */
let nesting = 0;

/**
 * Called before each action the user runs (keyboard, menus, Find Action), not
 * for the actions an action runs itself. Macro recording listens here.
 */
export function onActionExecuted(listener: ActionListener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Runs an action if registered and enabled. Returns whether it ran. */
export function executeAction(id: string, arg?: unknown): Promise<boolean> {
  return runAction(id, arg, false);
}

/** Host requests need the launch error before acknowledging an operation. */
export async function executeActionOrThrow(id: string, arg?: unknown): Promise<void> {
  if (!(await runAction(id, arg, true))) throw new Error(`Action unavailable: ${id}`);
}

async function runAction(id: string, arg: unknown, propagateError: boolean): Promise<boolean> {
  let action = getAction(id);
  if (!action && lazyActionLoaders.size) {
    const loaders = [...lazyActionLoaders].filter((e) => id === e.prefix || id.startsWith(e.prefix));
    if (loaders.length) {
      await Promise.all(loaders.map((e) => e.load()));
      action = getAction(id);
    }
  }
  if (!action) {
    console.warn(`unknown action: ${id}`);
    return false;
  }
  const ctx = contextFor(arg);
  if (!isActionEnabled(action, ctx, arg)) return false;
  if (nesting === 0)
    for (const l of listeners)
      try {
        l(id, arg, currentSource);
      } catch (e) {
        console.error("action listener failed", e);
      }
  if (action.indicatesRunning) trackRun(id, 1);
  try {
    let pending: void | Promise<void>;
    nesting++;
    try {
      pending = action.run({ ctx, arg });
    } finally {
      nesting--;
    }
    await pending;
  } catch (e) {
    if (propagateError) throw e;
    console.error(`action ${id} failed`, e);
  } finally {
    if (action.indicatesRunning) trackRun(id, -1);
  }
  return true;
}

/** `executeAction`, telling listeners how the user started it. */
export function executeActionFrom(source: ActionSource, id: string, arg?: unknown): Promise<boolean> {
  const previous = currentSource;
  currentSource = source;
  try {
    return executeAction(id, arg);
  } finally {
    currentSource = previous;
  }
}
