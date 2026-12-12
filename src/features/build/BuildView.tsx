/**
 * Build tool window (IDEA's Build view): the build → file → message tree on
 * the left, the raw console of the build on the right. Selecting a message
 * shows its full text on the right instead; Enter / double-click / F4 opens
 * its source (as IDEA: selection shows, navigation jumps).
 */
import { PopupDocument } from "@/ui/popupDocument";
import { copySelectionOnKeyDown } from "@/ui/selectableText";
import { useConsoleVirtualizer } from "@/ui/useConsoleVirtualizer";
import { hasPrimaryModifier } from "@/platform/keymap";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { basename, relativeDir, useProject } from "@/platform/project";
import {
  EmptyState,
  Icon,
  IconButton,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Spinner,
  Tree,
  fileIconName,
  type TreeHandle,
  type TreeRowState,
  T,
} from "@/ui";
import type { BuildMessage, Severity } from "@/platform/ipc";
import {
  ROOT_KEY,
  fileChildren,
  findNode,
  finishSummary,
  formatDuration,
  rootChildren,
  rootNode,
  type BuildNode,
  type BuildStatus,
  type ConsoleLine,
} from "./model";
import { findOutputLinks, type OutputLink } from "@/features/run/links";
import { openTarget, openUrl } from "@/features/run/navigate";
import { navigateToMessage, rerunBuild, selectBuildNode, useBuildRun } from "./store";
import styles from "./Build.module.css";
import { WidestColumns } from "@/platform/consoleColumns";
import { useConsoleFont } from "@/platform/consoleFont";
import { tx } from "@/platform/i18n";

const SEVERITY_ICON: Record<Severity, string> = { error: "error", warning: "warning", info: "info", hint: "info" };

function firstLocated(n: BuildNode): BuildMessage | undefined {
  if (n.kind === "message") return n.message;
  if (n.kind === "file") return n.messages[0];
  return undefined;
}

function StatusIcon({ status }: { status: BuildStatus }) {
  if (status === "running") return <Spinner size={14} label="Building" />;
  const name = status === "success" ? "success" : status === "failed" ? "error" : "warning";
  return <Icon name={name} size={14} className={styles[`status-${status}`]} />;
}

function rootDetail(status: BuildStatus, errors: number, warnings: number, message: string | null): string {
  if (status === "running") return message || "running…";
  if (status === "cancelled") return "cancelled";
  if (status === "success") return tx("Finished");
  const summary = finishSummary({ success: false, errors, warnings, durationMs: null });
  return summary.replace(/^Build failed:?\s*/, "") || "failed";
}

export function BuildHeaderActions() {
  const running = useBuildRun((s) => s.status === "running");
  return (
    <>
      <IconButton icon="rerun" size="small" title="Rebuild Last" onClick={() => void rerunBuild()} disabled={running} />
      <IconButton icon="stop" size="small" action="build.stop" disabled={!running} />
    </>
  );
}

function BuildTree() {
  const { title, status, message, messages, durationMs, selected } = useBuildRun();
  const root = useProject((s) => s.project?.root ?? "");
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const tree = useRef<TreeHandle>(null);
  const selection = useMemo(() => new Set(selected ? [selected] : []), [selected]);
  const roots = useMemo(() => (status ? [rootNode(title, status, messages)] : []), [title, status, messages]);
  const children = useMemo(() => rootChildren(messages), [messages]);
  const expanded = useMemo(() => {
    const keys = new Set<string>([ROOT_KEY]);
    for (const c of children) if (c.kind === "file") keys.add(c.key);
    for (const k of collapsed) keys.delete(k);
    return keys;
  }, [children, collapsed]);

  // A selection made by the store (the first error of a failed build) expands
  // its file, then is scrolled into view.
  const [shown, setShown] = useState(selected);
  if (shown !== selected) {
    setShown(selected);
    const file = selected?.split("\u0000")[0];
    if (file && file !== selected && collapsed.has(file)) {
      const next = new Set(collapsed);
      next.delete(file);
      setCollapsed(next);
    }
  }
  useEffect(() => {
    if (selected && tree.current?.leadKey() !== selected) tree.current?.reveal(selected);
  }, [selected, expanded]);

  const navigate = (n: BuildNode) => {
    const m = firstLocated(n);
    if (m) navigateToMessage(m, true);
  };

  const getChildren = useCallback(
    (n: BuildNode): BuildNode[] | undefined =>
      n.kind === "root" ? children : n.kind === "file" ? fileChildren(n) : undefined,
    [children],
  );

  const renderNode = (n: BuildNode, state: TreeRowState) => {
    if (n.kind === "root") {
      const detail = rootDetail(n.status, n.errors, n.warnings, message);
      const elapsed = n.status !== "running" && durationMs != null ? formatDuration(durationMs) : null;
      return (
        <span className={styles.row} title={[n.title, detail, elapsed].filter(Boolean).join(" ")}>
          <StatusIcon status={n.status} />
          <span className={styles.strong}>{n.title}</span>
          <span className={clsx(styles.muted, styles.rootDetail)}>{detail}</span>
          {elapsed && <span className={clsx(styles.muted, styles.duration)}>{elapsed}</span>}
        </span>
      );
    }
    if (n.kind === "file") {
      const directory = relativeDir(root, n.path);
      const errors = n.messages.filter((m) => m.severity === "error").length;
      const warnings = n.messages.filter((m) => m.severity === "warning").length;
      const counts = [
        errors && `${errors} error${errors === 1 ? "" : "s"}`,
        warnings && `${warnings} warning${warnings === 1 ? "" : "s"}`,
      ]
        .filter(Boolean)
        .join(", ");
      return (
        <span className={styles.row} title={n.path}>
          <Icon name={fileIconName(basename(n.path), n.path)} size={16} className={styles.fileIcon} />
          <span className={styles.fileLabel}>
            <span
              className={clsx(
                styles.strong,
                styles.fileName,
                errors > 0 && styles.fileError,
                state.selected && styles.selected,
              )}
            >
              {basename(n.path)}
            </span>
            {directory && <span className={clsx(styles.muted, styles.directory)}>{directory}</span>}
          </span>
          {counts && <span className={styles.muted}>{counts}</span>}
        </span>
      );
    }
    const m = n.message;
    const start = m.range?.start;
    return (
      <span className={styles.row} title={m.text}>
        <Icon name={SEVERITY_ICON[m.severity]} size={14} className={styles[`sev-${m.severity}`]} />
        <span className={styles.message}>{m.text.split("\n")[0]}</span>
        {start && (
          <span className={styles.position}>
            :{start.line + 1}:{start.col + 1}
          </span>
        )}
      </span>
    );
  };

  return (
    <div
      className={styles.treeHost}
      onKeyDown={(e) => {
        if (e.key !== "F4" || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !selected) return;
        const n = findNode(messages, selected);
        if (!n) return;
        e.preventDefault();
        e.stopPropagation();
        navigate(n);
      }}
    >
      <Tree<BuildNode>
        handleRef={tree}
        aria-label="Build"
        roots={roots}
        getKey={(n) => n.key}
        getLabel={(n) => (n.kind === "root" ? n.title : n.kind === "file" ? basename(n.path) : n.message.text)}
        getChildren={getChildren}
        isExpandable={(n) => n.kind !== "message"}
        expanded={expanded}
        onExpandedChange={(_next, node, isOpen) =>
          setCollapsed((prev) => {
            const s = new Set(prev);
            if (isOpen) s.delete(node.key);
            else s.add(node.key);
            return s;
          })
        }
        renderNode={renderNode}
        selected={selection}
        onActivate={navigate}
        onSelectionChange={(_sel, lead) => selectBuildNode(lead?.key ?? null)}
        multiSelect={false}
        empty={<EmptyState title="No build output" />}
      />
    </div>
  );
}

/**
 * One console line: file locations and URLs (compiler diagnostics, stack
 * frames) are links, resolved against the directory of the step that printed
 * the line (Maven reactor modules run in their own directory), then the
 * project root and a name search as in the run console.
 */
function ConsoleLineText({ line, root }: { line: ConsoleLine; root: string }) {
  const links = useMemo(() => (line.kind === "system" ? [] : findOutputLinks(line.text)), [line.text, line.kind]);
  const activate = (e: MouseEvent, link: OutputLink) => {
    e.preventDefault();
    if (e.currentTarget.ownerDocument.getSelection()?.toString()) return;
    if (link.kind === "url") void openUrl(link.url);
    else void openTarget(link.target, line.cwd ?? root);
  };
  if (!links.length) return <>{line.text}</>;
  const out: ReactNode[] = [];
  let pos = 0;
  for (const link of links) {
    if (link.start > pos) out.push(line.text.slice(pos, link.start));
    out.push(
      <a
        key={link.start}
        href={link.kind === "url" ? link.url : undefined}
        className={styles.link}
        onClick={(e) => activate(e, link)}
        role="link"
        tabIndex={-1}
      >
        {line.text.slice(link.start, link.end)}
      </a>,
    );
    pos = link.end;
  }
  out.push(line.text.slice(pos));
  return <>{out}</>;
}

function BuildConsole({ rowHeight }: { rowHeight: number }) {
  const root = useProject((s) => s.project?.root ?? "/");
  const lines = useBuildRun((s) => s.lines);
  const ref = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  // A detached tool window moves the mounted output into its own document.
  const ownerDoc = useContext(PopupDocument) ?? document;
  const stick = useRef(true);
  const [widest] = useState(() => new WidestColumns());
  const columns = useMemo(() => widest.measure(lines), [widest, lines]);
  const virtualizer = useConsoleVirtualizer({
    following: () => stick.current,
    count: lines.length,
    getScrollElement: () => ref.current,
    estimateSize: () => rowHeight,
    overscan: 20,
  });
  useLayoutEffect(() => {
    virtualizer.measure();
  }, [rowHeight, virtualizer]);
  useEffect(() => {
    if (stick.current && lines.length) virtualizer.scrollToIndex(lines.length - 1, { align: "end" });
  }, [lines.length, rowHeight, virtualizer]);

  /** Rows are virtualized, so "everything" is a selection of the container, not of the mounted rows. */
  const selectAll = () => {
    const inner = innerRef.current;
    if (inner) inner.ownerDocument.getSelection()?.selectAllChildren(inner);
  };
  const allSelected = () => {
    const inner = innerRef.current;
    const s = inner?.ownerDocument.getSelection();
    return (
      !!inner &&
      !!s &&
      !s.isCollapsed &&
      s.anchorNode === inner &&
      s.focusNode === inner &&
      s.anchorOffset === 0 &&
      s.focusOffset === inner.childNodes.length
    );
  };
  const allText = () => lines.map((l) => l.text).join("\n");
  // macOS routes Cmd+A through the native Edit menu (no keydown reaches the webview); Select All
  // asks the body with `selectstart` first, so with the output focused, select the output instead.
  useEffect(() => {
    const onSelectStart = (e: Event) => {
      const el = ref.current;
      if (e.target !== ownerDoc.body || !el || !el.contains(ownerDoc.activeElement)) return;
      e.preventDefault();
      const inner = innerRef.current;
      if (inner) ownerDoc.getSelection()?.selectAllChildren(inner);
    };
    ownerDoc.addEventListener("selectstart", onSelectStart, true);
    return () => ownerDoc.removeEventListener("selectstart", onSelectStart, true);
  }, [ownerDoc]);

  return (
    <div
      ref={ref}
      className={styles.console}
      tabIndex={0}
      role="log"
      onKeyDown={(e) => {
        if (hasPrimaryModifier(e) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "a") {
          e.preventDefault();
          selectAll();
          return;
        }
        copySelectionOnKeyDown(e, (selection) => (allSelected() ? allText() : selection.toString()));
      }}
      onCopy={(e) => {
        // Native copy (Edit menu, macOS) would take only the mounted rows.
        if (!allSelected()) return;
        e.preventDefault();
        e.clipboardData.setData("text/plain", allText());
      }}
      aria-label={tx("Build output")}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < rowHeight * 2;
      }}
    >
      <div
        ref={innerRef}
        className={styles.consoleInner}
        style={{ height: virtualizer.getTotalSize(), minWidth: `calc(${columns}ch + 24px)` }}
      >
        {virtualizer.getVirtualItems().map((v) => {
          const line = lines[v.index]!;
          return (
            <div
              key={v.key}
              className={clsx(styles.line, styles[line.kind])}
              style={{ transform: `translateY(${v.start}px)` }}
            >
              <ConsoleLineText line={line} root={root} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Full text and location of the selected message (IDEA shows the node's own console). */
function MessageDetail({ message }: { message: BuildMessage }) {
  const root = useProject((s) => s.project?.root ?? "");
  const start = message.range?.start;
  const location = message.path
    ? `${relativeDir(root, message.path) ? `${relativeDir(root, message.path)}/` : ""}${basename(message.path)}${
        start ? `:${start.line + 1}:${start.col + 1}` : ""
      }`
    : null;
  return (
    <div
      className={styles.detail}
      tabIndex={0}
      onKeyDown={copySelectionOnKeyDown}
      role="document"
      aria-label={tx("Build message")}
    >
      {location && (
        <button type="button" className={styles.detailLocation} onClick={() => navigateToMessage(message, true)}>
          {location}
        </button>
      )}
      <div className={clsx(styles.detailText, message.severity === "error" && styles.err)}>{message.text}</div>
    </div>
  );
}

function BuildOutput({ rowHeight }: { rowHeight: number }) {
  const selected = useBuildRun((s) => s.selected);
  const messages = useBuildRun((s) => s.messages);
  const node = useMemo(() => (selected ? findNode(messages, selected) : undefined), [selected, messages]);
  const dropped = useBuildRun((s) => s.dropped);
  if (node?.kind === "message") return <MessageDetail message={node.message} />;
  return (
    <>
      {dropped > 0 && (
        <div className={styles.notice}>{tx`${dropped.toLocaleString()} earlier lines were discarded`}</div>
      )}
      <BuildConsole rowHeight={rowHeight} />
    </>
  );
}

export function BuildView() {
  const hasBuild = useBuildRun((s) => s.status !== null);
  const font = useConsoleFont();
  if (!hasBuild) {
    return (
      <div className={styles.view}>
        <EmptyState title="No build output">
          <T>Build the project to see compiler messages here</T>
        </EmptyState>
      </div>
    );
  }
  return (
    <div className={styles.view}>
      <SplitGroup
        orientation="horizontal"
        className={styles.split}
        id="build-view-split"
        storageKey="openidea.build.split"
      >
        <SplitPanel id="build-tree" defaultSize="33%" minSize="120px" className={styles.pane}>
          <BuildTree />
        </SplitPanel>
        <SplitHandle />
        <SplitPanel
          id="build-console"
          minSize="120px"
          className={styles.pane}
          style={{
            fontFamily: font.family,
            fontSize: font.size,
            fontWeight: font.weight,
            lineHeight: `${font.rowHeight}px`,
          }}
        >
          <BuildOutput rowHeight={font.rowHeight} />
        </SplitPanel>
      </SplitGroup>
    </div>
  );
}
