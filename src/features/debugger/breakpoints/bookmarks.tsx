/**
 * The Breakpoints group of the Bookmarks tool window: line breakpoints grouped
 * by file and line, contributed through the workbench's bookmark group extension
 * point. The debugger registers it in `activate()`.
 */
import { useMemo } from "react";
import clsx from "clsx";
import { tx, useTx } from "@/platform/i18n";
import { basename, relativePath, useProject } from "@/platform/project";
import { Icon, fileIconName } from "@/ui";
import {
  maybeEditorService,
  notifications,
  type BookmarkGroupAction,
  type BookmarkGroupContribution,
  type BookmarkGroupNode,
  type BookmarkGroupState,
} from "@/workbench/contributions";
import type { BreakpointEntry } from "./model";
import { removeBreakpoint, updateBreakpoint, useBreakpoints, withLost } from "./store";
import styles from "./bookmarks.module.css";

/** The condition or log text shown beside a breakpoint's line. */
export function breakpointText(bp: BreakpointEntry): string {
  return bp.condition?.trim() || bp.logExpression?.trim() || bp.logMessage?.trim() || bp.hitCondition?.trim() || "";
}

/** A breakpoint group node carrying the entry its actions mutate. */
type BreakpointBookmarkNode = BookmarkGroupNode & {
  path: string;
  breakpoint: BreakpointEntry;
};

const isBreakpointNode = (node: BookmarkGroupNode): node is BreakpointBookmarkNode => "breakpoint" in node;

/** One breakpoint row: state icon, 1-based line number and its condition or log text. */
function BreakpointRow({ path, breakpoint: bp, muted }: { path: string; breakpoint: BreakpointEntry; muted: boolean }) {
  const tx = useTx();
  const line = bp.line + 1;
  const text = breakpointText(bp);
  const look = !bp.enabled ? "disabled" : muted ? "muted" : "enabled";
  const state = look === "disabled" ? tx("Disabled") : look === "muted" ? tx("Muted") : tx("Enabled");
  const title = `${path}:${line}`;
  return (
    <span className={clsx(styles.row, look !== "enabled" && styles.inactive, bp.lost && styles.missing)}>
      <Icon
        name={look === "disabled" ? "breakpoint-disabled" : look === "muted" ? "breakpoint-muted" : "breakpoint"}
        size={16}
        className={styles.icon}
        label={state}
      />
      <span className={styles.lineNumber} title={bp.lost ? `${title} · ${tx("unavailable")}` : title}>
        {line}:
      </span>
      {text && (
        <span className={styles.label} title={text}>
          {text}
        </span>
      )}
      {bp.lost && <span className={styles.srOnly}>{tx("unavailable")}</span>}
    </span>
  );
}

/** Line breakpoints grouped by file, sorted by path and line, as group nodes. */
export function groupBreakpoints(
  byFile: Readonly<Record<string, readonly BreakpointEntry[]>>,
  muted: boolean,
  root: string | null = null,
): BookmarkGroupNode[] {
  const files: BookmarkGroupNode[] = [];
  for (const path of Object.keys(byFile).sort((a, b) => a.localeCompare(b))) {
    const list = byFile[path] ?? [];
    if (!list.length) continue;
    const rel = root ? relativePath(root, path) : path;
    const name = basename(rel);
    const dir = rel.slice(0, Math.max(0, rel.length - name.length - 1));
    const children: BookmarkGroupNode[] = [...list]
      .sort((a, b) => a.line - b.line)
      .map((breakpoint) => {
        const text = breakpointText(breakpoint);
        const label = text || String(breakpoint.line + 1);
        const node: BreakpointBookmarkNode = {
          key: `debugger.breakpoints:bp:${path}:${breakpoint.id}`,
          label,
          path,
          line: breakpoint.line,
          gone: breakpoint.lost,
          breakpoint,
          render: () => <BreakpointRow path={path} breakpoint={breakpoint} muted={muted} />,
        };
        return node;
      });
    files.push({
      key: `debugger.breakpoints:bf:${path}`,
      label: name,
      title: path,
      detail: dir,
      icon: fileIconName(name),
      path,
      children,
    });
  }
  return files;
}

function openBreakpoint(node: BookmarkGroupNode, options?: { preview?: boolean }) {
  if (!node.path) return;
  const path = node.path;
  const service = maybeEditorService();
  if (!service) {
    notifications().notify({
      group: "debugger",
      level: "warning",
      title: "No editor available",
      body: path,
      key: "debugger.noEditor",
    });
    return;
  }
  const openOptions = {
    focus: !options?.preview,
    ...(options?.preview ? { preview: true } : {}),
    // Without its line, the file still opens: that is what brings the breakpoint back once the line is.
    ...(node.line !== undefined && !node.gone ? { selection: { line: node.line, col: 0 } } : {}),
  };
  void service.openFile(path, openOptions).catch((e) => {
    notifications().notify({
      group: "debugger",
      level: "error",
      title: `Cannot open ${basename(path)}`,
      body: String(e),
    });
  });
}

function toggleBreakpoints(nodes: readonly BookmarkGroupNode[]): BookmarkGroupAction | null {
  const targets = nodes.filter(isBreakpointNode);
  if (!targets.length) return null;
  return {
    label: tx("Toggle Breakpoint Enabled"),
    run: () => {
      for (const node of targets)
        updateBreakpoint(node.path, node.breakpoint.id, { enabled: !node.breakpoint.enabled });
    },
  };
}

function removeBreakpoints(nodes: readonly BookmarkGroupNode[]): BookmarkGroupAction | null {
  const targets = nodes.filter(isBreakpointNode);
  if (!targets.length) return null;
  return {
    label: targets.length === 1 ? tx("Delete Breakpoint") : tx`Delete ${targets.length} Breakpoints`,
    run: () => {
      for (const node of targets) removeBreakpoint(node.path, node.breakpoint.id);
    },
  };
}

/** The Breakpoints group registered by the debugger's `activate()`. */
export const breakpointsBookmarkGroup: BookmarkGroupContribution = {
  id: "debugger.breakpoints",
  label: "Breakpoints",
  icon: "breakpoint",
  order: 100,
  useNodes(): BookmarkGroupState {
    const byFile = useBreakpoints((s) => s.byFile);
    const lost = useBreakpoints((s) => s.lost);
    const muted = useBreakpoints((s) => s.muted);
    const root = useProject((s) => s.project?.root ?? null);
    const tx = useTx();
    const { nodes, count } = useMemo(() => {
      const nodes = groupBreakpoints(withLost({ byFile, lost }), muted, root);
      const count = nodes.reduce((n, file) => n + (file.children?.length ?? 0), 0);
      return { nodes, count };
    }, [byFile, lost, muted, root]);
    return useMemo(
      () => ({ nodes, detail: count === 1 ? tx("1 breakpoint") : tx`${count} breakpoints` }),
      [nodes, count, tx],
    );
  },
  open: openBreakpoint,
  toggle: toggleBreakpoints,
  remove: removeBreakpoints,
};
