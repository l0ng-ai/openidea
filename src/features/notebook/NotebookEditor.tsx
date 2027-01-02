import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { flushSync } from "react-dom";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { NotebookCell, NotebookCellDoc } from "@/bindings";
import { focusedCellEditor } from "@/editor/api";
import { setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { useMarkdownPreviewFontSize } from "@/platform/languageSettings";
import {
  Button,
  copyMenuFor,
  Dialog,
  EmptyState,
  IconButton,
  Select,
  selectableText,
  showContextMenu,
  Spinner,
  textFieldMenuFor,
  type SelectOption,
} from "@/ui";
import { setEditorOutline, useEditorTabId, type EditorInput, type EditorOutlineNode } from "@/workbench/contributions";
import { CELL_CLIPBOARD_MENU, cellClipboardKey, outputContextMenuFor } from "./cellClipboard";
import { CellEditor } from "./CellEditor";
import { CellTiming } from "./CellTiming";
import { debugCell } from "./debugCell";
import { CONNECT, connectJupyterServer, REMOVE, remoteKernel, removeJupyterServer } from "./jupyterServer";
import { CellOutputs, MarkdownCell } from "./OutputView";
import { trackNotebookFocus } from "./runCell";
import { SPLIT_MERGE_MENU } from "./splitMerge";
import { notebookSession, type CellReveal, type NotebookSession, type NotebookView } from "./session";
import styles from "./Notebook.module.css";

export interface OutlineLabelEntry {
  source: string;
  cellType: string;
  /** Non-blank label; null when blank so the index/locale fallback is built fresh each time. */
  label: string | null;
}

/** Structure outline of a notebook: one row per cell, named by its first heading or line. */
export function outlineLabelOf(cell: NotebookCell, index: number, cache: Map<string, OutlineLabelEntry>): string {
  let entry = cache.get(cell.id);
  if (!entry || entry.source !== cell.source || entry.cellType !== cell.cellType) {
    const line = cell.source.match(/^\s*\S.*$/m)?.[0].trim();
    let label: string | null = null;
    if (line) {
      const heading = cell.cellType === "markdown" ? /^#{1,6}\s+(.+)$/.exec(line)?.[1] : undefined;
      const text = heading ?? line;
      label = text.length > 80 ? `${text.slice(0, 80)}…` : text;
    }
    entry = { source: cell.source, cellType: cell.cellType, label };
    cache.set(cell.id, entry);
  }
  return entry.label ?? `${tx("Cell")} ${index + 1}`;
}

function notebookOutlineNodes(
  cells: readonly NotebookCell[],
  cache: Map<string, OutlineLabelEntry>,
): EditorOutlineNode[] {
  return cells.map((cell, index) => ({ id: cell.id, label: outlineLabelOf(cell, index, cache), children: [] }));
}

export function NotebookEditor({ input }: { input: EditorInput }) {
  if (!input.path) return <EmptyState title="Notebook path is missing" />;
  return <NotebookDocument key={input.path} session={notebookSession(input.path)} />;
}

function NotebookDocument({ session }: { session: NotebookSession }) {
  const tabId = useEditorTabId();
  const state = useSyncExternalStore(session.subscribe, session.getState);
  const root = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const publishedOutline = useRef<string | null>(null);
  const outlineLabels = useRef<Map<string, OutlineLabelEntry>>(new Map());
  const [selected, select] = useState<string | null>(session.selectedCell);
  const [view] = useState<NotebookView>(() => ({}));
  // A notebook shown again keeps the cell selected since its last reveal.
  const [revealedBefore] = useState(session.revealed);
  const [reloadOpen, setReloadOpen] = useState(false);
  // Fold state lives in the session (it outlives scrolled-away cells); this re-renders on a change.
  const [, refold] = useReducer((n: number) => n + 1, 0);
  const toggle = (folds: Set<string>, id: string) => {
    if (!folds.delete(id)) folds.add(id);
    refold();
  };
  const foldAll = (folded: boolean) => {
    for (const cell of session.cells()) {
      if (folded) session.collapsedCells.add(cell.id);
      else session.collapsedCells.delete(cell.id);
    }
    refold();
  };
  const cells = session.cells();
  const outlineKey = tabId
    ? JSON.stringify(cells.map((cell, index) => [cell.id, outlineLabelOf(cell, index, outlineLabels.current)]))
    : "";
  const active = cells.find((cell) => cell.id === selected) ?? cells.find((cell) => cell.cellType === "code");
  const invoke = useCallback(
    (work: Promise<unknown>) => {
      void work.catch((error) => session.report(error));
    },
    [session],
  );
  const choose = (id: string) => {
    session.selectedCell = id;
    select(id);
  };
  const edit = (cell: NotebookCell) => {
    if (cell.cellType !== "code" && cell.cellType !== "markdown") return;
    // A cell editor that mounts with the request loses the focus again to StrictMode's second mount.
    flushSync(() => {
      if (session.collapsedCells.delete(cell.id)) refold();
      if (cell.cellType === "markdown") session.setMarkdownEditing(cell.id, true);
    });
    session.reveal(cell.id, undefined, "auto", { view });
  };
  const virtualizer = useVirtualizer({
    count: cells.length,
    getScrollElement: () => scroll.current,
    getItemKey: (index) => cells[index]!.id,
    estimateSize: () => 220,
    overscan: 3,
    initialOffset: session.scrollTop,
    initialMeasurementsCache: session.measurements,
  });
  useLayoutEffect(
    () => () => {
      session.measurements = virtualizer.takeSnapshot();
    },
    [session, virtualizer],
  );
  useEffect(() => {
    invoke(session.load());
  }, [session, invoke]);
  useLayoutEffect(() => (root.current ? trackNotebookFocus(root.current, session, view) : undefined), [session, view]);
  useEffect(() => {
    if (!tabId || publishedOutline.current === outlineKey) return;
    publishedOutline.current = outlineKey;
    setEditorOutline(tabId, {
      nodes: notebookOutlineNodes(session.cells(), outlineLabels.current),
      navigate: (id, focus = true) => session.reveal(id, undefined, "start", { target: "cell", view, focus }),
    });
  }, [tabId, outlineKey, session, view]);
  useEffect(() => {
    if (!tabId) return;
    return () => {
      publishedOutline.current = null;
      setEditorOutline(tabId, null);
    };
  }, [tabId]);
  const reveal = state.reveal && (state.reveal.view ?? view) === view ? state.reveal : null;
  useEffect(() => {
    if (!reveal || reveal.seq <= revealedBefore) return;
    const index = session.cells().findIndex((cell) => cell.id === reveal.cell);
    if (index < 0) return;
    session.selectedCell = reveal.cell;
    select(reveal.cell);
    virtualizer.scrollToIndex(index, { align: reveal.align ?? "start" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per request; the virtualizer is a new object each render
  }, [reveal, session]);
  const empty = !!state.snapshot && !cells.length;
  useLayoutEffect(() => {
    // The last cell went with the keyboard focus: the keys for Paste and Undo still have to work.
    if (empty && document.activeElement === document.body) root.current?.focus();
  }, [empty]);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const history = (event: InputEvent) => {
      if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      invoke(event.inputType === "historyUndo" ? session.undo(view) : session.redo(view));
    };
    element.addEventListener("beforeinput", history, true);
    return () => element.removeEventListener("beforeinput", history, true);
  }, [session, view, invoke]);

  // Markdown cells follow the Markdown preview size, code cells and outputs the editor font, not the UI font.
  const markdownFontSize = useMarkdownPreviewFontSize();
  const fontVars = { "--markdown-preview-font-size": `${markdownFontSize}px` } as CSSProperties;
  const disabled = state.frozen || !state.snapshot;
  const historyDisabled = disabled || state.running;
  const options: SelectOption[] = state.environments.map((sdk) => ({
    value: sdk.path,
    verbatim: true,
    verbatimDetail: true,
    label: sdk.name,
    detail: sdk.path,
  }));
  for (const server of state.servers) {
    options.push({ value: server.url, label: server.url, verbatim: true, section: true });
    for (const kernel of server.kernels)
      options.push({
        value: remoteKernel(server.url, kernel.name),
        verbatim: true,
        verbatimDetail: true,
        label: kernel.displayName,
        detail: server.url,
      });
  }
  options.push({ value: CONNECT, label: "Connect to Jupyter Server…" });
  if (state.servers.length) options.push({ value: REMOVE, label: "Remove Jupyter Server…" });
  if (state.python && !options.some((option) => option.value === state.python))
    options.unshift({
      value: state.python,
      label: state.python,
      verbatim: true,
      detail: state.python,
      verbatimDetail: true,
    });
  return (
    <div
      ref={root}
      className={styles.root}
      style={fontVars}
      tabIndex={-1}
      onKeyDownCapture={(event) => {
        if (event.nativeEvent.isComposing || event.defaultPrevented) return;
        if (event.metaKey || event.ctrlKey) {
          const key = event.key.toLowerCase();
          if (key === "s") {
            event.preventDefault();
            event.stopPropagation();
            invoke(session.save());
          }
          if (key === "z" || key === "y") {
            event.preventDefault();
            event.stopPropagation();
            invoke(event.shiftKey || key === "y" ? session.redo(view) : session.undo(view));
          }
        }
      }}
      onKeyDown={(event) => {
        if (empty) cellClipboardKey(event);
      }}
    >
      <div className={styles.toolbar} role="toolbar" aria-label={tx("Notebook toolbar")}>
        <Button
          size="small"
          variant="primary"
          icon="run"
          disabled={disabled || state.running || active?.cellType !== "code"}
          onClick={() => active && invoke(session.execute([active.id]))}
        >
          Run Cell
        </Button>
        <Button
          size="small"
          icon="debug"
          disabled={disabled || state.running || active?.cellType !== "code"}
          onClick={() => active && invoke(debugCell(session, active.id))}
        >
          Debug Cell
        </Button>
        <Button
          size="small"
          icon="run"
          disabled={disabled || state.running || !cells.some((cell) => cell.cellType === "code")}
          onClick={() => invoke(session.execute())}
        >
          Run All
        </Button>
        <IconButton
          icon="stop"
          title="Interrupt Kernel"
          disabled={disabled || !state.running}
          onClick={() => invoke(session.interrupt())}
        />
        <IconButton
          icon="refresh"
          title="Restart Kernel"
          disabled={disabled}
          onClick={() => invoke(session.restart())}
        />
        <span className={styles.separator} />
        <Select
          className={styles.interpreter}
          aria-label={tx("Notebook Python interpreter")}
          placeholder="Select Python interpreter"
          value={state.python}
          options={options}
          disabled={disabled || state.running}
          onChange={(value) =>
            value === CONNECT
              ? connectJupyterServer(session)
              : value === REMOVE
                ? void removeJupyterServer()
                : session.selectPython(value)
          }
        />
        <IconButton
          icon="refresh"
          title="Refresh Python interpreters"
          disabled={disabled || state.running}
          onClick={() => invoke(session.detectEnvironments(true))}
        />
        <span className={styles.kernel} role="status" title={state.error ?? undefined}>
          {state.running && <Spinner size={12} />}
          {tx(state.running ? "busy" : state.kernel)}
        </span>
        <span className={styles.spacer} />
        <IconButton
          icon="collapse-all"
          title="Collapse All Cells"
          disabled={!cells.length}
          onClick={() => foldAll(true)}
        />
        <IconButton
          icon="expand-all"
          title="Expand All Cells"
          disabled={!cells.length}
          onClick={() => foldAll(false)}
        />
        <span className={styles.separator} />
        <IconButton
          icon="undo"
          title="Undo"
          disabled={historyDisabled || (!state.snapshot?.canUndo && !state.pending)}
          onClick={() => invoke(session.undo(view))}
        />
        <IconButton
          icon="redo"
          title="Redo"
          disabled={historyDisabled || !state.snapshot?.canRedo}
          onClick={() => invoke(session.redo(view))}
        />
        <IconButton icon="save" title="Save" disabled={disabled} onClick={() => invoke(session.save())} />
        <IconButton
          icon="refresh"
          title="Reload Notebook from Disk"
          disabled={disabled}
          onClick={() => setReloadOpen(true)}
        />
      </div>
      {state.error && (
        <div role="alert" className={styles.error}>
          <div className={styles.errorMessage}>
            {state.error}
            {/ipykernel/i.test(state.error) && (
              <span className={styles.kernelHelp}>
                {tx(
                  "Install ipykernel in the selected Python environment, then restart the kernel. No packages are installed automatically.",
                )}
              </span>
            )}
            {state.pending > 0 && (
              <details>
                <summary>{tx("Uncommitted source edits")}</summary>
                {session.pendingSources().map(({ cell, source }) => (
                  <pre key={cell} className={selectableText}>
                    {source}
                  </pre>
                ))}
              </details>
            )}
          </div>
          {state.pending > 0 && (
            <Button size="small" onClick={() => invoke(session.flush())}>
              Retry Pending Edits
            </Button>
          )}
          {!state.snapshot && (
            <Button size="small" onClick={() => invoke(session.load())}>
              Retry
            </Button>
          )}
        </div>
      )}
      {state.loading && !state.snapshot ? (
        <EmptyState title="Loading notebook…">
          <Spinner />
        </EmptyState>
      ) : !state.snapshot ? (
        <EmptyState title="Notebook unavailable">
          {tx("Notebook editing and execution require the desktop app.")}
        </EmptyState>
      ) : (
        <div
          ref={scroll}
          className={styles.scroll}
          onScroll={(event) => {
            session.scrollTop = event.currentTarget.scrollTop;
          }}
        >
          {cells.length === 0 ? (
            <EmptyState
              title="This notebook has no cells"
              actions={
                <Button
                  icon="plus"
                  disabled={disabled}
                  onClick={() => session.edit({ type: "insertCell", after: null, cellType: "code" })}
                >
                  Add Code Cell
                </Button>
              }
            />
          ) : (
            <div className={styles.cellList} style={{ height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map((item) => {
                const cell = cells[item.index]!;
                return (
                  <div
                    key={cell.id}
                    ref={virtualizer.measureElement}
                    data-index={item.index}
                    className={styles.virtualCell}
                    style={{ transform: `translateY(${item.start}px)` }}
                  >
                    <NotebookCellView
                      session={session}
                      cell={cell}
                      index={item.index}
                      cells={cells}
                      selected={active?.id === cell.id}
                      frozen={disabled}
                      running={state.running}
                      since={state.executing?.cell === cell.id ? state.executing.since : null}
                      queued={state.queued.has(cell.id)}
                      doc={state.cellDocs.get(cell.id)}
                      reveal={reveal?.cell === cell.id ? reveal : null}
                      collapsed={session.collapsedCells.has(cell.id)}
                      outputsHidden={session.hiddenOutputs.has(cell.id)}
                      onEdit={() => edit(cell)}
                      onSelect={() => choose(cell.id)}
                      onToggleCollapsed={() => toggle(session.collapsedCells, cell.id)}
                      onToggleOutputs={() => toggle(session.hiddenOutputs, cell.id)}
                    />
                  </div>
                );
              })}
            </div>
          )}
          <div className={styles.addBar}>
            <Button
              size="small"
              icon="plus"
              disabled={disabled || state.running}
              onClick={() => session.edit({ type: "insertCell", after: cells.at(-1)?.id ?? null, cellType: "code" })}
            >
              Add Code Cell
            </Button>
            <Button
              size="small"
              icon="plus"
              disabled={disabled || state.running}
              onClick={() =>
                session.edit({ type: "insertCell", after: cells.at(-1)?.id ?? null, cellType: "markdown" })
              }
            >
              Add Markdown Cell
            </Button>
          </div>
        </div>
      )}
      <Dialog
        open={reloadOpen}
        onClose={() => setReloadOpen(false)}
        title={tx("Reload Notebook from Disk")}
        icon="warning"
        buttons={[
          { label: "Cancel", role: "cancel" },
          {
            label: "Discard Changes and Reload",
            role: "default",
            onClick: () => {
              setReloadOpen(false);
              invoke(session.discard().finally(() => session.cancelClose()));
            },
          },
        ]}
      >
        {tx("Discard all unsaved notebook changes and stop execution? This cannot be undone.")}
      </Dialog>
    </div>
  );
}

function NotebookCellView({
  session,
  cell,
  index,
  cells,
  selected,
  frozen,
  running,
  since,
  queued,
  doc,
  reveal,
  collapsed,
  outputsHidden,
  onEdit,
  onSelect,
  onToggleCollapsed,
  onToggleOutputs,
}: {
  session: NotebookSession;
  cell: NotebookCell;
  index: number;
  cells: NotebookCell[];
  selected: boolean;
  frozen: boolean;
  running: boolean;
  /** When this cell started running, if it is the one running. */
  since: number | null;
  queued: boolean;
  doc?: NotebookCellDoc;
  reveal: CellReveal | null;
  collapsed: boolean;
  outputsHidden: boolean;
  /** Puts the caret in the cell's text, showing it first. */
  onEdit: () => void;
  onSelect: () => void;
  onToggleCollapsed: () => void;
  onToggleOutputs: () => void;
}) {
  const section = useRef<HTMLElement>(null);
  const editing = session.markdownEditing.has(cell.id);
  const known = cell.cellType === "code" || cell.cellType === "markdown";
  const structuralDisabled = frozen || running;
  useLayoutEffect(() => {
    if (reveal?.target !== "cell" || !session.takeReveal(reveal)) return;
    if (reveal.focus === false) return;
    section.current?.focus({ preventScroll: true });
    // A cell editor removed while it has focus (rendered Markdown) never reports losing it.
    if (!focusedCellEditor()) {
      setContext("textEditorActive", false);
      setContext("editorTextFocus", false);
    }
  }, [reveal, session]);
  return (
    <section
      ref={section}
      className={`${styles.cell} ${selected ? styles.selected : ""}`}
      tabIndex={-1}
      onFocusCapture={onSelect}
      onClick={onSelect}
      onContextMenu={(event) => {
        const target = event.target as HTMLElement;
        // A gutter breakpoint opens its own popover; React also nests the cell type's popup here.
        if (event.defaultPrevented || !event.currentTarget.contains(target)) return;
        event.preventDefault();
        onSelect();
        const editor = target.closest<HTMLElement>(".cm-editor");
        const view = editor && EditorView.findFromDOM(editor);
        // Its focus event comes only after the menu has taken the focus.
        if (view) session.addView(cell.id, view, true);
        // Outside the selection a right-click moves the caret, as in the editor.
        const pos = view?.posAtCoords({ x: event.clientX, y: event.clientY }) ?? null;
        if (view && pos !== null && !view.state.selection.ranges.some((r) => r.from <= pos && pos <= r.to))
          view.dispatch({ selection: EditorSelection.cursor(pos) });
        const text = copyMenuFor(target) ?? textFieldMenuFor(target);
        const output = outputContextMenuFor(target, cell.outputs);
        showContextMenu(event, [
          ...(text ? [...text, { kind: "separator" as const }] : []),
          ...(output ? [...output, { kind: "separator" as const }] : []),
          ...CELL_CLIPBOARD_MENU,
          { kind: "separator" },
          ...SPLIT_MERGE_MENU,
        ]);
      }}
      onKeyDown={(event) => {
        if (cellClipboardKey(event)) return;
        if (event.key !== "Enter" || event.target !== event.currentTarget || frozen) return;
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        event.preventDefault();
        onEdit();
      }}
      aria-label={`${tx("Cell")} ${index + 1}: ${cell.cellType}`}
    >
      <div className={styles.cellToolbar}>
        <IconButton
          icon={collapsed ? "chevron-right" : "chevron-down"}
          size="small"
          title={collapsed ? "Expand Cell" : "Collapse Cell"}
          aria-expanded={!collapsed}
          onClick={onToggleCollapsed}
        />
        <span className={styles.executionCount}>
          {cell.cellType === "code" ? `[${cell.executionCount ?? " "}]` : `${index + 1}`}
        </span>
        <Select
          aria-label={tx("Cell type")}
          variant="ghost"
          value={cell.cellType}
          disabled={structuralDisabled || (!known && cell.cellType !== "raw")}
          options={[
            { value: "code", label: "Code" },
            { value: "markdown", label: "Markdown" },
            { value: "raw", label: "Raw" },
            ...(!["code", "markdown", "raw"].includes(cell.cellType)
              ? [{ value: cell.cellType, label: cell.cellType }]
              : []),
          ]}
          onChange={(value) => session.edit({ type: "setCellType", cell: cell.id, cellType: value })}
        />
        {cell.cellType === "code" && (
          <IconButton
            icon="run"
            size="small"
            title="Run Cell"
            disabled={frozen || running}
            onClick={() => {
              void session.execute([cell.id]).catch((error) => session.report(error));
            }}
          />
        )}
        {cell.cellType === "code" && (
          <IconButton
            icon="debug"
            size="small"
            title="Debug Cell"
            disabled={frozen || running}
            onClick={() => {
              void debugCell(session, cell.id).catch((error) => session.report(error));
            }}
          />
        )}
        {cell.cellType === "markdown" && (
          <IconButton
            icon={editing ? "eye" : "edit"}
            size="small"
            title={editing ? "Preview Markdown" : "Edit Markdown"}
            disabled={frozen}
            onClick={() => session.setMarkdownEditing(cell.id, !editing)}
          />
        )}
        {cell.cellType === "code" && cell.outputs.length > 0 && !collapsed && (
          <IconButton
            icon={outputsHidden ? "eye" : "hide"}
            size="small"
            title={outputsHidden ? "Show Output" : "Hide Output"}
            onClick={onToggleOutputs}
          />
        )}
        <span className={styles.spacer} />
        <IconButton
          icon="arrow-up"
          size="small"
          title="Move Cell Up"
          disabled={structuralDisabled || index === 0}
          onClick={() => session.edit({ type: "moveCell", cell: cell.id, before: cells[index - 1]!.id })}
        />
        <IconButton
          icon="arrow-down"
          size="small"
          title="Move Cell Down"
          disabled={structuralDisabled || index === cells.length - 1}
          onClick={() => session.edit({ type: "moveCell", cell: cell.id, before: cells[index + 2]?.id ?? null })}
        />
        <IconButton
          icon="plus"
          size="small"
          title="Insert Code Cell Below"
          disabled={structuralDisabled}
          onClick={() => session.edit({ type: "insertCell", after: cell.id, cellType: "code" })}
        />
        <IconButton
          icon="trash"
          size="small"
          title="Delete Cell"
          disabled={structuralDisabled}
          onClick={() => session.edit({ type: "deleteCell", cell: cell.id })}
        />
      </div>
      {collapsed ? (
        <CollapsedCell cell={cell} onExpand={onToggleCollapsed} />
      ) : !known ? (
        <div className={styles.rawCell}>
          <p className={styles.notice}>{tx("Raw or unknown cell; original content is preserved read-only.")}</p>
          <pre>{cell.source}</pre>
        </div>
      ) : cell.cellType === "markdown" && !editing ? (
        <div
          onDoubleClick={() => {
            if (!frozen) session.setMarkdownEditing(cell.id, true);
          }}
        >
          {cell.source ? (
            <MarkdownCell source={cell.source} attachments={cell.attachments} path={session.path} />
          ) : (
            <Button variant="ghost" disabled={frozen} onClick={() => session.setMarkdownEditing(cell.id, true)}>
              Edit Markdown
            </Button>
          )}
        </div>
      ) : (
        <CellEditor
          session={session}
          id={cell.id}
          source={cell.source}
          type={cell.cellType}
          frozen={frozen}
          doc={doc}
          reveal={reveal?.target === "cell" ? null : reveal}
        />
      )}
      {cell.cellType === "code" && !collapsed && (
        <CellTiming cell={cell} since={since} queued={queued} reply={session.replies.get(cell.id)} />
      )}
      {collapsed || cell.cellType !== "code" ? null : outputsHidden && cell.outputs.length > 0 ? (
        <button type="button" className={styles.hiddenOutputs} onClick={onToggleOutputs}>
          {cell.outputs.length === 1 ? tx("1 output hidden") : tx`${cell.outputs.length} outputs hidden`}
        </button>
      ) : (
        <CellOutputs outputs={cell.outputs} />
      )}
      {cell.cellType === "code" && !collapsed && session.truncated.has(cell.id) && (
        <p className={styles.notice}>
          {tx(
            "Output truncated: this cell printed more than the notebook keeps. The kernel keeps running and its variables are intact.",
          )}
        </p>
      )}
    </section>
  );
}

/** What a folded cell shows: its first non-blank line (a Markdown heading without its marks) and its output count. */
export function collapsedSummary(cell: Pick<NotebookCell, "cellType" | "source" | "outputs">): {
  text: string;
  outputs: number;
} {
  const line =
    cell.source
      .split("\n")
      .find((l) => l.trim())
      ?.trim() ?? "";
  return {
    text: cell.cellType === "markdown" ? line.replace(/^#+\s*/, "") : line,
    outputs: cell.cellType === "code" ? cell.outputs.length : 0,
  };
}

/** A folded cell: its first line and what it hides. */
function CollapsedCell({ cell, onExpand }: { cell: NotebookCell; onExpand: () => void }) {
  const { text, outputs } = collapsedSummary(cell);
  return (
    <button
      type="button"
      className={`${styles.collapsedCell} ${cell.cellType === "markdown" ? styles.collapsedMarkdown : ""}`}
      onClick={onExpand}
    >
      <span className={styles.collapsedText}>{text || tx("Empty cell")}</span>
      {outputs > 0 && (
        <span className={styles.collapsedOutputs}>{outputs === 1 ? tx("1 output") : tx`${outputs} outputs`}</span>
      )}
    </button>
  );
}
