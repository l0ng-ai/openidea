import { expect, stubDesktop, test } from "./fixtures";

for (const size of [32768, 4096])
  test(`Run and attached Java Debug share their console data at ${size} KB`, async ({ workbench: page }) => {
    await stubDesktop(page);
    const result = await page.evaluate(async (size) => {
      const storePath = "/src/features/run/store.ts";
      const debugPath = "/src/features/debugger/state.ts";
      const projectPath = "/src/platform/project.ts";
      const { useRun, runtime, openSampleConsoleSession, startSampleConsoleOutput } = await import(storePath);
      const { startSession, useDebug, clearConsole, appendConsole } = await import(debugPath);
      const { useProject } = await import(projectPath);
      const { settings } = useProject.getState();
      useProject.setState({
        settings: { ...settings, console: { ...settings?.console, overrideBuffer: true, bufferKb: size } },
      });
      const id = openSampleConsoleSession("long");
      const session = useRun.getState().sessions.find((s: { id: string }) => s.id === id);
      const config = { ...session.config, kind: "gradle", args: ["-Dopenidea.run.main=example.App"] };
      useRun.setState({ sessions: [{ ...session, config, runId: 42 }] });
      const model = runtime(id).console;
      model.append({ kind: "stdout", text: "\u001b[32mreplay\u001b[0m\n" });
      model.append({ kind: "stdout", text: "partial" });
      const debug = await startSession(
        {
          name: "Gateway",
          adapter: "java-debug",
          request: "attach",
          program: null,
          args: [],
          cwd: null,
          env: {},
          extraJson: "{}",
        },
        { process: 42, runConfig: config, rerunnable: false, show: false, start: async () => 77 },
      );
      if (debug !== 77) throw new Error("Could not attach fixture");
      const next = () => new Promise(requestAnimationFrame);
      const heap = () => {
        (window as Window & { gc?: () => void }).gc?.();
        return (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0;
      };
      await next();
      await next();
      const base = heap();
      const replay = useDebug.getState().console[debug]?.find((l: { text: string }) => l.text.includes("replay"));
      const shared = replay?.text === "replay" && replay.spans === model.lines[0].spans;
      appendConsole(debug, "console", "debugger output\n");
      model.append({ kind: "stdout", text: " complete\n" });
      for (const notify of runtime(id).rowListeners ?? []) notify();
      const partial = useDebug
        .getState()
        .console[debug].filter((l: { text: string }) => l.text.startsWith("partial"))
        .map((l: { text: string }) => l.text);
      const dap = useDebug.getState().console[debug].some((l: { text: string }) => l.text.includes("debugger output"));

      await startSampleConsoleOutput({ mode: "long", sessionId: id, count: 40000, perFrame: 1000, lineLength: 768 });
      await next();
      await next();
      await next();
      const lines = useDebug.getState().console[debug];
      const isTail = (l: { text: string }) => l.text.endsWith(" #40000");
      const live = lines.find(isTail);
      const liveShared = !!live && live.spans === model.lines.find(isTail)?.spans;
      const measurement = {
        shared,
        partial,
        dap,
        liveShared,
        run: model.lines.length,
        debug: lines.length,
        tail: lines.at(-1)?.text.trim(),
        heapMB: Math.round((heap() - base) / 1048576),
      };
      clearConsole(debug);
      return { ...measurement, independent: useDebug.getState().console[debug].length === 0 && model.lines.length > 0 };
    }, size);
    console.log("console measurement", size, JSON.stringify(result));
    expect(result.tail).toEqual("stream-done");
    expect(result.shared).toBe(true);
    expect(result.partial).toEqual(["partial complete"]);
    expect(result.dap).toBe(true);
    expect(result.liveShared).toBe(true);
    expect(result.independent).toBe(true);
    if (size === 4096) expect(Math.max(result.run, result.debug)).toBeLessThan(6000);
  });
