/**
 * Plain-browser development aid (`pnpm dev` without Tauri): injects a fake
 * project so the workbench and features render for visual review. Features
 * fall back to in-memory backends in this mode. Never loaded under Tauri or
 * in production builds (except `--mode perf`, used by the performance harness).
 */
import { docBackend, type MemoryBackend } from "@/editor/core/backend";
import { sampleDevFiles } from "@/workbench/devSampleFiles";
import { useProject } from "@/platform/project";

export function registerDevSamples(): () => void {
  if (!useProject.getState().project) {
    const root = "/dev/acme-api";
    useProject.setState({
      project: { root, name: "acme-api", trusted: true, isGit: true, settings: {} as never },
    });
    // The editor's in-memory docs otherwise fall back to one generic sample per extension;
    // seed the sample project's real contents so opened files match the project tree.
    const files = (docBackend() as MemoryBackend).files;
    for (const [path, text] of Object.entries(sampleDevFiles(root))) files.set(path, text);
    // `#debug-demo`: pause a fake JVM session so debugger gestures (⌥click underline,
    // selection value tooltip, run-to) can be tried without a debugger backend.
    if (location.hash === "#debug-demo") void installDebugDemo(root).catch((e) => console.warn("debug demo failed", e));
  }
  return () => {};
}

/**
 * A paused fake java-debug session over the sample's `OrderService.kt`. Commands the demo
 * answers (`debug_evaluate_in`, `debug_variables`, `debug_scopes`) come from a minimal
 * Tauri shim; everything else fails the way an unavailable backend does, like before.
 */
async function installDebugDemo(root: string): Promise<void> {
  const value = (name: string, text: string, typeName: string, variablesReference = 0) => ({
    name,
    value: text,
    typeName,
    variablesReference,
    evaluateName: name,
  });
  const demo: Record<string, (args: Record<string, unknown>) => unknown> = {
    debug_evaluate_in: (args) => {
      const expression = String(args.expression ?? "");
      return value(
        expression,
        "[AbilityAspectVo(aspectType=2), AbilityAspectVo(aspectName=数据)]",
        "ArrayList<AbilityAspectVo>",
        101,
      );
    },
    debug_variables: () => [
      value("0", "AbilityAspectVo(aspectType=2)", "AbilityAspectVo", 0),
      value("1", "AbilityAspectVo(aspectName=数据)", "AbilityAspectVo", 0),
    ],
    debug_scopes: () => [],
  };
  // Bindings call the Tauri core directly (not the ipc route), so the shim sits where they look.
  Object.defineProperty(window, "__TAURI_INTERNALS__", {
    configurable: true,
    value: {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
      transformCallback(cb: (message: unknown) => void) {
        return cb;
      },
      unregisterCallback() {},
      convertFileSrc: (path: string) => path,
      async invoke(cmd: string, args: Record<string, unknown> = {}) {
        const handler = demo[cmd];
        if (handler) return handler(args);
        if (cmd.startsWith("plugin:")) return null;
        throw { kind: "unavailable", message: `${cmd} is not part of the browser debug demo`, detail: null };
      },
    },
  });
  const [state, { editorService, notifications }] = await Promise.all([
    import("@/features/debugger/state"),
    import("@/workbench/contributions"),
  ]);
  const path = `${root}/src/main/kotlin/com/acme/orders/service/OrderService.kt`;
  // The demo session needs no editor; the file opens once boot has provided the editor service.
  state.adoptSession(91, {
    name: "OrderService (demo)",
    adapter: "java-debug",
    status: "paused",
    selectedFrame: 11,
    frames: [{ id: 11, name: "cancel", path, line: 23, column: 0, presentationHint: null }],
  });
  state.useDebug.setState((s) => {
    const cur = s.sessions[91];
    if (!cur) return s;
    return {
      sessions: {
        91: { ...cur, threads: [{ id: 500, name: "main" }], stoppedThread: 500, allThreadsStopped: true },
      },
    };
  });
  state.publishContext();
  state.useExecutionPoint.setState({
    sessionId: 91,
    path,
    line: 23,
    top: true,
    values: { orders: "[AbilityAspectVo(aspectType=2), …]", id: "7" },
    variables: {},
  });
  // Make the demo mode unmistakable: a notification names the fake session (the tab title
  // is rewritten by the app on every tab change, so it cannot carry the marker).
  notifications().notify({
    group: "run",
    level: "info",
    key: "debug-demo",
    title: "Browser debug demo",
    body: "Paused a fake session over OrderService.kt — Alt+click / drag-select evaluate with canned data.",
  });
  // A poll: the editor service arrives some ticks into boot, so the first tries legitimately fail.
  const openWhenEditorService = (attempt = 0): Promise<void> =>
    editorService()
      .openFile(path, { focus: true })
      .catch((e) =>
        attempt >= 100
          ? Promise.reject(e)
          : new Promise<void>((resolve) => setTimeout(resolve, 200)).then(() => openWhenEditorService(attempt + 1)),
      );
  return openWhenEditorService();
}
