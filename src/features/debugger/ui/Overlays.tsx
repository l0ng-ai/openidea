/** Debugger popovers and dialogs: breakpoint properties, View Breakpoints, Evaluate, config chooser. */
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useCallback,
  useEffectEvent,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MutableRefObject,
  type ReactNode,
} from "react";
import clsx from "clsx";
import creatorDebug from "@/platform/cocosDebug.json";
import { basename, relativePath, useProject } from "@/platform/project";
import { projectSession } from "@/platform/projectSession";
import { useRemote } from "@/platform/remote";
import { executeAction, getAction } from "@/platform/actions";
import { editorPrefs } from "@/platform/editorSettings";
import { monoFontFamily } from "@/platform/fonts";
import type { AttachableProcess, ExceptionFilter, RunConfig, Variable } from "@/platform/ipc";
import { maybeEditorService, notifications } from "@/workbench/contributions";
import { promptInput } from "@/workbench/inputDialogs";
import {
  Button,
  Checkbox,
  Dialog,
  Icon,
  IconButton,
  Input,
  Kbd,
  List,
  MenuList,
  Popup,
  RadioGroup,
  Select,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Toggle,
  T,
  showContextMenu,
  type MenuItem,
} from "@/ui";
import { useRowHeight } from "@/ui/density";
import { Transaction } from "@codemirror/state";
import { useFormFactor } from "@/platform/formFactor";
import { isConditional, sortByLine, suspends, type BreakpointEntry } from "../breakpoints/model";
import { suspendsThreadAlone } from "../java";
import {
  findBreakpoint,
  isWaiting,
  removeAllBreakpoints,
  removeBreakpoint,
  setMuted,
  updateBreakpoint,
  useBreakpoints,
} from "../breakpoints/store";
import {
  activeSession,
  addWatch,
  evaluate,
  isLive,
  selectedFrame,
  startBrowserSession,
  startSession,
  useDebug,
} from "../state";
import { markObject } from "../objectMarks";
import { cancelSmartStep, chooseStepTarget, smartStepAnchor } from "../editor/smartStep";
import { AmbiguousClassError, rememberImport } from "../classImports";
import {
  addMethodBreakpoint,
  removeAllSpecial,
  removeSpecial,
  updateSpecial,
  useSpecialBreakpoints,
  type SpecialBreakpoint,
} from "../breakpoints/special";
import { attachConfig, attachDetail, attachRows, isCocosProcess, isCreatorLaunch, type AttachRow } from "../attach";
import {
  canAttachCocos,
  openAttachPopup,
  installAttachAdapter,
  recheckBrowserPreview,
  reselectCocosTarget,
} from "../attachPopup";
import {
  ANY_EXCEPTION_ADAPTER,
  anyException,
  exceptionGroups,
  choiceKey,
  conditionField,
  filterHint,
  setExceptionCondition,
  refreshExceptionFilters,
  setAnyException,
  setExceptionFilter,
  useExceptionBreakpoints,
} from "../breakpoints/exceptions";
import {
  addExceptionClass,
  removeAllExceptionClasses,
  updateExceptionClass,
  useExceptionClasses,
  type ExceptionClassEntry,
} from "../breakpoints/exceptionClasses";
import { AnyExceptionDetail, ExceptionClassDetail } from "./ExceptionClassDetail";
import { EventBreakpointsSection } from "../js/EventBreakpointsSection";
import { StreamChainChooser } from "../streams/StreamChainChooser";
import { StreamAbortDialog } from "../streams/StreamAbortDialog";
import { closeBreakpointPopover, closeMarkObjectDialog, useOverlays, type AttachPopupState } from "./popoverStore";
import { CoreDumpDialog } from "./CoreDumpDialog";
import { GameViewPicker } from "./GameViewPicker";
import { TableViewDialog } from "./TableViewDialog";
import { VariablesView, type VarRoot } from "./VariablesView";
import { breakpointCompletionSource } from "../conditionCompletion";
import { useExpressionCompletion } from "./ExpressionCompletion";
import { TextField, type TextFieldHandle } from "@/editor/TextField";
import type { EditorView } from "@codemirror/view";
import { insertNewline } from "@codemirror/commands";
import { pushHistory, readHistory } from "./expressionHistory";
import styles from "./Overlays.module.css";
import { isImeKey } from "@/platform/ime";
import { tx, txPart, txTemplate, useT } from "@/platform/i18n";

export function DebuggerOverlays() {
  return (
    <>
      <BreakpointPopover />
      <BreakpointsDialog />
      <EvaluateDialog />
      <MarkObjectDialog />
      <ConfigChooser />
      <AttachPopup />
      <CoreDumpDialog />
      <SmartStepChooser />
      <StreamChainChooser />
      <StreamAbortDialog />
      <TableView />
    </>
  );
}

function TableView() {
  const view = useOverlays((s) => s.tableView);
  // A finished session (Stop, or Restart, which starts another id) has nothing left to show.
  const live = useDebug((s) => view != null && isLive(s.sessions[view.session]));
  useEffect(() => {
    if (view && !live) useOverlays.setState({ tableView: null });
  }, [view, live]);
  if (!view || !live) return null;
  return (
    <TableViewDialog
      key={`${view.session}:${view.expression}`}
      expression={view.expression}
      session={view.session}
      onClose={() => useOverlays.setState({ tableView: null })}
    />
  );
}

function errorText(e: unknown) {
  return txTemplate(e instanceof Error ? e.message : String(e));
}

// --- breakpoint properties popover ------------------------------------------

function BreakpointPopover() {
  const popover = useOverlays((s) => s.popover);
  const bp = useBreakpoints((s) =>
    popover
      ? [...(s.byFile[popover.path] ?? []), ...(s.lost[popover.path] ?? [])].find((b) => b.id === popover.id)
      : undefined,
  );
  const special = useSpecialBreakpoints((s) =>
    popover ? [...s.methods, ...s.fields].find((b) => b.id === popover.id) : undefined,
  );
  if (popover && special) return <SpecialEditor key={special.id} bp={special} at={popover} />;
  if (!popover || !bp) return null;
  return <BreakpointEditor key={popover.id} path={popover.path} bp={bp} at={popover} focusLog={popover.focusLog} />;
}

function BreakpointPropertiesPopup({
  at,
  title,
  onClose,
  onRemove,
  children,
}: {
  at: { x: number; y: number };
  title: ReactNode;
  onClose: () => void;
  onRemove: () => void;
  children: ReactNode;
}) {
  return (
    <Popup
      open
      onClose={onClose}
      anchor={at}
      placement="bottom-start"
      trapFocus
      aria-label="Breakpoint properties"
      className={styles.bpPopover}
    >
      <div className={styles.bpPopoverTitle}>{title}</div>
      <div className={styles.bpPopoverFields}>{children}</div>
      <div className={styles.bpFooter}>
        <button
          type="button"
          className={styles.bpMore}
          onClick={() => {
            onClose();
            void executeAction("debug.viewBreakpoints");
          }}
        >
          <T>More</T> <Kbd action="debug.viewBreakpoints" />
        </button>
        <div className={styles.bpFooterButtons}>
          <Button
            size="small"
            variant="ghost"
            onClick={() => {
              onRemove();
              closeBreakpointPopover();
            }}
          >
            <T>Remove</T>
          </Button>
          <Button size="small" variant="primary" onClick={onClose}>
            <T>Done</T>
          </Button>
        </div>
      </div>
    </Popup>
  );
}

function BreakpointEditor({
  path,
  bp,
  at,
  focusLog,
}: {
  path: string;
  bp: BreakpointEntry;
  at: { x: number; y: number };
  focusLog: boolean;
}) {
  const commitText = useRef<(() => void) | null>(null);
  const close = () => {
    commitText.current?.();
    closeBreakpointPopover();
  };

  return (
    <BreakpointPropertiesPopup
      at={at}
      onClose={close}
      onRemove={() => removeBreakpoint(path, bp.id)}
      title={
        <>
          <span className={styles.bpDot} data-look={bp.enabled ? "on" : "off"} aria-hidden />
          <BreakpointLocation path={path} line={bp.line} />
        </>
      }
    >
      <BreakpointFields
        path={path}
        bp={bp}
        focus={focusLog ? "log" : "condition"}
        onEnter={close}
        commitRef={commitText}
      />
    </BreakpointPropertiesPopup>
  );
}

const SUSPEND_POLICIES = [
  { value: "all", label: "All" },
  { value: "thread", label: "Thread" },
] as const;

/** IDEA's "Suspend: All / Thread" choice, offered where the debugger honours it per breakpoint. */
function useThreadSuspend(path: string): boolean {
  const [supported, setSupported] = useState(false);
  useEffect(() => {
    let live = true;
    void suspendsThreadAlone(path).then((ok) => live && setSupported(ok));
    return () => {
      live = false;
    };
  }, [path]);
  return supported;
}

/**
 * Line breakpoint properties shared by the gutter popover and the Breakpoints dialog,
 * like IDEA's: Suspend and the two logging options are independent. Text fields
 * commit on blur (and through `commitRef` when the popover closes).
 */
function BreakpointFields({
  path,
  bp,
  focus,
  onEnter,
  commitRef,
  showRemoveOnceHit = false,
}: {
  path: string;
  bp: BreakpointEntry;
  focus?: "condition" | "log";
  onEnter?: () => void;
  commitRef?: MutableRefObject<(() => void) | null>;
  showRemoveOnceHit?: boolean;
}) {
  const [condition, setCondition] = useState(bp.condition ?? "");
  const [hitCondition, setHitCondition] = useState(bp.hitCondition ?? "");
  // A template from an older version shows here until edited; then it is saved as an expression.
  const savedLog = bp.logExpression ?? bp.logMessage ?? "";
  const [logEval, setLogEval] = useState(!!savedLog.trim());
  const [logMessage, setLogMessage] = useState(savedLog);
  const conditionHistory = useMemo(() => readHistory("condition"), []);
  const threadSuspend = useThreadSuspend(path);
  const historyId = useId();
  const draft = useRef({ condition, hitCondition, logEval, logMessage });
  useEffect(() => {
    draft.current = { condition, hitCondition, logEval, logMessage };
  });
  const commitText = () => {
    const d = draft.current;
    const cond = d.condition.trim() || null;
    const log = d.logEval ? d.logMessage.trim() || null : null;
    const logUnchanged = log === (savedLog.trim() || null);
    const changes = {
      condition: cond,
      hitCondition: d.hitCondition.trim() || null,
      logMessage: logUnchanged ? (bp.logMessage ?? null) : null,
      logExpression: logUnchanged ? (bp.logExpression ?? null) : log,
    };
    if (
      changes.condition === (bp.condition ?? null) &&
      changes.hitCondition === (bp.hitCondition ?? null) &&
      logUnchanged
    )
      return;
    if (cond) pushHistory("condition", cond);
    updateBreakpoint(path, bp.id, changes);
  };
  useEffect(() => {
    if (!commitRef) return;
    commitRef.current = commitText;
    return () => {
      commitRef.current = null;
    };
  });
  const conditionField = useRef<HTMLInputElement>(null);
  const logField = useRef<HTMLInputElement>(null);
  const source = useMemo(
    () => (bp.lost ? undefined : breakpointCompletionSource(path, bp.line)),
    [path, bp.line, bp.lost],
  );
  const conditionCompletion = useExpressionCompletion(conditionField, condition, setCondition, null, source);
  const logCompletion = useExpressionCompletion(logField, logMessage, setLogMessage, null, source);
  const onKey = (e: KeyboardEvent) => {
    if (onEnter && e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      onEnter();
    }
  };
  return (
    <>
      <Checkbox
        checked={bp.enabled}
        onChange={(enabled) => updateBreakpoint(path, bp.id, { enabled })}
        label="Enabled"
      />
      <div className={styles.suspendRow}>
        <Checkbox
          checked={suspends(bp)}
          onChange={(on) => updateBreakpoint(path, bp.id, { suspend: on ? undefined : false })}
          label="Suspend"
        />
        {threadSuspend && (
          <RadioGroup
            inline
            aria-label="Suspend policy"
            value={bp.suspendPolicy ?? "all"}
            options={SUSPEND_POLICIES}
            disabled={!suspends(bp)}
            onChange={(policy) =>
              updateBreakpoint(path, bp.id, { suspendPolicy: policy === "thread" ? "thread" : undefined })
            }
          />
        )}
      </div>
      <label className={styles.field}>
        <span className={styles.label}>
          <T>Condition</T>
        </span>
        <Input
          ref={conditionField}
          mono
          value={condition}
          onChange={(e) => {
            setCondition(e.target.value);
            conditionCompletion.onInput();
          }}
          onBlur={() => {
            conditionCompletion.close();
            commitText();
          }}
          onKeyDown={(e) => conditionCompletion.onKeyDown(e) || onKey(e)}
          list={conditionHistory.length && !conditionCompletion.popup ? historyId : undefined}
          placeholder="e.g. order.total > 100"
          data-autofocus={focus === "condition" ? "" : undefined}
          aria-label="Condition"
        />
        {conditionCompletion.popup}
        {conditionHistory.length > 0 && (
          <datalist id={historyId}>
            {conditionHistory.map((h) => (
              <option key={h} value={h} />
            ))}
          </datalist>
        )}
      </label>
      <label className={styles.field}>
        <span className={styles.label}>
          <T>Hit count</T>
        </span>
        <Input
          mono
          value={hitCondition}
          onChange={(e) => setHitCondition(e.target.value)}
          onBlur={commitText}
          onKeyDown={onKey}
          placeholder="e.g. 5 or >= 3"
          aria-label="Hit count condition"
        />
      </label>
      <fieldset className={styles.bpActions}>
        <legend>
          <T>Actions</T>
        </legend>
        <Checkbox
          checked={!!bp.logHit}
          onChange={(on) => updateBreakpoint(path, bp.id, { logHit: on || undefined })}
          label={'"Breakpoint hit" message'}
        />
        <Checkbox
          checked={logEval}
          onChange={(on) => {
            setLogEval(on);
            draft.current = { ...draft.current, logEval: on };
            commitText();
          }}
          label="Evaluate and log"
        />
        {logEval && (
          <Input
            ref={logField}
            mono
            value={logMessage}
            onChange={(e) => {
              setLogMessage(e.target.value);
              logCompletion.onInput();
            }}
            onBlur={() => {
              logCompletion.close();
              commitText();
            }}
            onKeyDown={(e) => logCompletion.onKeyDown(e) || onKey(e)}
            placeholder="Expression"
            data-autofocus={focus === "log" ? "" : undefined}
            aria-label="Evaluate and log"
          />
        )}
        {logCompletion.popup}
        {showRemoveOnceHit && (
          <Checkbox
            checked={!!bp.temporary}
            onChange={(temporary) => updateBreakpoint(path, bp.id, { temporary })}
            label="Remove once hit"
          />
        )}
      </fieldset>
    </>
  );
}

const AFTER_HIT = [
  { value: "disable", label: "Disable again" },
  { value: "leave", label: "Leave enabled" },
] as const;

/** IDEA's "Disable until hitting the following breakpoint" and what happens after the hit. */
function DependencyFields({ path, bp }: { path: string; bp: BreakpointEntry }) {
  const byFile = useBreakpoints((s) => s.byFile);
  const lost = useBreakpoints((s) => s.lost);
  const root = useProject((s) => s.project?.root ?? "");
  const master = bp.dependsOn ? findBreakpoint(bp.dependsOn, { byFile, lost }) : null;
  // Only a stop tells that a breakpoint was hit.
  const reported = (b: BreakpointEntry) => suspends(b) && !b.lost;
  const dependsOnThis = (b: BreakpointEntry) => {
    const seen = new Set<string>();
    for (let at: BreakpointEntry | undefined = b; at && !seen.has(at.id);) {
      if (at.id === bp.id) return true;
      seen.add(at.id);
      at = at.dependsOn ? findBreakpoint(at.dependsOn, { byFile, lost })?.bp : undefined;
    }
    return false;
  };
  const options = Object.entries(byFile)
    .flatMap(([file, list]) => sortByLine(list).map((b) => ({ path: file, bp: b })))
    .filter((c) => reported(c.bp) && !dependsOnThis(c.bp))
    // Those of this file first.
    .sort((a, b) => Number(b.path === path) - Number(a.path === path) || a.path.localeCompare(b.path));
  if (master && !options.some((c) => c.bp.id === master.bp.id)) options.unshift(master);
  return (
    <div className={styles.field}>
      <span className={styles.label}>
        <T>Disable until hitting the following breakpoint:</T>
      </span>
      <Select
        value={master?.bp.id ?? ""}
        options={[
          { value: "", label: "None" },
          ...options.map((c) => ({
            value: c.bp.id,
            label: `${basename(c.path)}:${c.bp.line + 1}`,
            verbatim: true,
            detail: c.bp.description ?? relativePath(root, c.path),
            verbatimDetail: true,
          })),
        ]}
        onChange={(id) => updateBreakpoint(path, bp.id, { dependsOn: id || undefined })}
        aria-label="Disable until hitting the following breakpoint:"
      />
      {master && !reported(master.bp) && (
        <div className={styles.statusLine}>
          <T>The debugger doesn't report hits of a breakpoint that doesn't suspend or has lost its line.</T>
        </div>
      )}
      {master && (
        <div className={styles.suspendRow}>
          <span className={styles.label}>
            <T>After hit:</T>
          </span>
          <RadioGroup
            inline
            aria-label="After hit:"
            value={bp.leaveEnabled || !suspends(bp) ? "leave" : "disable"}
            options={AFTER_HIT}
            // Its own hits aren't reported then.
            disabled={!suspends(bp)}
            onChange={(value) => updateBreakpoint(path, bp.id, { leaveEnabled: value === "leave" || undefined })}
          />
        </div>
      )}
    </div>
  );
}

function specialTitle(b: SpecialBreakpoint): string {
  return b.kind === "method" ? b.name || "(no method)" : b.label;
}

/** Properties popover of a method breakpoint / field watchpoint (right-click on its gutter icon). */
function SpecialEditor({ bp, at }: { bp: SpecialBreakpoint; at: { x: number; y: number } }) {
  const [condition, setCondition] = useState(bp.condition ?? "");
  const [hitCondition, setHitCondition] = useState(bp.hitCondition ?? "");
  const close = () => {
    updateSpecial(bp.id, { condition: condition.trim() || null, hitCondition: hitCondition.trim() || null });
    closeBreakpointPopover();
  };
  return (
    <BreakpointPropertiesPopup
      at={at}
      onClose={close}
      onRemove={() => removeSpecial(bp.id)}
      title={
        <>
          <Icon name={bp.kind === "method" ? "breakpoint-method" : "breakpoint-field"} size={14} />
          <span className={styles.bpFile} title={specialTitle(bp)}>
            {specialTitle(bp)}
          </span>
        </>
      }
    >
      <Checkbox checked={bp.enabled} onChange={(enabled) => updateSpecial(bp.id, { enabled })} label="Enabled" />
      <label className={styles.field}>
        <span className={styles.label}>
          <T>Condition</T>
        </span>
        <Input
          mono
          value={condition}
          onChange={(e) => setCondition(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && close()}
          data-autofocus=""
          aria-label="Condition"
        />
      </label>
      <label className={styles.field}>
        <span className={styles.label}>
          <T>Hit count</T>
        </span>
        <Input
          mono
          value={hitCondition}
          onChange={(e) => setHitCondition(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && close()}
          aria-label="Hit count condition"
        />
      </label>
    </BreakpointPropertiesPopup>
  );
}

// --- View Breakpoints dialog --------------------------------------------------

interface BpRow {
  path: string;
  bp: BreakpointEntry;
}

type DialogRow =
  | { type: "section"; key: string; label: string }
  | { type: "group"; key: string; name: string; members: DescribedRow[] }
  | ({ type: "line"; key: string } & BpRow)
  | { type: "special"; key: string; bp: SpecialBreakpoint }
  | { type: "anyException"; key: string }
  | { type: "exceptionClass"; key: string; bp: ExceptionClassEntry };

const ANY_EXCEPTION_KEY = "any-exception";

type DescribedRow = Extract<DialogRow, { type: "line" | "special" | "exceptionClass" }>;

function hasDescription(r: DialogRow | undefined): r is DescribedRow {
  return r?.type === "line" || r?.type === "special" || r?.type === "exceptionClass";
}

async function editDescription(r: DescribedRow) {
  const text = await promptInput({
    title: tx("Edit Description"),
    label: tx("Description:"),
    initial: r.bp.description,
    // An empty description removes it.
    validate: () => null,
  });
  if (text === null) return;
  updateRow(r, { description: text || undefined });
}

function updateRow(r: DescribedRow, patch: Partial<Pick<BreakpointEntry, "enabled" | "description" | "group">>) {
  if (r.type === "line") updateBreakpoint(r.path, r.bp.id, patch);
  else if (r.type === "special") updateSpecial(r.bp.id, patch);
  else updateExceptionClass(r.bp.id, patch);
}

const groupKey = (name: string) => `group:${name}`;

/** Move to Group: the other groups, out of the current one, or a new one. */
function moveToGroupMenu(
  current: string | undefined,
  names: readonly string[],
  move: (group: string | undefined) => void,
): MenuItem {
  const others = names.filter((name) => name !== current);
  const submenu: MenuItem[] = others.map((name) => ({ label: name, verbatim: true, run: () => move(name) }));
  if (current !== undefined) submenu.push({ label: "No Group", run: () => move(undefined) });
  if (submenu.length) submenu.push({ kind: "separator" });
  submenu.push({
    label: "New Group…",
    run: () =>
      void promptInput({ title: tx("New Group"), label: tx("Group name:") }).then((name) => {
        if (name) move(name);
      }),
  });
  return { label: "Move to Group", submenu };
}

/** The end of a row: the breakpoint's description, or where it is when it has none. */
function RowNote({ description, location }: { description?: string; location?: string }) {
  if (description)
    return (
      <span
        className={`${styles.bpDir} ${styles.bpDescription}`}
        title={location ? `${description}\n${location}` : description}
      >
        {description}
      </span>
    );
  return location ? <span className={styles.bpDir}>{location}</span> : null;
}

function BreakpointLocation({ path, line, lost }: { path: string; line: number; lost?: boolean }) {
  const title = `${path}:${line + 1}`;
  return (
    <span className={styles.bpLocation} title={lost ? `${title} · ${tx("unavailable")}` : title}>
      <span className={styles.bpName}>{basename(path)}</span>
      <span className={styles.bpLine}>:{line + 1}</span>
      {lost && <span className={styles.srOnly}>{tx("unavailable")}</span>}
    </span>
  );
}

function BreakpointsDialog() {
  const state = useOverlays((s) => s.breakpoints);
  const byFile = useBreakpoints((s) => s.byFile);
  const lost = useBreakpoints((s) => s.lost);
  const status = useBreakpoints((s) => s.status);
  const muted = useBreakpoints((s) => s.muted);
  const reached = useBreakpoints((s) => s.reached);
  const methods = useSpecialBreakpoints((s) => s.methods);
  const fields = useSpecialBreakpoints((s) => s.fields);
  const specialStatus = useSpecialBreakpoints((s) => s.status);
  const exceptionClasses = useExceptionClasses((s) => s.list);
  const knownFilters = useExceptionBreakpoints((s) => s.known);
  const filterChoices = useExceptionBreakpoints((s) => s.choices);
  const any = anyException(knownFilters, filterChoices);
  const root = useProject((s) => s.project?.root ?? "");
  const rows = useMemo<DialogRow[]>(() => {
    const lines: DescribedRow[] = Object.keys({ ...byFile, ...lost })
      .sort()
      .flatMap((path) =>
        sortByLine([...(byFile[path] ?? []), ...(lost[path] ?? [])]).map((bp) => ({
          type: "line" as const,
          key: bp.id,
          path,
          bp,
        })),
      );
    const out: DialogRow[] = [];
    const special = (bp: SpecialBreakpoint) => ({ type: "special" as const, key: bp.id, bp });
    const classes = exceptionClasses.map((bp) => ({ type: "exceptionClass" as const, key: bp.id, bp }));
    const groups = new Map<string, DescribedRow[]>();
    for (const r of [...lines, ...methods.map(special), ...fields.map(special), ...classes]) {
      if (r.bp.group) groups.set(r.bp.group, [...(groups.get(r.bp.group) ?? []), r]);
    }
    for (const [name, members] of [...groups].sort(([a], [b]) => a.localeCompare(b)))
      out.push({ type: "group", key: groupKey(name), name, members }, ...members);
    const section = (label: string, all: DialogRow[]) => {
      const list = all.filter((r) => !hasDescription(r) || !r.bp.group);
      if (list.length) out.push({ type: "section", key: `section:${label}`, label }, ...list);
    };
    section("Line Breakpoints", lines);
    section("Method Breakpoints", methods.map(special));
    section("Field Watchpoints", fields.map(special));
    section("Java Exception Breakpoints", [{ type: "anyException", key: ANY_EXCEPTION_KEY }, ...classes]);
    return out;
  }, [byFile, lost, methods, fields, exceptionClasses]);
  const items = rows.filter((r) => r.type !== "section");
  const [selected, setSelected] = useState<string | null>(null);
  // The shown breakpoint's typed fields, saved before it is closed or another one is shown:
  // Enter on Done and a click on a row don't blur them.
  const commitRef = useRef<(() => void) | null>(null);
  const open = !!state;
  const layout = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(false);
  useLayoutEffect(() => {
    const el = layout.current;
    if (!open || !el) return;
    const update = () => setStacked(el.clientWidth > 0 && el.clientWidth < 560);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open]);
  const current = items.find((r) => r.key === (selected ?? state?.id)) ?? items.find((r) => r.type !== "group");
  const groupNames = rows.flatMap((r) => (r.type === "group" ? [r.name] : []));
  const select = (key: string | null) => {
    commitRef.current?.();
    setSelected(key);
  };
  const close = () => {
    commitRef.current?.();
    setSelected(null);
    useOverlays.setState({ breakpoints: null });
  };
  const goTo = (r: DialogRow) => {
    const path = r.type === "line" ? r.path : r.type === "special" ? r.bp.path : null;
    if (!path) return;
    // Without its line, the file still opens: that is what brings the breakpoint back once the line is.
    const line = r.type === "line" ? (r.bp.lost ? null : r.bp.line) : r.type === "special" ? r.bp.line : null;
    close();
    void maybeEditorService()?.openFile(path, line === null ? {} : { selection: { line, col: 0 } });
  };
  const removeAll = () => {
    removeAllBreakpoints();
    removeAllSpecial();
    removeAllExceptionClasses();
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      title="Breakpoints"
      className={styles.bpWindow}
      width={760}
      minWidth={400}
      minHeight={340}
      resizable="both"
      aria-label="Breakpoints"
      buttons={[{ label: "Done", role: "default", onClick: close }]}
    >
      <SplitGroup
        elementRef={layout}
        orientation={stacked ? "vertical" : "horizontal"}
        storageKey={stacked ? "openidea.debug.breakpoints.stacked" : "openidea.debug.breakpoints.split"}
        className={styles.bpDialog}
      >
        <SplitPanel
          id="breakpoint-list"
          defaultSize={stacked ? "42%" : "35%"}
          minSize={stacked ? "34%" : "216px"}
          onKeyDown={(e) => {
            if (e.key !== "F2" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || !hasDescription(current)) return;
            // The exception fields below the list keep their keys.
            if (!(e.target as Element).closest('[role="listbox"]')) return;
            e.preventDefault();
            e.stopPropagation();
            void editDescription(current);
          }}
        >
          <div className={styles.bpListHeader}>
            <Toggle checked={muted} onChange={setMuted} label={tx("Mute breakpoints")} />
            <div className={styles.bpListActions}>
              <IconButton
                icon="plus"
                title="Add Method Breakpoint"
                size="small"
                onClick={() => setSelected(addMethodBreakpoint("").id)}
              />
              <IconButton
                icon="breakpoint-exception"
                title="Add Java Exception Breakpoint"
                size="small"
                onClick={() => setSelected(addExceptionClass("").id)}
              />
              <IconButton
                icon="trash"
                title="Remove All Breakpoints"
                size="small"
                disabled={!items.some((r) => r.type !== "anyException")}
                onClick={removeAll}
              />
            </div>
          </div>
          <List
            items={rows}
            getKey={(r) => r.key}
            isSection={(r) => r.type === "section"}
            renderSection={(r) => (
              <div className={styles.exceptionAdapter}>{r.type === "section" ? tx(r.label) : ""}</div>
            )}
            activeIndex={current ? rows.indexOf(current) : -1}
            onActiveChange={(i) => select(rows[i]?.key ?? null)}
            onContextMenu={(r, _i, e) => {
              if (r.type === "group") {
                select(r.key);
                const move = (group: string | undefined) => {
                  for (const member of r.members) updateRow(member, { group });
                  setSelected(group ? groupKey(group) : r.members[0]!.key);
                };
                showContextMenu(e, [moveToGroupMenu(r.name, groupNames, move)]);
                return;
              }
              if (!hasDescription(r)) return;
              select(r.key);
              showContextMenu(e, [
                { label: "Edit Description…", icon: "edit", shortcut: "F2", run: () => void editDescription(r) },
                moveToGroupMenu(r.bp.group, groupNames, (group) => updateRow(r, { group })),
              ]);
            }}
            // A click selects; double-click or Enter goes to the source.
            onActivate={(r, _i, e) => {
              if (e.type === "keydown" || e.detail > 1) goTo(r);
            }}
            aria-label={tx("All breakpoints")}
            className={styles.bpList}
            empty={
              <div className={styles.empty}>
                <T>No breakpoints. Click a line number to add one.</T>
              </div>
            }
            renderItem={(r) => {
              if (r.type === "section") return null;
              if (r.type === "group") {
                const on = r.members.filter((member) => member.bp.enabled).length;
                return (
                  <div className={styles.bpRow}>
                    <Checkbox
                      checked={on === r.members.length}
                      indeterminate={on > 0 && on < r.members.length}
                      onChange={(enabled) => {
                        // Sent again, one that is already so could restart its hit count.
                        for (const member of r.members)
                          if (member.bp.enabled !== enabled) updateRow(member, { enabled });
                      }}
                      aria-label={tx`Enable group ${r.name}`}
                    />
                    <span className={styles.bpName} title={r.name}>
                      {r.name}
                    </span>
                  </div>
                );
              }
              if (r.type === "anyException") {
                return (
                  <div className={styles.bpRow}>
                    <Checkbox
                      checked={any.caught || any.uncaught}
                      onChange={(on) => {
                        setAnyException("caught", on);
                        setAnyException("uncaught", on);
                      }}
                      aria-label={tx("Enable Any exception")}
                    />
                    <Icon name="breakpoint-exception" size={14} />
                    <span className={styles.bpName}>
                      <T>Any exception</T>
                    </span>
                  </div>
                );
              }
              if (r.type === "exceptionClass") {
                const name = r.bp.className || tx("No class chosen");
                return (
                  <div className={clsx(styles.bpRow, r.bp.group && styles.bpGrouped)}>
                    <Checkbox
                      checked={r.bp.enabled}
                      onChange={(enabled) => updateExceptionClass(r.bp.id, { enabled })}
                      aria-label={tx`Enable ${r.bp.className || txPart("No class chosen")}`}
                    />
                    <Icon name="breakpoint-exception" size={14} />
                    <span className={styles.bpName} title={name}>
                      {name}
                    </span>
                    <RowNote description={r.bp.description} />
                  </div>
                );
              }
              if (r.type === "special") {
                const st = specialStatus[r.bp.id];
                return (
                  <div className={clsx(styles.bpRow, r.bp.group && styles.bpGrouped)}>
                    <Checkbox
                      checked={r.bp.enabled}
                      onChange={(enabled) => updateSpecial(r.bp.id, { enabled })}
                      aria-label={tx`Enable ${specialTitle(r.bp)}`}
                    />
                    <Icon name={r.bp.kind === "method" ? "breakpoint-method" : "breakpoint-field"} size={14} />
                    <span className={styles.bpName} title={specialTitle(r.bp)}>
                      {specialTitle(r.bp)}
                    </span>
                    <RowNote
                      description={r.bp.description}
                      location={
                        r.bp.path ? `${basename(r.bp.path)}${r.bp.line != null ? `:${r.bp.line + 1}` : ""}` : undefined
                      }
                    />
                    {st && !st.verified && isLive(activeSession()) && (
                      <span className={styles.bpCond}>
                        <T>unverified</T>
                      </span>
                    )}
                  </div>
                );
              }
              const st = r.bp.lost ? undefined : status[r.bp.id];
              const waiting = isWaiting(r.bp, { byFile, lost, reached });
              return (
                <div className={clsx(styles.bpRow, r.bp.group && styles.bpGrouped, r.bp.lost && styles.bpMissing)}>
                  <Checkbox
                    checked={r.bp.enabled}
                    onChange={(enabled) => updateBreakpoint(r.path, r.bp.id, { enabled })}
                    aria-label={tx`Enable breakpoint at ${basename(r.path)}:${r.bp.line + 1}`}
                  />
                  <span
                    className={styles.bpDot}
                    data-look={
                      !r.bp.enabled || muted
                        ? "off"
                        : waiting
                          ? "waiting"
                          : st && !st.verified && isLive(activeSession())
                            ? "unverified"
                            : "on"
                    }
                    aria-hidden
                  />
                  <BreakpointLocation path={r.path} line={r.bp.line} lost={r.bp.lost} />
                  <RowNote description={r.bp.description} location={relativePath(root, r.path)} />
                  {isConditional(r.bp) && <span className={styles.bpCond}>{suspends(r.bp) ? "if" : "log"}</span>}
                  {waiting && (
                    <span className={styles.bpCond}>
                      <T>waits</T>
                    </span>
                  )}
                  {r.bp.temporary && (
                    <span className={styles.bpCond}>
                      <T>temp</T>
                    </span>
                  )}
                </div>
              );
            }}
          />
          <div className={styles.bpAuxiliary}>
            <ExceptionBreakpoints open={open} />
            <EventBreakpointsSection />
          </div>
        </SplitPanel>
        <SplitHandle />
        <SplitPanel id="breakpoint-detail" minSize={stacked ? "42%" : "284px"}>
          <div className={styles.bpDetail}>
            {hasDescription(current) && current.bp.description && (
              <div className={`${styles.statusLine} ${styles.bpDescribed}`}>{current.bp.description}</div>
            )}
            {current?.type === "line" ? (
              <BreakpointDetail key={current.key} row={current} onGo={() => goTo(current)} commitRef={commitRef} />
            ) : current?.type === "special" ? (
              <SpecialDetail key={current.key} bp={current.bp} onGo={() => goTo(current)} commitRef={commitRef} />
            ) : current?.type === "exceptionClass" ? (
              <ExceptionClassDetail key={current.key} bp={current.bp} commitRef={commitRef} />
            ) : current?.type === "anyException" ? (
              <AnyExceptionDetail />
            ) : null}
          </div>
        </SplitPanel>
      </SplitGroup>
    </Dialog>
  );
}

/** Exception breakpoint filters offered by the debug adapters (checkbox per filter). */
function ExceptionBreakpoints({ open }: { open: boolean }) {
  const t = useT();
  const known = useExceptionBreakpoints((s) => s.known);
  const choices = useExceptionBreakpoints((s) => s.choices);
  // java-debug's filters are "Any exception" in the list above.
  const groups = useMemo(
    () => exceptionGroups(known, choices).filter((g) => g.adapter !== ANY_EXCEPTION_ADAPTER),
    [known, choices],
  );
  useEffect(() => {
    if (open) void refreshExceptionFilters();
  }, [open]);
  return (
    <section className={styles.exceptions} aria-label={tx("Exception breakpoints")}>
      <div className={styles.exceptionsTitle}>
        <T>Exception Breakpoints</T>
      </div>
      {groups.length === 0 ? (
        <div className={styles.exceptionsEmpty}>
          <T>Start a debug session to see the exception filters of its adapter.</T>
        </div>
      ) : (
        groups.map((g) => (
          <div
            key={g.adapter}
            className={styles.exceptionGroup}
            role="group"
            aria-label={`${g.adapter} exception filters`}
          >
            {groups.length > 1 && <div className={styles.exceptionAdapter}>{g.adapter}</div>}
            {g.filters.map((f) => (
              <Fragment key={f.filter}>
                <span title={f.description ?? undefined} className={styles.exceptionRow}>
                  <Checkbox
                    checked={f.enabled}
                    onChange={(on) => setExceptionFilter(g.adapter, f.filter, on)}
                    label={
                      g.adapter === "php-debug" && f.filter === "Error" && f.label === "Errors"
                        ? t("debugger.php.errors")
                        : f.label
                    }
                  />
                </span>
                {filterHint(g.adapter, f.filter) && (
                  <div className={styles.exceptionHint}>{tx(filterHint(g.adapter, f.filter)!)}</div>
                )}
                {f.supportsCondition && conditionField(g.adapter) && (
                  <ExceptionCondition adapter={g.adapter} filter={f} />
                )}
              </Fragment>
            ))}
          </div>
        ))
      )}
    </section>
  );
}

/** The condition of one exception filter, saved on blur and when the dialog closes. */
function ExceptionCondition({ adapter, filter }: { adapter: string; filter: ExceptionFilter & { enabled: boolean } }) {
  const saved = useExceptionBreakpoints((s) => s.conditions[choiceKey(adapter, filter.filter)] ?? "");
  const [draft, setDraft] = useState(saved);
  const latest = useRef(saved);
  const commit = useCallback(
    () => setExceptionCondition(adapter, filter.filter, latest.current),
    [adapter, filter.filter],
  );
  useEffect(() => commit, [commit]);
  const field = conditionField(adapter)!;
  return (
    <div className={styles.exceptionCondition}>
      <Input
        mono
        value={draft}
        disabled={!filter.enabled}
        placeholder={field.placeholder}
        aria-label={`${tx(field.label)}: ${tx(filter.label)}`}
        title={tx(
          "Full names of exception types, separated by commas or spaces. A leading ! stops at every type except these.",
        )}
        onChange={(e) => {
          latest.current = e.target.value;
          setDraft(e.target.value);
        }}
        onBlur={commit}
      />
    </div>
  );
}

function BreakpointDetail({
  row,
  onGo,
  commitRef,
}: {
  row: BpRow;
  onGo: () => void;
  commitRef: MutableRefObject<(() => void) | null>;
}) {
  const { path, bp } = row;
  const st = useBreakpoints((s) => (isWaiting(bp, s) ? undefined : s.status[bp.id]));
  return (
    <div className={styles.detail}>
      <div className={styles.bpTitle}>
        <BreakpointLocation path={path} line={bp.line} lost={bp.lost} />
        <Button size="small" variant="ghost" onClick={onGo}>
          <T>Go to Source</T>
        </Button>
        <Button size="small" variant="ghost" onClick={() => removeBreakpoint(path, bp.id)}>
          <T>Remove</T>
        </Button>
      </div>
      {st && !bp.lost && (
        <div className={styles.statusLine}>{st.verified ? tx("Verified") : tx(st.message ?? "Not verified")}</div>
      )}
      <BreakpointFields path={path} bp={bp} commitRef={commitRef} showRemoveOnceHit />
      <DependencyFields path={path} bp={bp} />
    </div>
  );
}

function SpecialDetail({
  bp,
  onGo,
  commitRef,
}: {
  bp: SpecialBreakpoint;
  onGo: () => void;
  commitRef: MutableRefObject<(() => void) | null>;
}) {
  const st = useSpecialBreakpoints((s) => s.status[bp.id]);
  const [name, setName] = useState(bp.kind === "method" ? bp.name : bp.label);
  const [condition, setCondition] = useState(bp.condition ?? "");
  const [hitCondition, setHitCondition] = useState(bp.hitCondition ?? "");
  const draft = useRef({ name, condition, hitCondition });
  useEffect(() => {
    draft.current = { name, condition, hitCondition };
    commitRef.current = () => {
      const d = draft.current;
      updateSpecial(bp.id, {
        name: d.name.trim(),
        condition: d.condition.trim() || null,
        hitCondition: d.hitCondition.trim() || null,
      });
    };
    return () => {
      commitRef.current = null;
    };
  });
  return (
    <div className={styles.detail}>
      <div className={styles.bpTitle}>
        <Icon name={bp.kind === "method" ? "breakpoint-method" : "breakpoint-field"} size={14} />
        <span className={styles.bpFile} title={specialTitle(bp)}>
          {specialTitle(bp)}
        </span>
        {bp.path && (
          <Button size="small" variant="ghost" onClick={onGo}>
            <T>Go to Source</T>
          </Button>
        )}
        <Button size="small" variant="ghost" onClick={() => removeSpecial(bp.id)}>
          <T>Remove</T>
        </Button>
      </div>
      {st && <div className={styles.statusLine}>{st.verified ? tx("Verified") : tx(st.message ?? "Not verified")}</div>}
      <Checkbox checked={bp.enabled} onChange={(enabled) => updateSpecial(bp.id, { enabled })} label="Enabled" />
      {bp.kind === "method" ? (
        <label className={styles.field}>
          <span className={styles.label}>
            <T>Method</T>
          </span>
          <Input
            mono
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => updateSpecial(bp.id, { name: name.trim() })}
            placeholder="com.example.Service#process, main.run, parse"
            data-autofocus={bp.name ? undefined : ""}
            aria-label="Method name"
          />
        </label>
      ) : (
        <>
          <div className={styles.statusLine}>{tx`Watching ${bp.dataId}`}</div>
          <label className={styles.field}>
            <span className={styles.label}>
              <T>Suspend on</T>
            </span>
            <span className={styles.exceptionGroup}>
              <Checkbox
                checked={bp.accessType !== "read"}
                onChange={(on) =>
                  updateSpecial(bp.id, { accessType: on ? (bp.accessType === "read" ? "readWrite" : "write") : "read" })
                }
                label="Field modification"
              />
              <Checkbox
                checked={bp.accessType === "read" || bp.accessType === "readWrite"}
                onChange={(on) => updateSpecial(bp.id, { accessType: on ? "readWrite" : "write" })}
                label="Field access"
              />
            </span>
          </label>
        </>
      )}
      <label className={styles.field}>
        <span className={styles.label}>
          <T>Condition</T>
        </span>
        <Input
          mono
          value={condition}
          onChange={(e) => setCondition(e.target.value)}
          onBlur={() => updateSpecial(bp.id, { condition: condition.trim() || null })}
          aria-label="Condition"
        />
      </label>
      <label className={styles.field}>
        <span className={styles.label}>
          <T>Hit count</T>
        </span>
        <Input
          mono
          value={hitCondition}
          onChange={(e) => setHitCondition(e.target.value)}
          onBlur={() => updateSpecial(bp.id, { hitCondition: hitCondition.trim() || null })}
          aria-label="Hit count condition"
        />
      </label>
    </div>
  );
}

// --- Evaluate dialog -----------------------------------------------------------

function EvaluateDialog() {
  const state = useOverlays((s) => s.evaluate);
  if (!state) return null;
  return <EvaluateDialogInner request={state} />;
}

function MarkObjectDialog() {
  const state = useOverlays((s) => s.markObject);
  const live = useDebug((s) => state != null && isLive(s.sessions[state.session]));
  useEffect(() => {
    if (state && !live) closeMarkObjectDialog();
  }, [state, live]);
  if (!state || !live) return null;
  return <MarkObjectDialogInner key={`${state.session}:${state.objectId}`} target={state} />;
}

function MarkObjectDialogInner({ target }: { target: { session: number; objectId: string; display: string } }) {
  const fieldId = useId();
  const [label, setLabel] = useState("");
  const trimmed = label.trim();
  const save = () => {
    if (!trimmed) return;
    markObject(target.session, target.objectId, trimmed);
    closeMarkObjectDialog();
  };
  return (
    <Dialog
      open
      onClose={closeMarkObjectDialog}
      title="Mark Object"
      width={380}
      aria-label="Mark Object"
      buttons={[
        { label: "Cancel", role: "cancel" },
        { label: "OK", role: "default", disabled: !trimmed, onClick: save },
      ]}
    >
      <form
        className={styles.field}
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label className={styles.label} htmlFor={fieldId}>
          {tx`Label for ${target.display}`}
        </label>
        <Input
          id={fieldId}
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          onKeyDown={(e) => {
            if (!isImeKey(e.nativeEvent) && e.key === "Enter") {
              e.preventDefault();
              save();
            }
          }}
          placeholder="e.g. order"
          data-autofocus=""
          aria-label="Object label"
        />
      </form>
    </Dialog>
  );
}

/** Tab or ⇧Tab changed the text: whole lines, or whitespace put in at the caret (`insertTab`). */
function isIndent(tr: Transaction): boolean {
  if (tr.isUserEvent("input.indent") || tr.isUserEvent("delete.dedent")) return true;
  if (tr.annotation(Transaction.userEvent) !== "input") return false;
  let blank = true;
  tr.changes.iterChanges((_fromA, _toA, _fromB, _toB, inserted) => {
    blank &&= /^[ \t]+$/.test(inserted.toString());
  });
  return blank;
}

/**
 * IDEA's Evaluate dialog: Enter evaluates, ⇧Enter adds a line (the field grows),
 * ⇧⌘Enter / Ctrl+Shift+Enter adds a watch; ↑ on the first line / ↓ on the last walk
 * the per-project history, which the history button also lists. It leaves the IDE usable,
 * evaluates in the session and frame selected at that moment and closes with the last session. IDEA
 * opens one more dialog each time; here the open one takes the new expression.
 */
function EvaluateDialogInner({ request }: { request: { expression: string } }) {
  const [expression, setExpression] = useState(request.expression);
  const [result, setResult] = useState<{ root: VarRoot & { kind: "eval" }; at: string } | null>(null);
  /** The latest evaluation: an earlier one that answers after it is dropped. */
  const evaluation = useRef(0);
  const [ambiguous, setAmbiguous] = useState<AmbiguousClassError | null>(null);
  const [history, setHistory] = useState(() => readHistory("evaluate"));
  const [historyMenu, setHistoryMenu] = useState(false);
  const historyPos = useRef(-1);
  const inPanel = useRef(false);
  const expressionRow = useRef<HTMLDivElement>(null);
  const field = useRef<TextFieldHandle>(null);
  const resultTitleId = useId();
  const settings = useProject((s) => s.settings);
  const editor = settings?.editor;
  const font = {
    "--evaluate-font": monoFontFamily(editor?.fontFamily, editorPrefs(settings).fallbackFont, "var(--font-mono)"),
    "--evaluate-font-size": editor?.fontSize ? `${editor.fontSize}px` : undefined,
    "--evaluate-line-height": editor?.lineHeight ? `${editor.lineHeight}px` : undefined,
  } as CSSProperties;
  const session = useDebug((s) => (s.active != null ? s.sessions[s.active] : undefined));
  // Right after a stop the frame is unknown until the stack trace arrives, or fails to.
  const paused = session?.status === "paused" && (session.selectedFrame != null || !!session.framesError);
  // A step leaves the session without frames until it stops: the last frame's language stays meanwhile.
  const live = session && isLive(session) ? session : null;
  const frame = live && selectedFrame(live);
  const [last, setLast] = useState<{ session?: number; path?: string | null }>({});
  const languagePath = frame || last.session !== live?.id ? frame?.path : last.path;
  if (last.session !== live?.id || last.path !== languagePath) setLast({ session: live?.id, path: languagePath });
  // A phone shows the dialog as a full page: there is nothing beside it to use.
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const close = () => useOverlays.setState({ evaluate: null });
  const completion = useExpressionCompletion(field, expression, setExpression, session);
  const ended = useDebug((s) => !Object.values(s.sessions).some(isLive));
  const onEnded = useEffectEvent(() => {
    pushHistory("evaluate", expression);
    close();
  });
  useEffect(() => {
    if (ended) onEnded();
  }, [ended]);
  const shownRequest = useRef(request);
  const onRequest = useEffectEvent(() => {
    // Pressed in the field itself, the shortcut brings the editor's expression: the typed one stays.
    const next = field.current?.view()?.hasFocus ? "" : request.expression;
    if (next) {
      evaluation.current++;
      setResult(null);
      setAmbiguous(null);
      setExpression(next);
      historyPos.current = -1;
    }
    // After the menu the action was chosen from has given the focus back.
    requestAnimationFrame(() => field.current?.focus());
  });
  useEffect(() => {
    if (request === shownRequest.current) return;
    shownRequest.current = request;
    onRequest();
  }, [request]);
  /** Where an expression is evaluated now (see `outdated`). */
  const place = `${session?.id}:${session?.stops}:${session?.selectedFrame}`;
  const run = async () => {
    const e = expression.trim();
    if (!e) return;
    const mine = ++evaluation.current;
    const at = place;
    pushHistory("evaluate", e);
    setHistory(readHistory("evaluate"));
    historyPos.current = -1;
    setAmbiguous(null);
    try {
      const v: Variable = await evaluate(e, session?.adapter === "gdb" ? "watch" : "repl", session ?? null);
      if (mine !== evaluation.current) return;
      setResult({ at, root: { key: `eval:${e}:${Date.now()}`, kind: "eval", name: e, variable: v, error: null } });
    } catch (err) {
      if (mine !== evaluation.current) return;
      const error = errorText(err);
      setResult({ at, root: { key: `eval:${e}:${Date.now()}`, kind: "eval", name: e, variable: null, error } });
      if (err instanceof AmbiguousClassError) setAmbiguous(err);
    }
  };
  // From an earlier stop, or another frame or session: what was loaded stays readable, and nothing
  // more is read. The adapter forgets a stop's objects and may give their ids to others.
  const outdated = !!result && (session?.status !== "paused" || result.at !== place);
  const shown = useMemo<VarRoot[]>(() => (result ? [result.root] : []), [result]);
  // A value set at the same stop, here or in the Variables view, reads the opened objects again.
  const changes = useDebug((s) => s.stopSeq + s.variablesEpoch);
  const [generation, setGeneration] = useState(changes);
  if (!outdated && generation !== changes) setGeneration(changes);
  /** The Variables view's own field adds to the same history while the dialog is open. */
  const refreshHistory = () => {
    const next = readHistory("evaluate");
    if (next[0] !== history[0]) historyPos.current = -1;
    setHistory(next);
  };
  const className = ambiguous?.className ?? "";
  const recall = (text: string) => {
    setExpression(text);
    setAmbiguous(null);
    requestAnimationFrame(() => {
      const view = field.current?.view();
      if (!view) return;
      view.focus();
      view.dispatch({ selection: { anchor: view.state.doc.length }, scrollIntoView: true });
    });
  };
  // Before Vim, as the textarea's keys were: Enter evaluates and ↑/↓ walk the history in any mode.
  const evaluateKeys = (e: globalThis.KeyboardEvent, view: EditorView): boolean => {
    if (isImeKey(e)) return false;
    if (e.key === "Enter" && e.shiftKey && (e.metaKey || e.ctrlKey)) {
      addWatch(expression);
      return true;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
      if (paused) void run();
      return true;
    }
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.altKey && !e.metaKey) {
      const { state } = view;
      const up = e.key === "ArrowUp";
      const line = state.doc.lineAt(up ? state.selection.main.from : state.selection.main.to).number;
      if (up ? line > 1 : line < state.doc.lines) return false;
      const next = historyPos.current + (up ? 1 : -1);
      if (next < -1 || next >= history.length) return false;
      historyPos.current = next;
      recall(next < 0 ? "" : history[next]!);
      return true;
    }
    return false;
  };
  // After Vim (Insert mode, or no Vim): a new line starts flush left, as in the textarea.
  const onKeyDown = (e: globalThis.KeyboardEvent, view: EditorView): boolean =>
    e.key === "Enter" && e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !isImeKey(e) && insertNewline(view);
  return (
    <Dialog
      open
      onClose={close}
      title="Evaluate"
      modeless={phone ? false : "window"}
      width={620}
      minWidth={340}
      minHeight={240}
      resizable="both"
      className={styles.evalDialog}
      aria-label="Evaluate expression"
      footerStart={
        <Button
          variant="ghost"
          onClick={() => {
            addWatch(expression);
            close();
          }}
          disabled={!expression.trim()}
        >
          <T>Add to Watches</T>
        </Button>
      }
      buttons={[
        { label: "Evaluate", role: "default", disabled: !paused || !expression.trim(), onClick: () => void run() },
        { label: "Close", role: "cancel" },
      ]}
    >
      <div className={styles.evalBody}>
        <div className={styles.evalExpression}>
          {/* Like the textarea's <label>: a click focuses the field. */}
          <span className={styles.label} onClick={() => field.current?.focus()}>
            <T>Expression</T>
          </span>
          <div ref={expressionRow} className={styles.evalInputRow} style={font}>
            <TextField
              ref={field}
              path="openidea://debug-evaluate"
              // The selected frame evaluates the expression, so its language colours it.
              languagePath={languagePath}
              textKeys
              // One line is a plain field: Tab moves the focus and Escape closes the dialog.
              indents={expression.includes("\n")}
              className={styles.evalInput}
              value={expression}
              onChange={(text, _view, update) => {
                setExpression(text);
                setAmbiguous(null);
                historyPos.current = -1;
                // An indent isn't typed text: a list opened by it would take the next Tab.
                if (update.transactions.some(isIndent)) completion.close();
                else completion.onInput();
              }}
              onKeyDownFirst={(e, view) => completion.onKeyDown(e) || evaluateKeys(e, view)}
              onSelectionChange={completion.close}
              onKeyDown={onKeyDown}
              onBlur={(e) => {
                completion.close();
                const target = e.relatedTarget;
                inPanel.current = target instanceof Node && !!field.current?.view()?.dom.contains(target);
              }}
              onFocus={() => {
                setHistoryMenu(false);
                refreshHistory();
                // Selects all on focus, as the textarea did; not when it returns from the field's own Vim panel,
                // nor in Vim's Normal mode, where a selection would switch to Visual and `i` wouldn't type.
                const view = field.current?.view();
                if (!view || inPanel.current) return void (inPanel.current = false);
                // Vim's own check (`vimModeOf`): the mode attribute outlives Vim being turned off.
                const vimMode = view.dom.closest("[data-openidea-vim]")?.getAttribute("data-vim-mode");
                if (vimMode && vimMode !== "insert") return;
                view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
              }}
              ariaLabel={tx("Expression")}
              autoFocus
              placeholder={tx(
                paused ? "Expression to evaluate in the selected frame" : "Pause the program to evaluate",
              )}
            />
            {completion.popup}
            <IconButton
              className={styles.evalHistory}
              icon="chevron-down"
              title="History"
              size="small"
              aria-haspopup="menu"
              aria-expanded={historyMenu}
              onClick={() => {
                refreshHistory();
                setHistoryMenu((open) => !open);
              }}
            />
          </div>
          <Popup
            open={historyMenu}
            onClose={() => setHistoryMenu(false)}
            anchor={expressionRow}
            placement="bottom-start"
            matchWidth
            role="presentation"
            autoFocus={false}
            className={styles.evalHistoryPopup}
            style={font}
          >
            <MenuList
              aria-label={tx("Expression history")}
              iconColumn={false}
              onDone={() => setHistoryMenu(false)}
              items={
                history.length
                  ? history
                      .slice(0, 20)
                      .map((h) => ({ label: h.replace(/\s+/g, " "), verbatim: true, run: () => recall(h) }))
                  : [{ label: "No history", disabled: true }]
              }
            />
          </Popup>
        </div>
        <section className={styles.evalResult} aria-labelledby={resultTitleId}>
          <span id={resultTitleId} className={styles.label}>
            <T>Result</T>
          </span>
          <div className={styles.evalResultContent}>
            {outdated && (
              <div className={styles.evalHint} role="status">
                <T>This result is from an earlier stop, another frame or another session.</T>{" "}
                {paused ? tx("Press Enter to evaluate") : tx("Evaluation is available while the program is suspended")}
              </div>
            )}
            {ambiguous && !outdated && (
              <div className={styles.evalImport} role="group" aria-label={tx("Class to import")}>
                <span className={styles.label}>{tx`Choose the class to import for ${className}:`}</span>
                {ambiguous.candidates.map((c) => (
                  <Button
                    key={c}
                    variant="ghost"
                    size="small"
                    onClick={() => {
                      if (session) rememberImport(session.id, c);
                      void run();
                    }}
                  >
                    {c}
                  </Button>
                ))}
              </div>
            )}
            {result ? (
              <VariablesView
                roots={shown}
                generation={generation}
                session={outdated ? null : (session?.id ?? null)}
                aria-label="Evaluation result"
              />
            ) : (
              <div className={styles.evalHint}>
                {paused ? tx("Press Enter to evaluate") : tx("Evaluation is available while the program is suspended")}
              </div>
            )}
          </div>
        </section>
      </div>
    </Dialog>
  );
}

// --- debug configuration chooser -----------------------------------------------

function ConfigChooser() {
  const state = useOverlays((s) => s.chooser);
  const close = () => useOverlays.setState({ chooser: null });
  const pick = (c: RunConfig) => {
    close();
    // Through Run (before-launch tasks, run-target checks) when it is loaded.
    void executeAction(getAction("run.debugConfig") ? "run.debugConfig" : "debug.startConfig", c);
  };
  return (
    <Dialog
      open={!!state}
      onClose={close}
      title="Debug"
      width={420}
      position="top"
      aria-label="Choose configuration to debug"
    >
      <List
        items={state?.configs ?? []}
        getKey={(c) => c.id}
        defaultActiveIndex={0}
        onActivate={(c) => pick(c)}
        aria-label="Debuggable configurations"
        className={styles.chooser}
        renderItem={(c) => (
          <div className={styles.chooserRow}>
            <Icon name="debug" size={14} />
            <span className={styles.bpName}>{c.name}</span>
            <span className={styles.bpDir}>{c.debugAdapter}</span>
          </div>
        )}
      />
    </Dialog>
  );
}

// --- Attach to Process ------------------------------------------------------------

function AttachPopup() {
  const mode = useOverlays((s) => s.attach?.mode ?? (s.attach ? "all" : null));
  if (mode === "cocos-game-view") return <GameViewPicker />;
  return mode ? <AttachPicker key={mode} /> : null;
}

function currentBrowserPopup(popup: AttachPopupState) {
  const { project } = useProject.getState();
  return (
    useOverlays.getState().attach === popup &&
    popup.mode === "cocos" &&
    popup.session === projectSession() &&
    canAttachCocos() &&
    popup.projectRoot === project?.root &&
    popup.editorVersion === project?.cocos?.editorVersion
  );
}

function AttachPicker() {
  const state = useOverlays((s) => s.attach);
  const root = useProject((s) => s.project?.root ?? null);
  const creator = state?.mode === "cocos";
  const [filter, setFilter] = useState("");
  const [active, setActive] = useState(0);
  const [installing, setInstalling] = useState(false);
  const [portText, setPortText] = useState(() => state?.previewPort?.toString() ?? "");
  const previewPort = portText === "" ? undefined : Number(portText);
  const invalidPort =
    previewPort !== undefined && (!/^\d{1,5}$/.test(portText) || previewPort < 1 || previewPort > 65535);
  const portChanged = invalidPort || previewPort !== state?.previewPort;
  const gridId = useId();
  useEffect(() => {
    if (!creator) return;
    const invalidate = () => {
      const popup = useOverlays.getState().attach;
      if (popup?.mode === "cocos" && !currentBrowserPopup(popup)) useOverlays.setState({ attach: null });
    };
    const stopProject = useProject.subscribe(invalidate);
    const stopRemote = useRemote.subscribe(invalidate);
    invalidate();
    return () => {
      stopProject();
      stopRemote();
    };
  }, [creator]);
  const rows = useMemo(() => attachRows(state?.processes ?? [], filter), [state?.processes, filter]);
  const firstItem = rows.findIndex((r) => r.kind === "process");
  const activeIndex = rows[active]?.kind === "process" ? active : firstItem;
  const selected = portChanged ? undefined : rows[activeIndex];
  if (!state) return null;
  const refresh = () => {
    if (invalidPort || state.processes === null || installing || useOverlays.getState().attach !== state) return;
    setActive(0);
    if (portChanged) setFilter("");
    void openAttachPopup(state.mode, state.runConfig, previewPort);
  };
  const close = () => {
    if (useOverlays.getState().attach === state) useOverlays.setState({ attach: null });
  };
  const attach = async (p: AttachableProcess) => {
    if (portChanged || useOverlays.getState().attach !== state || !state.processes?.includes(p)) return;
    if (!root || (state.projectRoot !== undefined && state.projectRoot !== root)) return close();
    if (creator !== (p.kind === "cocos") || (creator && !currentBrowserPopup(state))) return close();
    let pending = creator ? { ...state, processes: null, error: null } : null;
    useOverlays.setState({ attach: pending });
    try {
      const config = await attachConfig(p, root);
      if (pending) {
        // Browser selection can itself be asynchronous. Verify the preview immediately before starting.
        if (!currentBrowserPopup(pending)) return;
        const matches = await recheckBrowserPreview(p, pending.previewPort);
        if (!currentBrowserPopup(pending)) return;
        if (!matches) throw new Error(tx("The browser preview changed. Refresh and select the current preview."));
        pending = null;
        useOverlays.setState({ attach: null });
      }
      const options = { runConfig: state.runConfig, ...(creator && { reselect: reselectCocosTarget(state) }) };
      if (isCreatorLaunch(p)) await startBrowserSession(config, options);
      else await startSession(config, { ...options, rerunnable: false });
    } catch (e) {
      if (pending) {
        if (currentBrowserPopup(pending)) {
          useOverlays.setState({ attach: { ...pending, processes: [], error: errorText(e) } });
        }
        return;
      }
      notifications().notify({
        group: "run",
        level: "error",
        key: "debug.attach",
        title: p.pid ? `Cannot attach to ${p.name} (${p.pid})` : `Cannot start ${p.name}`,
        body: errorText(e),
      });
    }
  };
  const move = (dir: 1 | -1) => {
    for (let i = activeIndex + dir; i >= 0 && i < rows.length; i += dir) {
      if (rows[i]!.kind === "process") {
        setActive(i);
        return;
      }
    }
  };
  return (
    <Dialog
      open
      onClose={close}
      title={
        state.mode === "unity"
          ? "Attach to Unity Process"
          : state.mode === "cocos"
            ? creatorDebug.attachPicker.title
            : "Attach to Process"
      }
      width={780}
      minWidth={360}
      minHeight={300}
      resizable="both"
      dismissOnBackdrop
      closeOnDeactivate
      className={styles.attachDialog}
      aria-label={
        state.mode === "unity"
          ? "Attach to Unity Process"
          : state.mode === "cocos"
            ? creatorDebug.attachPicker.title
            : "Attach to process"
      }
      buttons={[
        {
          label: "Refresh",
          role: "extra",
          disabled: state.processes === null || installing || invalidPort,
          onClick: refresh,
        },
        { label: "Cancel", role: "cancel", onClick: close },
        {
          label: selected?.kind === "process" && isCreatorLaunch(selected.process) ? "Launch" : "Attach",
          role: "default",
          disabled: selected?.kind !== "process" || installing,
          onClick: () => {
            if (selected?.kind === "process") void attach(selected.process);
          },
        },
      ]}
    >
      <div className={styles.attachContent}>
        {state.mode === "unity" && (
          <p>
            <T>
              Open the project in Unity Editor, enable Editor Attaching and switch to Debug Mode. Select its process
              below. Stopping debugging disconnects without closing Unity.
            </T>
          </p>
        )}
        {state.mode === "cocos" && (
          <>
            <p>
              <T>{creatorDebug.attachPicker.hint}</T>
            </p>
            <div className={styles.creatorPort}>
              <label>
                <T>{creatorDebug.attachPicker.portLabel}</T>
                <Input
                  value={portText}
                  disabled={state.processes === null}
                  inputMode="numeric"
                  placeholder="Automatic"
                  invalid={invalidPort}
                  onChange={(event) => setPortText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    event.stopPropagation();
                    refresh();
                  }}
                />
              </label>
              {invalidPort && (
                <span role="alert">
                  <T>Enter a port between 1 and 65535.</T>
                </span>
              )}
            </div>
          </>
        )}
        <Input
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              move(e.key === "ArrowDown" ? 1 : -1);
            } else if (e.key === "Enter") {
              e.preventDefault();
              const row = rows[activeIndex];
              if (row?.kind === "process") void attach(row.process);
            }
          }}
          placeholder="Filter by name, PID or command line"
          data-autofocus=""
          aria-label="Filter processes"
          aria-controls={state.processes !== null && !state.error ? gridId : undefined}
        />
        {state.processes == null ? (
          <div className={styles.empty}>
            <T>Loading processes…</T>
          </div>
        ) : state.error ? (
          <div className={styles.empty}>
            <div role="alert">{state.error}</div>
            {state.installTool && (
              <Button
                disabled={installing}
                onClick={() => {
                  setInstalling(true);
                  void installAttachAdapter().finally(() => setInstalling(false));
                }}
              >
                {installing ? "Installing…" : "Install Unity Debugger"}
              </Button>
            )}
          </div>
        ) : (
          <div
            id={gridId}
            className={styles.attachGrid}
            inert={portChanged}
            role="grid"
            aria-label={tx("Processes")}
            aria-rowcount={rows.filter((r) => r.kind === "process").length + 1}
          >
            <div role="rowgroup">
              <div className={styles.attachHeader} role="row" aria-rowindex={1}>
                <span role="columnheader">{state.mode === "cocos" ? <T>Project</T> : <T>Executable</T>}</span>
                <span role="columnheader" className={styles.attachPid}>
                  <T>PID</T>
                </span>
                <span role="columnheader">
                  {state.mode === "cocos" ? <T>{creatorDebug.attachPicker.previewLabel}</T> : <T>Command line</T>}
                </span>
              </div>
            </div>
            <List<AttachRow>
              items={rows}
              getKey={(r) => r.key}
              isSection={(r) => r.kind === "group"}
              renderSection={(r) =>
                r.kind === "group" ? (
                  <div className={styles.exceptionAdapter}>
                    {r.label} · {r.count}
                  </div>
                ) : null
              }
              activeIndex={activeIndex}
              onActiveChange={setActive}
              onActivate={(r) => r.kind === "process" && void attach(r.process)}
              focusable={false}
              tableBody={{ headerRows: 1 }}
              className={styles.attachList}
              empty={
                <div className={styles.empty}>
                  {filter
                    ? tx`No attachable processes match the filter.`
                    : state.mode === "unity"
                      ? tx`No Unity Editor processes found. Open Unity Editor, then refresh.`
                      : state.mode === "cocos"
                        ? tx(creatorDebug.attachPicker.empty)
                        : tx`No attachable processes.`}
                </div>
              }
              renderItem={(r) => {
                if (r.kind !== "process") return null;
                const { name, pid, commandLine, port } = r.process;
                const cocos = isCocosProcess(r.process) ? r.process.cocos : undefined;
                const endpoint = port == null ? null : attachDetail(r.process);
                const detail = cocos?.url ?? commandLine;
                return (
                  <div className={styles.attachRow} role="presentation">
                    <span className={styles.attachCell} role="gridcell" title={cocos?.webRoot ?? name}>
                      {cocos ? basename(cocos.webRoot) || cocos.webRoot : name}
                    </span>
                    <span className={styles.attachPid} role="gridcell">
                      {pid || r.process.kind !== "cocos" ? pid : "—"}
                    </span>
                    <span className={styles.attachCommand} role="gridcell">
                      <span className={styles.attachCell} title={detail}>
                        {detail}
                      </span>
                      {endpoint && (
                        <span className={styles.attachEndpoint} title={endpoint}>
                          <span className={styles.attachFullAddress}>{endpoint}</span>
                          <span className={styles.attachPort}>
                            {cocos ? `${creatorDebug.attachPicker.protocol} ${port}` : `:${port}`}
                          </span>
                        </span>
                      )}
                    </span>
                  </div>
                );
              }}
            />
          </div>
        )}
      </div>
    </Dialog>
  );
}

// --- Smart Step Into -------------------------------------------------------------

function SmartStepChooser() {
  const all = useOverlays((s) => s.smartStep);
  const state = all?.inline ? null : all;
  const anchor = useMemo(() => (state ? smartStepAnchor() : "center"), [state]);
  const rowHeight = useRowHeight();
  if (!state) return null;

  return (
    <Popup
      open
      anchor={anchor}
      placement="top-start"
      onClose={cancelSmartStep}
      trapFocus
      className={styles.stepPopup}
      aria-label={tx("Smart Step Into")}
    >
      <div className={styles.stepHeading}>
        <T>Step Into</T>
      </div>
      <div className={styles.stepTargets} style={{ height: Math.min(state.targets.length, 8) * rowHeight }}>
        <List
          items={state.targets}
          getKey={(t) => String(t.id)}
          rowHeight={rowHeight}
          autoFocus
          hoverSelects
          onActivate={(t) => chooseStepTarget(t.id)}
          aria-label={tx("Calls on the current line")}
          className={styles.stepList}
          renderItem={(t) => (
            <>
              <Icon name="method" size={16} />
              <span className={styles.stepLabel} title={t.label}>
                {t.label}
              </span>
            </>
          )}
        />
      </div>
    </Popup>
  );
}
