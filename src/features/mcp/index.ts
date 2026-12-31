/** Window snapshots used by the built-in MCP tools. */
import { activeEditor, onEditorEvent, openEditorPaths, useEditorRegistry } from "@/editor/api";
import { commands, call, ideEventsReady, isTauri, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";

import { editorService, registerOverlay, registerStatusItem } from "@/workbench/contributions";
import { BackgroundStatus } from "./BackgroundStatus";
import { McpConfirmHost } from "./ConfirmDialog";
import { dropProposedEdit } from "@/workbench/review/proposedEdit";
import { denyAll, dropConfirm, handleMcpRequest } from "./requests";

export function activate(): () => void {
  const offOverlay = registerOverlay({ id: "mcp.confirm", component: McpConfirmHost });
  const offStatus = registerStatusItem({
    id: "mcp.background",
    align: "right",
    priority: 4,
    title: "Background Projects",
    component: BackgroundStatus,
    lightEdit: true,
  });
  const offRequests = onIdeEvent("mcpRequest", (e) => void handleMcpRequest(e.id, e.request));
  const offClosed = onIdeEvent("mcpRequestClosed", (e) => {
    dropConfirm(e.id);
    dropProposedEdit(e.id);
  });
  const ready = () => {
    if (!isTauri()) return;
    const project = useProject.getState().project;
    if (project && project.trusted !== false)
      void ideEventsReady()
        .then(() => call(commands.mcpUiReady(true)))
        .catch(() => {});
  };
  const unload = () => {
    denyAll();
    if (!isTauri()) return;
    const project = useProject.getState().project;
    if (project && project.trusted !== false) void call(commands.mcpUiReady(false)).catch(() => {});
  };
  ready();
  window.addEventListener("beforeunload", unload);
  const editors = editorService();
  let lastPaths: string | undefined;
  let lastEditor: string | undefined;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const report = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!isTauri()) return;
    const project = useProject.getState().project;
    // Restricted Mode refuses these commands; the trust change below reschedules the report.
    if (!project || project.trusted === false) return;
    const paths = openEditorPaths();
    const active = activeEditor();
    const editor = active
      ? { path: active.ctx.path, state: active.view.state }
      : editors.activeInput?.()?.kind === "agent-session"
        ? editors.lastTextEditor?.()
        : null;
    const focused = document.hasFocus();
    const selection = editor?.state.selection.main;
    const doc = editor?.state.doc;
    const start = doc && selection ? doc.lineAt(selection.from) : null;
    const end = doc && selection ? doc.lineAt(selection.to) : null;
    const current =
      editor && selection && start && end
        ? {
            path: editor.path,
            ...(!active && { agentFallback: true }),
            selection: {
              start: { line: start.number - 1, col: selection.from - start.from },
              end: { line: end.number - 1, col: selection.to - end.from },
            },
            selectedText: doc!
              .sliceString(selection.from, Math.min(selection.to, selection.from + 65536))
              .replace(/[\uD800-\uDBFF]$/, ""),
          }
        : null;
    const root = useProject.getState().project?.root;
    const pathKey = JSON.stringify([root, paths]);
    const editorKey = JSON.stringify([root, current, focused]);
    if (pathKey !== lastPaths) {
      lastPaths = pathKey;
      void call(commands.mcpSetOpenEditors(paths)).catch(() => {
        lastPaths = undefined;
        if (!disposed) schedule();
      });
    }
    if (editorKey !== lastEditor) {
      lastEditor = editorKey;
      void call(commands.mcpSetFocusedEditor(current, focused)).catch(() => {
        lastEditor = undefined;
        if (!disposed) schedule();
      });
    }
  };
  const schedule = () => {
    if (!isTauri()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(report, 300);
  };
  schedule();
  const offTabs = editors.onOpenTabsChange?.(schedule);
  const offRegistry = useEditorRegistry.subscribe(schedule);
  const offEvents = onEditorEvent(schedule);
  const offProject = useProject.subscribe((s, prev) => {
    if (s.project?.root !== prev.project?.root || s.project?.trusted !== prev.project?.trusted) {
      if (s.project?.root !== prev.project?.root || s.project?.trusted === false) denyAll();
      ready();
      lastPaths = undefined;
      lastEditor = undefined;
      schedule();
    }
  });
  const offRemote = useRemote.subscribe((s, prev) => {
    if (s.lost && !prev.lost) denyAll();
    if (s.session !== prev.session) {
      denyAll();
      ready();
      lastPaths = undefined;
      lastEditor = undefined;
      schedule();
    }
  });
  window.addEventListener("focus", report);
  window.addEventListener("blur", report);
  return () => {
    disposed = true;
    unload();
    offOverlay();
    offStatus();
    offRequests();
    offClosed();
    window.removeEventListener("beforeunload", unload);
    offTabs?.();
    offRegistry();
    offEvents();
    offRemote();
    offProject();
    window.removeEventListener("focus", report);
    window.removeEventListener("blur", report);
    if (timer) clearTimeout(timer);
  };
}
