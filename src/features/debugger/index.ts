/**
 * Debugger: breakpoints (editor gutter + per-project store synced to the
 * backend), DAP sessions driven by `IdeEvent::Debug`, the Debug tool window,
 * execution point + inline values, Evaluate / View Breakpoints dialogs.
 */
import { lazyComponent, lazyWhen } from "@/ui";
import { onFilesMoved } from "@/platform/fileOps";
import { onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { validateWorkflow } from "@/platform/workflowSettings";
import { selectionValueTooltip, valueTooltip } from "./editor/valueTooltip";
import { quickEvaluateMouse } from "./editor/quickEvaluate";
import { expressionHighlight } from "./editor/expressionHighlight";
import { registerEditorContribution } from "@/editor/api";
import {
  registerBookmarkGroup,
  registerEditorKind,
  registerMenuGroup,
  registerOverlay,
  registerRunConfigType,
  registerTitleItem,
  registerToolWindow,
  useDebugRunSessions,
} from "@/workbench/contributions";
import { registerDebugActions } from "./actions";
import { registerDevToolsWindows } from "./flutter/devTools";
import { registerDebugTabActions } from "./tabActions";
import { loadBreakpoints, moveBreakpoints } from "./breakpoints/store";
import { breakpointsBookmarkGroup } from "./breakpoints/bookmarks";
import { loadExceptionBreakpoints } from "./breakpoints/exceptions";
import { loadExceptionClasses } from "./breakpoints/exceptionClasses";
import { loadJsBreakpoints, watchPageSessions } from "./js/eventBreakpoints";
import { watchNetworkSessions } from "./js/networkSessions";
import { loadResponseOverrides, watchOverrideSessions } from "./js/responseOverrides";
import { installInlineWatchEvaluation, loadInlineWatches, moveInlineWatches } from "./inlineWatches";
import { loadPinnedFields } from "./pinnedFields";
import { watchProfiledSessions } from "./js/profile";
import { loadSpecialBreakpoints, moveSpecial } from "./breakpoints/special";
import { breakpointGutter, followClosedBreakpoints } from "./editor/breakpointGutter";
import { breakpointIntentions } from "./editor/breakpointIntentions";
import { executionPoint } from "./editor/execution";
import { followClosedInlineWatches, inlineWatches } from "./editor/inlineWatch";
import { runToCursorInlay } from "./editor/runToCursor";
import { installSmartStepPicking, smartStepTargets } from "./editor/smartStep";
import { exceptionBreakpointIntention } from "./editor/exceptionBreakpointIntention";
import { hotSwapMenuItems, installSaveHotSwap, installBuildHotSwap, onHotCodeReplace } from "./hotswap";
import { installFlutterHotReloadOnSave } from "./flutterReload";
import {
  activeSession,
  canTraceStream,
  handleDebugEvent,
  isLive,
  loadWatches,
  publishContext,
  resetSessions,
  stopSession,
  useDebug,
} from "./state";
import { moveBreakpointPopover, useOverlays } from "./ui/popoverStore";
import { REMOTE_TYPES } from "./remote";
import { LISTEN_ACTION, LISTEN_WIDGET } from "./listen";
import { jsBrowserType } from "./browser";
import { forgetInstances } from "./memory/instancesState";
import { forgetHeapCapture, forgetHeapOnProjectChange } from "./heap/heapState";
import { heapEditorKind } from "./heap/heapEditorKind";
import { streamTraceKind } from "./streams/streamTraceKind";
import { installHeapContext } from "./heap/heapDumpFiles";
import { forgetMemory } from "./memory/memoryState";
import { forgetMemoryView } from "./memoryView/memoryViewState";
import { forgetDisassembly } from "./disassembly/disassemblyState";
import { closeStaleStreamChooser, forgetStreamTrace } from "./streams/streamState";

/** Whether a breakpoint popover, debugger dialog or chooser is open. */
const useAnyOverlay = () =>
  useOverlays(
    (s) =>
      !!(
        s.popover ||
        s.evaluate ||
        s.breakpoints ||
        s.chooser ||
        s.attach ||
        s.smartStep ||
        s.streamChooser ||
        s.streamAbort != null ||
        s.tableView ||
        s.markObject ||
        s.coreDump
      ),
  );

/** The Debug stripe button's badge, like Run's: how many debug sessions (child sessions aside) are live. */
function useLiveSessionCount(): number | null {
  return useDebug((s) => Object.values(s.sessions).filter((x) => x.parent === null && isLive(x)).length || null);
}

export function activate(): () => void {
  useDebugRunSessions.setState({
    Console: lazyComponent(() => import("./ui/DebugConsole").then((m) => m.DebugServiceConsole)),
    View: lazyComponent(() => import("./ui/DebugToolWindow").then((m) => m.DebugServiceView)),
  });
  loadWatches(useProject.getState().project?.root ?? null);
  loadPinnedFields(useProject.getState().project?.root ?? null);
  loadInlineWatches(useProject.getState().project?.root ?? null);
  publishContext();
  loadBreakpoints(useProject.getState().project?.root ?? null);
  loadExceptionBreakpoints(useProject.getState().project?.root ?? null);
  loadExceptionClasses(useProject.getState().project?.root ?? null);
  loadSpecialBreakpoints(useProject.getState().project?.root ?? null);
  loadJsBreakpoints(useProject.getState().project?.root ?? null);
  loadResponseOverrides(useProject.getState().project?.root ?? null);
  const disposers = [
    followClosedBreakpoints(),
    followClosedInlineWatches(),
    () => useDebugRunSessions.setState({ sessions: [], serviceSessions: [], Console: null, View: null }),
    registerDebugActions(),
    registerDebugTabActions(),
    registerDevToolsWindows(),
    // The Breakpoints group of the Bookmarks tool window.
    registerBookmarkGroup(breakpointsBookmarkGroup),
    // Remote JVM Debug, Go Remote, …: Run/Debug Configurations › Add New Configuration.
    ...REMOTE_TYPES.map(registerRunConfigType),
    registerRunConfigType(jsBrowserType),
    // Not in the default toolbar: the Customize Main Toolbar dialog lists it to add.
    registerTitleItem({
      id: LISTEN_WIDGET,
      title: "Listen for PHP Debug Connections",
      icon: "debug-listen",
      align: "right",
      priority: -2,
      defaultVisible: false,
      action: LISTEN_ACTION,
      component: lazyComponent(() => import("./ui/PhpListenButton").then((m) => m.PhpListenButton)),
    }),
    registerToolWindow({
      id: "debug",
      title: "Debug",
      icon: "toolwindow-debug",
      anchor: "bottom",
      stripe: "onUse",
      sessionContent: true,
      order: 20,
      component: lazyComponent(() => import("./ui/DebugToolWindow").then((m) => m.DebugToolWindow)),
      headerContent: lazyComponent(() => import("./ui/DebugToolWindow").then((m) => m.DebugTabs)),
      useBadge: useLiveSessionCount,
    }),
    registerEditorKind(heapEditorKind),
    registerEditorKind(streamTraceKind),
    installHeapContext(),
    forgetHeapOnProjectChange(),
    registerOverlay({
      id: "debugger",
      component: lazyWhen(useAnyOverlay, () => import("./ui/Overlays").then((m) => m.DebuggerOverlays)),
    }),
    registerMenuGroup({
      id: "debugger.evaluate",
      menus: ["editor"],
      items: () => {
        const s = activeSession();
        if (s?.status !== "paused") return [];
        return [
          { kind: "action", action: "debug.evaluate" },
          { kind: "action", action: "debug.addInlineWatch" },
          ...(canTraceStream(s) ? [{ kind: "action" as const, action: "debug.traceStreamChain" }] : []),
        ];
      },
    }),
    registerMenuGroup({
      id: "debugger.hotswap",
      menus: ["editor"],
      items: (_menu, { paths }) => hotSwapMenuItems(paths),
    }),
    // Stop (⌘F2) offers the running debug sessions beside run processes.
    registerMenuGroup({
      id: "debugger.stop",
      menus: ["stopProcess"],
      items: () =>
        Object.values(useDebug.getState().sessions)
          .filter((s) => s.parent == null && isLive(s))
          .map((s) => ({ label: s.name, verbatim: true, icon: "debug", run: () => void stopSession(s.id) })),
    }),
    registerEditorContribution({
      id: "debugger",
      order: 60,
      extensions: (ctx) => [
        breakpointGutter(ctx),
        breakpointIntentions(ctx),
        executionPoint(ctx),
        inlineWatches(ctx),
        runToCursorInlay(ctx),
        valueTooltip(),
        selectionValueTooltip(),
        expressionHighlight(),
        quickEvaluateMouse(),
        smartStepTargets(ctx),
        exceptionBreakpointIntention(ctx),
      ],
      // Notebook code cells: breakpoints and the execution line (Debug Cell).
      cellExtensions: (ctx) => [
        breakpointGutter(ctx),
        breakpointIntentions(ctx),
        executionPoint(ctx),
        inlineWatches(ctx),
      ],
      findPreviewExtensions: breakpointGutter,
    }),
    installInlineWatchEvaluation(),
    installSmartStepPicking(),
    installFlutterHotReloadOnSave(),
    installBuildHotSwap(),
    installSaveHotSwap(),
    onFilesMoved((moves) => {
      moveBreakpoints(moves);
      moveSpecial(moves);
      moveInlineWatches(moves);
      moveBreakpointPopover(moves);
    }),
    onIdeEvent("debug", (e) => {
      if (e.event.kind === "hotCodeReplace") onHotCodeReplace(e.session, e.event);
      else handleDebugEvent(e.session, e.event);
    }),
    useDebug.subscribe((s, prev) => {
      if (s.sessions === prev.sessions) return;
      closeStaleStreamChooser();
      for (const id of Object.keys(prev.sessions)) {
        if (id in s.sessions) continue;
        forgetMemory(Number(id));
        forgetMemoryView(Number(id));
        forgetDisassembly(Number(id));
        forgetInstances(Number(id));
        forgetHeapCapture(Number(id));
        forgetStreamTrace(Number(id));
      }
    }),
    useProject.subscribe((s, prev) => {
      const root = s.project?.root ?? null;
      if (root !== (prev.project?.root ?? null) || s.project?.trusted !== prev.project?.trusted) {
        useOverlays.setState({ attach: null, evaluate: null, markObject: null });
        resetSessions(validateWorkflow(prev.settings));
        loadWatches(root);
        loadPinnedFields(root);
        loadInlineWatches(root);
        loadBreakpoints(root);
        loadExceptionBreakpoints(root);
        loadExceptionClasses(root);
        loadSpecialBreakpoints(root);
        loadJsBreakpoints(root);
        loadResponseOverrides(root);
      }
    }),
    watchPageSessions(),
    watchNetworkSessions(),
    watchOverrideSessions(),
    watchProfiledSessions(),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
