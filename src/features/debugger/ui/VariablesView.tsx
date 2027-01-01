/** Lazy variables tree (scopes, locals, watches, evaluation results). */
import { readClipboardPlainText, writeClipboardText } from "@/platform/clipboard";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { call, commands, type DebugSessionId, type Variable } from "@/platform/ipc";
import {
  Dialog,
  Icon,
  Tree,
  acquirePopup,
  selectableText,
  showContextMenu,
  useSelectionBoundary,
  type MenuItem,
  type TreeHandle,
} from "@/ui";
import { promptInput } from "@/workbench/inputDialogs";
import { formatMessage, tx } from "@/platform/i18n";
import { fontWeightOf } from "@/platform/editorSettings";
import { resolveMonoFont } from "@/platform/fonts";
import { basename, useProject } from "@/platform/project";
import { activeEditor } from "@/editor/api";
import { notifications } from "@/workbench/contributions";
import { executeAction } from "@/platform/actions";
import { addFieldWatchpoint } from "../breakpoints/special";
import { startsMethod } from "../breakpoints/symbols";
import {
  activeSession,
  addWatch,
  evaluate,
  moveWatch,
  removeAllWatches,
  removeWatch,
  revealFrame,
  rootOf,
  sessionSupports,
  setVariableValue,
  useDebug,
} from "../state";
import { shortcutLabel } from "@/platform/keymap";
import { blurDebugView, focusDebugView } from "./focusedView";
import { openEvaluateDialog, openMarkObjectDialog, openTableView } from "./popoverStore";
import { isJvmDebugAdapter, markableObject, markForValue, unmarkObject, useObjectMarks } from "../objectMarks";
import { canPinField, isPinnedField, pinnedFirst, togglePinnedField, usePinnedFields } from "../pinnedFields";
import {
  addInlineWatch,
  editInlineWatch,
  placeOfFrame,
  removeInlineWatch,
  type InlineWatch,
  type WatchPlace,
} from "../inlineWatches";
import { isTableType } from "../tableView";
import { jumpToTypeSource, typeSourceName } from "../memory/jumpToClass";
import {
  classifyValue,
  oneLine,
  pythonCollectionSize,
  shownValue,
  sortVariables,
  withoutNullElements,
} from "../values";
import { stringText, valueText } from "../valueText";
import { useWorkflowSettings, workflowSettings } from "@/platform/workflowSettings";
import styles from "./VariablesView.module.css";

/** debugpy's member groups, which PyCharm does not show among a value's own fields. */
const CONSOLE_HIDDEN_ROWS = new Set([
  "special variables",
  "protected variables",
  "function variables",
  "class variables",
]);

export type VarRoot =
  | {
      key: string;
      kind: "eval" | "watch";
      name: string;
      variable: Variable | null;
      error: string | null;
      inlineWatch?: InlineWatch;
    }
  | { key: string; kind: "scope"; name: string; reference: number; expensive: boolean }
  /** `container`: variablesReference of the scope / object holding the variable (for Set Value). */
  | { key: string; kind: "var"; variable: Variable; container?: number };

interface VarNode {
  key: string;
  kind: "eval" | "watch" | "scope" | "var" | "message";
  name: string;
  value: string;
  typeName: string | null;
  reference: number;
  evaluateName: string | null;
  error: string | null;
  depth0: boolean;
  /** variablesReference of the parent (0 when unknown). */
  container: number;
  /** `value` is not computed yet; `reference` holds it as a single nameless variable. */
  lazy: boolean;
  /** A display-only row (debugpy's synthetic `len()` shown as Python's `__len__`). */
  readOnly?: boolean;
  /** Type of the object that holds this field; `null` for roots and rows of an untyped parent. */
  ownerType: string | null;
  /** Where the value points to or is stored, for View Memory. */
  memoryReference?: string | null;
  /** The watch is shown on an editor line. */
  inlineWatch?: InlineWatch;
}

function fromRoot(r: VarRoot): VarNode {
  switch (r.kind) {
    case "scope":
      return {
        key: r.key,
        kind: "scope",
        name: r.name,
        value: "",
        typeName: null,
        reference: r.reference,
        evaluateName: null,
        error: null,
        depth0: true,
        container: 0,
        lazy: false,
        ownerType: null,
      };
    case "var":
      return fromVariable(r.key, r.variable, r.container ?? 0, true);
    default:
      return {
        key: r.key,
        kind: r.kind,
        name: r.name,
        value: r.variable?.value ?? "",
        typeName: r.variable?.typeName ?? null,
        reference: r.variable?.variablesReference ?? 0,
        evaluateName: r.variable?.evaluateName ?? r.name,
        error: r.error,
        depth0: true,
        container: 0,
        lazy: !!r.variable?.lazy,
        ownerType: null,
        memoryReference: r.variable?.memoryReference,
        inlineWatch: r.inlineWatch,
      };
  }
}

function fromVariable(
  key: string,
  v: Variable,
  container: number,
  depth0 = false,
  ownerType: string | null = null,
): VarNode {
  return {
    key,
    kind: "var",
    name: v.name,
    value: v.value,
    typeName: v.typeName,
    reference: v.variablesReference,
    evaluateName: v.evaluateName,
    error: null,
    depth0,
    container,
    lazy: !!v.lazy,
    ownerType,
    memoryReference: v.memoryReference,
  };
}

function toVariable(n: VarNode): Variable {
  return {
    name: n.name,
    value: n.value,
    typeName: n.typeName,
    variablesReference: n.reference,
    evaluateName: n.evaluateName,
    lazy: n.lazy,
    memoryReference: n.memoryReference,
  };
}

function message(key: string, text: string): VarNode {
  return {
    key,
    kind: "message",
    name: text,
    value: "",
    typeName: null,
    reference: 0,
    evaluateName: null,
    error: null,
    depth0: false,
    container: 0,
    lazy: false,
    ownerType: null,
  };
}

/** The children of `key` without null elements; a last row says that some are left out. */
function hideNullElements(key: string, list: VarNode[]): VarNode[] {
  const kept = withoutNullElements(list);
  if (kept.length === list.length) return list;
  return [...kept, message(`${key}/\u0000nulls`, tx("Null elements are hidden"))];
}

/**
 * Values changed since the previous stop (IDEA paints them in a
 * distinct colour). Values are remembered per
 * `scope` (e.g. thread + frame depth) so switching frames doesn't compare unrelated locals.
 */
export class ValueChanges {
  private scopes = new Map<string, { epoch: number; prev: Map<string, string>; cur: Map<string, string> }>();

  /** Starts `epoch` for `scope`: the values seen in the earlier epoch become the baseline. */
  enter(scope: string, epoch: number) {
    const s = this.scopes.get(scope);
    if (!s) {
      if (this.scopes.size >= 64) this.scopes.delete(this.scopes.keys().next().value!);
      this.scopes.set(scope, { epoch, prev: new Map(), cur: new Map() });
    } else if (s.epoch !== epoch) {
      s.prev = s.cur.size ? s.cur : s.prev;
      s.cur = new Map();
      s.epoch = epoch;
    }
  }

  record(scope: string, key: string, value: string) {
    this.scopes.get(scope)?.cur.set(key, value);
  }

  changed(scope: string, key: string, value: string): boolean {
    const prev = this.scopes.get(scope)?.prev.get(key);
    return prev !== undefined && prev !== value;
  }
}

/** Per stop (`gen`): loaded children by parent key, and lazy rows whose value was computed. */
interface ViewCache {
  gen: number;
  map: Map<string, VarNode[]>;
  resolved: Map<string, VarNode>;
}

const emptyCache = (gen: number): ViewCache => ({ gen, map: new Map(), resolved: new Map() });

/** `c` for stop `gen` with `next` in place of the row of the same key. */
function withResolved(c: ViewCache, gen: number, next: VarNode): ViewCache {
  const base = c.gen === gen ? c : emptyCache(gen);
  const map = new Map(base.map);
  for (const [parent, list] of map)
    if (list.some((n) => n.key === next.key))
      map.set(
        parent,
        list.map((n) => (n.key === next.key ? next : n)),
      );
  return { gen, map, resolved: new Map(base.resolved).set(next.key, next) };
}

/** A lazy row with its value computed; a failure shows on the row. */
function computeLazy(session: DebugSessionId, node: VarNode): Promise<VarNode> {
  return call(commands.debugResolveVariable(session, toVariable(node))).then(
    // Still lazy: the adapter gave no single value, so the row opens as an ordinary one.
    (v) => ({
      ...fromVariable(node.key, v, node.container, node.depth0, node.ownerType),
      kind: node.kind,
      inlineWatch: node.inlineWatch,
      lazy: false,
    }),
    (e) => ({ ...node, lazy: false, reference: 0, error: e instanceof Error ? e.message : String(e) }),
  );
}

const tracksChanges = (n: VarNode) => (n.kind === "var" || n.kind === "watch") && !n.error;

/** Shared by every view: the variables pane remounts while the program runs between stops. */
const valueChanges = new ValueChanges();

export interface VariablesViewProps {
  roots: VarRoot[];
  session: DebugSessionId | null;
  /** Changing it drops loaded children (new stop); expansion is kept and re-loaded. */
  generation?: number;
  /** Highlight values changed since the previous `epoch` (stop) within the same `scope`. */
  changes?: { epoch: number; scope: string };
  /** Keys of nodes expanded initially (e.g. the root of a value hint). */
  defaultExpanded?: readonly string[];
  /** Keyboard focus goes to the tree on mount. */
  autoFocus?: boolean;
  /** Console value viewer: PyCharm's collection sizes and no adapter-only helper rows. */
  consoleValue?: boolean;
  /** Size of the root value when the caller already read it (debugpy's `len()` child). */
  rootCount?: number | null;
  /** Keys expanded in the tree; the console value viewer uses it to size its expanded panel. */
  onExpandedChange?: (expanded: ReadonlySet<string>) => void;
  /** Where Add as Inline Watch puts a watch; on the selected frame's execution line by default. */
  watchPlace?: WatchPlace;
  "aria-label"?: string;
  className?: string;
}

export function VariablesView({
  roots,
  session,
  generation = 0,
  changes,
  defaultExpanded,
  autoFocus,
  consoleValue = false,
  rootCount = null,
  onExpandedChange,
  watchPlace,
  className,
  ...aria
}: VariablesViewProps) {
  const [cache, setCache] = useState<ViewCache>(() => emptyCache(generation));
  const current = cache.gen === generation ? cache : null;
  const children = current?.map ?? null;
  const resolved = current?.resolved ?? null;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(defaultExpanded));
  const loading = useRef(new Set<string>());
  const tree = useRef<TreeHandle>(null);
  const sessionMarks = useObjectMarks((s) => (session != null ? s.bySession[session] : undefined));
  const sessionAdapter = useDebug((s) =>
    session != null && s.sessions[session] ? rootOf(s.sessions[session]!).adapter : null,
  );
  const pyCharmView = consoleValue && sessionAdapter === "debugpy";
  const jvmSession = isJvmDebugAdapter(sessionAdapter);
  const pins = usePinnedFields((s) => s.pins);
  const hideNulls = useWorkflowSettings((s) => s.debugger.hideNullElements);
  const shownChildren = useMemo(
    () =>
      children &&
      new Map(
        [...children].map(([key, list]) => [key, pinnedFirst(hideNulls ? hideNullElements(key, list) : list, pins)]),
      ),
    [children, pins, hideNulls],
  );

  const shown = useRef({ session, generation });
  useLayoutEffect(() => {
    shown.current = { session, generation };
  });
  /**
   * The session to ask while the rows of this render are still the ones shown; null once another
   * stop, frame, session or value replaced them. The adapter forgets a stop's references and may
   * give them to other objects: a menu opened earlier asks nothing, a late answer is dropped.
   */
  const live = useCallback(
    () => (shown.current.session === session && shown.current.generation === generation ? session : null),
    [session, generation],
  );
  /** For a menu item that asks the adapter, or goes by the selected frame. */
  const whileLive = (run: () => void) => () => {
    if (live() != null) run();
  };

  const nodes = useMemo(
    () =>
      roots.map((r) => {
        const n = fromRoot(r);
        return resolved?.get(n.key) ?? n;
      }),
    [roots, resolved],
  );
  const byKey = useMemo(() => {
    const m = new Map<string, VarNode>();
    const walk = (list: readonly VarNode[]) =>
      list.forEach((n) => {
        m.set(n.key, n);
        const c = shownChildren?.get(n.key);
        if (c) walk(c);
      });
    walk(nodes);
    return m;
  }, [nodes, shownChildren]);

  if (changes) valueChanges.enter(changes.scope, changes.epoch);
  const changeScope = changes?.scope;
  useEffect(() => {
    if (changeScope == null) return;
    // Hidden null elements too: one that gets a value shows as changed.
    for (const n of [nodes, ...(children?.values() ?? [])].flat())
      if (tracksChanges(n)) valueChanges.record(changeScope, n.key, n.value);
  }, [nodes, children, changeScope]);
  const isChanged = (n: VarNode) =>
    !!changes && tracksChanges(n) && valueChanges.changed(changes.scope, n.key, n.value);

  useEffect(() => {
    if (autoFocus) tree.current?.focus();
  }, [autoFocus]);

  const resolve = useCallback(
    async (node: VarNode): Promise<VarNode> => {
      const s = live();
      if (s == null || !node.lazy) return node;
      const next = await computeLazy(s, node);
      if (live() == null) return node;
      setCache((c) => withResolved(c, generation, next));
      return next;
    },
    [live, generation],
  );

  const load = useCallback(
    async (opened: VarNode) => {
      if (session == null || opened.reference <= 0) return;
      const { key } = opened;
      const tag = `${generation}:${key}`;
      if (loading.current.has(tag)) return;
      loading.current.add(tag);
      let list: VarNode[] = [];
      let computed: VarNode | null = null;
      try {
        // Opening a lazy row computes its value first: its own reference holds only that value.
        if (opened.lazy) computed = await computeLazy(session, opened);
        const node = computed ?? opened;
        if (node.reference > 0 && live() != null) {
          const raw = await call(commands.debugVariables(session, node.reference));
          let vars = workflowSettings().debugger.sortValues ? sortVariables(raw) : raw;
          const readOnly = new Set<Variable>();
          if (pyCharmView) {
            const rows: Variable[] = [];
            for (const v of vars) {
              // debugpy groups the members PyCharm keeps out of a value's own fields.
              if (CONSOLE_HIDDEN_ROWS.has(v.name) && v.evaluateName == null) continue;
              if (v.name === "len()" && v.evaluateName?.startsWith("len(")) {
                const row: Variable = { ...v, name: "__len__", evaluateName: null, variablesReference: 0 };
                readOnly.add(row);
                rows.push(row);
                continue;
              }
              rows.push(v);
            }
            vars = rows;
          }
          const seen = new Map<string, number>();
          list = vars.map((v) => {
            const n = (seen.get(v.name) ?? 0) + 1;
            seen.set(v.name, n);
            const row = fromVariable(
              `${key}/${v.name}${n > 1 ? `#${n}` : ""}`,
              v,
              node.reference,
              false,
              node.typeName,
            );
            if (readOnly.has(v)) row.readOnly = true;
            return row;
          });
          if (!list.length) list = [message(`${key}/\u0000empty`, "No variables")];
        }
      } catch (e) {
        list = [message(`${key}/\u0000error`, e instanceof Error ? e.message : String(e))];
      } finally {
        loading.current.delete(tag);
      }
      setCache((c) => {
        if (live() == null) return c;
        const base = computed
          ? withResolved(c, generation, computed)
          : c.gen === generation
            ? c
            : emptyCache(generation);
        return { ...base, map: new Map(base.map).set(key, list) };
      });
    },
    [session, generation, live, pyCharmView],
  );

  // Re-load children of nodes that stay expanded across steps (and non-expensive scopes on first show).
  useEffect(() => {
    for (const n of byKey.values()) {
      const wants = expanded.has(n.key);
      if (wants && n.reference > 0 && !children?.has(n.key)) void load(n);
    }
  }, [byKey, expanded, children, load]);

  const [editing, setEditing] = useState<{ key: string; value: string; error: string | null } | null>(null);
  // The edited element became null and is hidden: its input is gone, so the edit ends.
  if (editing && !byKey.has(editing.key) && [...(children?.values() ?? [])].flat().some((n) => n.key === editing.key))
    setEditing(null);
  const [valuePopup, setValuePopup] = useState<VarNode | null>(null);
  const editable = (n: VarNode | undefined): n is VarNode =>
    !!n &&
    session != null &&
    !sessionSupports("coreDump") &&
    !n.readOnly &&
    (n.kind === "var" || n.kind === "watch") &&
    (n.container > 0 || !!n.evaluateName);
  // A menu opened earlier, or F2, may ask when the values can no longer be set.
  const startEdit = (n: VarNode) =>
    latest.current.session != null && setEditing({ key: n.key, value: n.value, error: null });
  const commitEdit = async () => {
    const e = editing;
    const node = e ? byKey.get(e.key) : undefined;
    if (!e || !node || !editable(node)) return setEditing(null);
    if (e.value === node.value) {
      setEditing(null);
      tree.current?.focus();
      return;
    }
    try {
      await setVariableValue({ container: node.container, name: node.name, evaluateName: node.evaluateName }, e.value);
      setEditing(null);
      tree.current?.focus();
    } catch (err) {
      setEditing({ ...e, error: err instanceof Error ? err.message : String(err) });
    }
  };

  // The view's commands are taken when it gets focus: read the rows and the editor as they are now.
  const latest = useRef({ byKey, editing, session, sessionAdapter });
  useLayoutEffect(() => {
    latest.current = { byKey, editing, session, sessionAdapter };
  });
  const leadNode = () => {
    const lead = tree.current?.leadKey();
    return lead ? latest.current.byKey.get(lead) : undefined;
  };
  const markTarget = (node: VarNode, s: DebugSessionId | null, adapter: string | null) =>
    s != null && pausedIn(s) ? markableObject(node, adapter) : null;
  const viewCommands = () => ({
    view: "variables" as const,
    setValue: () => {
      const node = leadNode();
      if (editable(node)) startEdit(node);
    },
    jumpToSource: () => {
      const node = leadNode();
      if (node && latest.current.session != null) void jumpToDeclaration(node);
    },
    jumpToTypeSource: () => {
      const typeName = typeSourceOf(leadNode());
      if (typeName) void jumpToTypeSource(typeName);
    },
    moveWatch: (delta: -1 | 1) => {
      const node = leadNode();
      if (node?.kind === "watch" && !node.inlineWatch && !latest.current.editing) moveWatchRow(node, delta);
    },
    markObject: () => {
      if (latest.current.editing) return;
      const node = leadNode();
      const s = latest.current.session;
      if (!node || s == null) return;
      const target = markTarget(node, s, latest.current.sessionAdapter);
      if (!target) return;
      const marks = useObjectMarks.getState().bySession[s];
      if (marks && Object.hasOwn(marks, target.id)) unmarkObject(s, target.id);
      else openMarkObjectDialog({ session: s, objectId: target.id, display: target.display });
    },
    togglePin: () => {
      const node = leadNode();
      if (node && canPinField(node) && !latest.current.editing) togglePin(node);
    },
    evaluateSeed: () => leadNode()?.evaluateName ?? undefined,
  });
  /** Pins or unpins the field; its row (same key) moves and stays selected and in view. */
  const togglePin = (node: VarNode) => {
    togglePinnedField(node);
    requestAnimationFrame(() => tree.current?.scrollIntoView(node.key));
  };
  /** Keeps the moved row (same key) selected and in view. */
  const moveWatchRow = (node: VarNode, delta: -1 | 1) => {
    moveWatch(node.name, delta);
    requestAnimationFrame(() => tree.current?.scrollIntoView(node.key));
  };
  const canWatch = (n: VarNode) =>
    session != null && n.kind === "var" && n.container > 0 && sessionSupports("dataBreakpoints");

  /** The text Copy Value puts on the clipboard, or `undefined` after reporting why it cannot be read. */
  const fullValue = async (row: VarNode, failure: string) => {
    const node = await resolve(row);
    const s = live();
    let text = node.value;
    const paused = s != null ? useDebug.getState().sessions[s] : undefined;
    // A long string, or a structure's summary, arrives cut short; evaluating it for the
    // clipboard returns all of it (a structure only where the adapter has a clipboard form).
    const clipboard =
      paused?.status === "paused" &&
      !!node.evaluateName &&
      (node.reference <= 0 || sessionSupports("clipboardContext", paused))
        ? await evaluate(node.evaluateName, "clipboard", paused).then(
            (v) => v.value || null,
            () => null,
          )
        : null;
    if (clipboard != null) {
      text = clipboard;
    } else if (s != null && node.reference > 0) {
      try {
        text = await valueText(node, (ref) => call(commands.debugVariables(s, ref)));
      } catch (e) {
        notifications().notify({
          group: "run",
          level: "error",
          key: "debug.copyValue",
          title: failure,
          body: e instanceof Error ? e.message : String(e),
        });
        return undefined;
      }
    }
    return text;
  };

  const copyValue = async (row: VarNode) => {
    const text = await fullValue(row, "Cannot copy the value");
    if (text !== undefined) await writeClipboardText(text);
  };

  const compareValueWithClipboard = async (row: VarNode) => {
    // Read the clipboard on the click: the WebView allows it only right after a user gesture.
    const read = readClipboardPlainText().catch(() => null);
    const text = await fullValue(row, "Cannot compare the value");
    if (text === undefined) return;
    const clipboard = await read;
    if (clipboard === null) {
      notifications().notify({ group: "run", level: "info", title: "The clipboard could not be read" });
      return;
    }
    await executeAction("diff.compareTexts", {
      path: `debug-value:${row.key}`,
      title: tx`Clipboard ↔ ${row.name}`,
      left: { text: clipboard, label: tx("From Clipboard") },
      right: { text, label: row.name },
    });
  };

  const onContextMenu = (node: VarNode | null, _sel: Set<string>, e: React.MouseEvent) => {
    if (!node || node.kind === "message" || node.kind === "scope") return;
    e.preventDefault();
    const items: MenuItem[] = [];
    const { inlineWatch } = node;
    if (inlineWatch) {
      items.push(
        { label: "Edit Inline Watch…", icon: "edit", run: () => void promptInlineWatch(inlineWatch) },
        { label: "Remove Inline Watch", icon: "minus", run: () => removeInlineWatch(inlineWatch.id) },
        { kind: "separator" },
      );
    } else if (node.kind === "watch") {
      const watches = useDebug.getState().watches;
      const index = watches.indexOf(node.name);
      items.push(
        { label: "Remove Watch", icon: "minus", run: () => removeWatch(node.name) },
        { label: "Remove All Watches", run: removeAllWatches },
        {
          label: "Move Watch Up",
          icon: "arrow-up",
          shortcut: shortcutLabel("debug.moveWatchUp"),
          disabled: index <= 0,
          run: () => moveWatchRow(node, -1),
        },
        {
          label: "Move Watch Down",
          icon: "arrow-down",
          shortcut: shortcutLabel("debug.moveWatchDown"),
          disabled: index < 0 || index >= watches.length - 1,
          run: () => moveWatchRow(node, 1),
        },
        { kind: "separator" },
      );
    }
    if (editable(node))
      items.push({ label: "Set Value…", icon: "edit", shortcut: "F2", run: whileLive(() => startEdit(node)) });
    const tableExpression = node.evaluateName;
    if (tableExpression && session != null && isTableType(node.typeName) && pausedIn(session)?.adapter === "debugpy")
      items.push({ label: "View as Table", run: whileLive(() => openTableView(tableExpression, session)) });
    items.push(
      { label: "Copy Value", icon: "copy", run: () => void copyValue(node) },
      { label: "Compare Value with Clipboard", icon: "diff", run: () => void compareValueWithClipboard(node) },
      { label: "Copy Name", run: () => void writeClipboardText(node.name) },
    );

    const expressionActions: MenuItem[] = [];
    const expression = node.evaluateName;
    if (expression && pausedIn(session))
      expressionActions.push({
        label: "Evaluate Expression…",
        shortcut: shortcutLabel("debug.evaluate"),
        run: () => openEvaluateDialog(expression),
      });
    if (node.kind === "var" && expression)
      expressionActions.push({ label: "Add to Watches", icon: "eye", run: () => addWatch(expression) });
    const place = watchPlace ?? placeOfFrame(pausedFrame(session));
    if (node.kind === "var" && expression && pausedIn(session) && place)
      expressionActions.push({
        label: "Add as Inline Watch",
        icon: "eye",
        run: () => addInlineWatch(place.path, place.line, expression),
      });
    if (canWatch(node))
      expressionActions.push({
        label: "Add Field Watchpoint",
        icon: "breakpoint-field",
        run: whileLive(() => void addWatchpointFor(session!, node)),
      });
    const markable = markTarget(node, session, sessionAdapter);
    if (markable) {
      const marked = !!sessionMarks && Object.hasOwn(sessionMarks, markable.id);
      expressionActions.push(
        marked
          ? {
              label: "Unmark Object",
              icon: "tag",
              shortcut: shortcutLabel("debug.markObject"),
              run: () => unmarkObject(session!, markable.id),
            }
          : {
              label: "Mark Object…",
              icon: "tag",
              shortcut: shortcutLabel("debug.markObject"),
              run: () => openMarkObjectDialog({ session: session!, objectId: markable.id, display: markable.display }),
            },
      );
    }
    if (canPinField(node))
      expressionActions.push({
        label: isPinnedField(pins, node) ? "Unpin" : "Pin to Top",
        icon: "pin",
        shortcut: shortcutLabel("debug.pinToTop"),
        run: () => togglePin(node),
      });
    if (expressionActions.length) items.push({ kind: "separator" }, ...expressionActions);
    const memoryReference = node.memoryReference;
    if (memoryReference && session != null && sessionSupports("readMemory"))
      items.push({
        label: "View Memory",
        icon: "file-binary",
        run: whileLive(() => void executeAction("debug.viewMemory", memoryReference)),
      });

    const typeName = typeSourceOf(node);
    if (session != null || typeName) items.push({ kind: "separator" });
    // Goes to the selected frame, which another stop's values are not from.
    if (session != null)
      items.push({
        label: "Jump to Source",
        shortcut: shortcutLabel("debug.jumpToSource", "F4"),
        run: whileLive(() => void jumpToDeclaration(node)),
      });
    if (typeName)
      items.push({
        label: "Jump to Type Source",
        shortcut: shortcutLabel("debug.jumpToTypeSource"),
        run: () => void jumpToTypeSource(typeName),
      });
    showContextMenu(e, items);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (editing) return;
    const lead = tree.current?.leadKey();
    const node = lead ? byKey.get(lead) : undefined;
    if (e.key !== "Delete" && e.key !== "Backspace") return;
    if (node?.kind === "watch") {
      e.preventDefault();
      if (node.inlineWatch) removeInlineWatch(node.inlineWatch.id);
      else removeWatch(node.name);
    }
  };

  return (
    <div
      className={clsx(styles.root, className)}
      onKeyDown={onKeyDown}
      onCopy={(e) => {
        // Text selected inside a row, or an edit field, copies as itself.
        if (editing || e.currentTarget.ownerDocument.getSelection()?.toString()) return;
        const node = leadNode();
        if (!node) return;
        e.preventDefault();
        void copyValue(node);
      }}
      onFocus={() => focusDebugView(viewCommands())}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) blurDebugView("variables");
      }}
    >
      <Tree<VarNode>
        className={consoleValue ? styles.consoleTree : undefined}
        activateOnClick={consoleValue}
        horizontalScroll={consoleValue}
        rowClassName={consoleValue ? (n) => (n.kind === "eval" ? styles.consoleTreeRoot : undefined) : undefined}
        jumpToSourceAction="debug.jumpToSource"
        roots={nodes}
        getKey={(n) => n.key}
        getLabel={(n) => n.name}
        getChildren={(n) => shownChildren?.get(n.key)}
        isExpandable={(n) => n.reference > 0 && (session != null || !!children?.has(n.key))}
        loadChildren={(n) => load(n)}
        expanded={expanded}
        onExpandedChange={(next) => {
          setExpanded(next);
          onExpandedChange?.(next);
        }}
        multiSelect={false}
        onContextMenu={onContextMenu}
        handleRef={tree}
        aria-label={aria["aria-label"] ?? "Variables"}
        renderNode={(n) =>
          editing?.key === n.key ? (
            <VarEditRow
              node={n}
              pinned={isPinnedField(pins, n)}
              changed={isChanged(n)}
              value={editing.value}
              error={editing.error}
              onChange={(value) => setEditing({ ...editing, value, error: null })}
              onCommit={() => void commitEdit()}
              onCancel={() => {
                setEditing(null);
                tree.current?.focus();
              }}
            />
          ) : (
            <VarRow
              node={n}
              pinned={isPinnedField(pins, n)}
              changed={isChanged(n)}
              mark={!n.error ? markForValue(sessionMarks, n.value, n.typeName, jvmSession) : null}
              onShowValue={setValuePopup}
              onResolve={session != null ? (n) => void resolve(n) : undefined}
              consoleValue={consoleValue}
              rootCount={rootCount}
            />
          )
        }
      />
      {valuePopup && <ValueDialog node={valuePopup} session={session} onClose={() => setValuePopup(null)} />}
    </div>
  );
}

/** The session with this id while it is paused, with the adapter its root session started. */
function pausedIn(session: DebugSessionId | null) {
  const s = session != null ? useDebug.getState().sessions[session] : undefined;
  return s?.status === "paused" ? rootOf(s) : null;
}

function pausedFrame(session: DebugSessionId | null) {
  const s = session != null ? useDebug.getState().sessions[session] : undefined;
  return s?.status === "paused" ? s.frames.find((f) => f.id === s.selectedFrame) : undefined;
}

async function promptInlineWatch({ id, expression }: InlineWatch) {
  const next = await promptInput({ title: tx("Edit Inline Watch"), label: tx("Expression:"), initial: expression });
  if (next) editInlineWatch(id, next);
}

function valueContents(text: string) {
  const runLength = 2_048;
  if (text.length <= runLength) return text;
  // WebKit can underestimate a long unwrapped run's scrollable width. Inline spans
  // keep the runs short while preserving the original lines and selectable text.
  const graphemes = new Intl.Segmenter().segment(text);
  const runs = [];
  let start = 0;
  while (start + runLength < text.length) {
    const boundary = graphemes.containing(start + runLength)!;
    const end = boundary.index > start ? boundary.index : boundary.index + boundary.segment.length;
    runs.push(<span key={start}>{text.slice(start, end)}</span>);
    start = end;
  }
  runs.push(<span key={start}>{text.slice(start)}</span>);
  return runs;
}

/**
 * View: the whole value in a popup that a click outside closes. Adapters cut long strings
 * short in variables; the value is evaluated again as for copying (`clipboard`), which
 * returns it in full, and a string shows as its text, line breaks included.
 */
function ValueDialog({
  node,
  session,
  onClose,
}: {
  node: VarNode;
  session: DebugSessionId | null;
  onClose: () => void;
}) {
  const [value, setValue] = useState(node.value);
  const valueRef = useRef<HTMLPreElement>(null);
  useSelectionBoundary(valueRef);
  const editor = useProject((s) => s.settings?.editor);
  const { family, size } = resolveMonoFont(undefined, editor);
  useEffect(() => {
    const s = session != null ? useDebug.getState().sessions[session] : undefined;
    if (!s || s.status !== "paused" || !node.evaluateName || node.reference > 0) return;
    let live = true;
    evaluate(node.evaluateName, "clipboard", s).then(
      (v) => live && v.value && setValue(v.value),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [node, session]);
  const text = classifyValue(value, node.typeName) === "string" ? stringText(value) : value;
  const contents = useMemo(() => valueContents(text), [text]);
  return (
    <Dialog
      open
      popup
      dismissOnBackdrop
      onClose={onClose}
      title={`${node.name}${node.typeName ? ` {${node.typeName}}` : ""}`}
      width="clamp(420px, 50vw, 820px)"
      minWidth={320}
      minHeight={200}
      resizable="both"
      aria-label={formatMessage(tx("Value of {label}"), { label: node.name })}
      className={styles.valuePopup}
    >
      <pre
        ref={valueRef}
        className={clsx(styles.valuePopupValue, selectableText)}
        role="region"
        aria-label={tx("Value")}
        tabIndex={0}
        data-autofocus=""
        style={{
          fontFamily: family,
          fontSize: size,
          fontWeight: fontWeightOf(editor?.fontWeight, 400),
          lineHeight: editor?.lineHeight ? `${editor.lineHeight}px` : undefined,
          tabSize: editor?.tabSize || 4,
        }}
      >
        {contents}
      </pre>
    </Dialog>
  );
}

function VarEditRow({
  node,
  pinned,
  changed,
  value,
  error,
  onChange,
  onCommit,
  onCancel,
}: {
  node: VarNode;
  pinned: boolean;
  changed: boolean;
  value: string;
  error: string | null;
  onChange: (v: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  // While editing, Escape belongs to the editor row: holding a popup layer keeps
  // the global "Escape → focus editor" binding (`!popupOpen`) from firing.
  useEffect(() => acquirePopup(), []);
  return (
    <span className={clsx(styles.row, styles.editRow)} title={node.name}>
      <VarPrefix node={node} pinned={pinned} changed={changed} />
      <span className={styles.valueGroup}>
        <input
          className={clsx(styles.editInput, error && styles.editInvalid)}
          value={value}
          autoFocus
          spellCheck={false}
          autoComplete="off"
          aria-label={`New value of ${node.name}`}
          aria-invalid={!!error || undefined}
          title={error ?? undefined}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => onChange(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onBlur={onCancel}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
              e.preventDefault();
              onCommit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              onCancel();
            }
          }}
        />
        {error && <span className={clsx(styles.error, styles.editError)}>{oneLine(error)}</span>}
      </span>
    </span>
  );
}

function nodeIcon(node: VarNode, consoleValue: boolean): string {
  if (node.kind === "watch") return "eye";
  if (node.kind === "eval") return consoleValue ? "variable" : "evaluate-expression";
  return node.depth0 ? "variable" : "field";
}

function VarPrefix({
  node,
  pinned,
  changed,
  showName = true,
  consoleValue = false,
}: {
  node: VarNode;
  pinned: boolean;
  changed: boolean;
  showName?: boolean;
  consoleValue?: boolean;
}) {
  const evaluation = node.kind === "eval";
  return (
    <>
      <Icon name={pinned ? "pin" : nodeIcon(node, consoleValue)} size={16} className={styles.nodeIcon} />
      {showName && (
        <>
          <span
            className={clsx(
              styles.name,
              evaluation && styles.evalName,
              node.kind === "var" && styles.varName,
              changed && styles.changed,
            )}
            title={evaluation ? node.name : undefined}
          >
            {evaluation ? oneLine(node.name) : node.name}
          </span>
          {node.inlineWatch && (
            <span className={styles.message}>
              {basename(node.inlineWatch.path)}:{node.inlineWatch.line + 1}
            </span>
          )}
          <span className={styles.eq}>=</span>
        </>
      )}
    </>
  );
}

function VarRow({
  node,
  pinned,
  changed,
  mark,
  onShowValue,
  onResolve,
  consoleValue = false,
  rootCount = null,
}: {
  node: VarNode;
  pinned: boolean;
  changed: boolean;
  mark: string | null;
  onShowValue: (node: VarNode) => void;
  /** Computes a lazy value; not offered when nothing more can be read. */
  onResolve?: (node: VarNode) => void;
  consoleValue?: boolean;
  rootCount?: number | null;
}) {
  const valueRef = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const text = valueRef.current;
    const group = text?.parentElement;
    if (!text || !group) {
      setOverflow(false);
      return;
    }
    // The group measures the space available before the Show button takes any of it.
    const update = () => setOverflow(text.scrollWidth > group.clientWidth + 1);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(group);
    observer.observe(text);
    return () => observer.disconnect();
  }, [node.value, node.typeName, node.error, mark]);
  if (node.kind === "message") return <span className={styles.message}>{node.name}</span>;
  if (node.kind === "scope")
    return (
      <span className={styles.row}>
        <Icon name="folder" size={16} className={styles.nodeIcon} />
        <span className={styles.scope}>{node.name}</span>
      </span>
    );
  const kind = node.error ? null : classifyValue(node.value, node.typeName);
  const shown = shownValue(node.value, node.typeName);
  const count =
    node.kind === "eval" && node.key === "console-value" && rootCount != null
      ? rootCount
      : pythonCollectionSize(node.value, node.typeName);
  const label = consoleValue && shown.label && count != null ? `${shown.label.slice(0, -1)}: ${count}}` : shown.label;
  return (
    <span className={clsx(styles.row, consoleValue && node.kind === "eval" && styles.consoleRoot)} title={node.name}>
      <VarPrefix node={node} pinned={pinned} changed={changed} showName={!shown.entry} consoleValue={consoleValue} />
      {node.error ? (
        <span className={styles.error}>{oneLine(node.error)}</span>
      ) : (
        <>
          {label && (
            <span className={styles.type} title={label}>
              {label}
            </span>
          )}
          {mark && (
            <span className={styles.mark} title={mark}>
              [{mark}]
            </span>
          )}
          <span className={styles.valueGroup}>
            <span ref={valueRef} className={clsx(styles.value, kind && styles[kind])} title={node.value}>
              {oneLine(shown.text)}
            </span>
            {node.lazy && onResolve && (
              <button
                type="button"
                className={styles.showValue}
                title={tx("Compute the value")}
                aria-label={tx("Compute the value")}
                onClick={(e) => {
                  e.stopPropagation();
                  onResolve(node);
                }}
              >
                (…)
              </button>
            )}
            {!node.lazy && overflow && (
              <button
                type="button"
                className={styles.showValue}
                title={tx("Show")}
                onClick={(e) => {
                  e.stopPropagation();
                  onShowValue(node);
                }}
              >
                …{tx("Show")}
              </button>
            )}
          </span>
        </>
      )}
    </span>
  );
}

/** Add Field Watchpoint: asks the adapter for a data breakpoint id for the value. */
async function addWatchpointFor(session: DebugSessionId, node: VarNode) {
  try {
    const frame = activeSession()?.selectedFrame ?? null;
    const info = await call(commands.debugDataBreakpointInfo(session, node.container, node.name, frame));
    if (!info.dataId) {
      notifications().notify({
        group: "run",
        level: "info",
        key: "debug.watchpoint",
        title: `“${node.name}” can't be watched`,
        body: info.description || undefined,
      });
      return;
    }
    const access = info.accessTypes.includes("write") || !info.accessTypes.length ? "write" : null;
    addFieldWatchpoint({ dataId: info.dataId, label: node.evaluateName ?? node.name, accessType: access });
  } catch (e) {
    notifications().notify({
      group: "run",
      level: "error",
      key: "debug.watchpoint",
      title: "Cannot add a field watchpoint",
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

/** The type name of an object value (one with children; not null or a primitive) that names a declaration. */
function typeSourceOf(node: VarNode | undefined): string | null {
  return node?.typeName && node.reference > 0 && typeSourceName(node.typeName) ? node.typeName : null;
}

/**
 * Jump to Source on a value: the selected frame's source; for a local, its first mention
 * in the enclosing function (declaration or parameter, as far as text can tell).
 */
async function jumpToDeclaration(node: VarNode) {
  const s = activeSession();
  const frame = s?.frames.find((f) => f.id === s.selectedFrame);
  if (!frame?.path) return;
  await revealFrame(frame, true);
  if (!node.depth0 || node.kind !== "var" || !/^[A-Za-z_$][\w$]*$/.test(node.name)) return;
  const ed = activeEditor();
  if (!ed || ed.ctx.path !== frame.path) return;
  const doc = ed.view.state.doc;
  const lines = doc.toString().split("\n");
  const re = new RegExp(`(^|[^\\w$])${node.name.replace(/\$/g, "\\$")}(?![\\w$])`);
  let found: { line: number; col: number } | null = null;
  for (let n = Math.min(frame.line, lines.length - 1); n >= 0; n--) {
    const m = re.exec(lines[n]!);
    if (m) found = { line: n, col: m.index + m[1]!.length };
    if (startsMethod(ed.ctx.language, lines, n)) break;
  }
  if (!found) return;
  const pos = doc.line(found.line + 1).from + found.col;
  ed.view.dispatch({ selection: { anchor: pos, head: pos + node.name.length }, scrollIntoView: true });
}
