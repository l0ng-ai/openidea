import { afterEach, expect, test, vi } from "vitest";
import { invoke } from "@/platform/tauriCore";
import { installPerfProbe } from "@/workbench/perfProbe";

let disposeProbe: (() => void) | undefined;
afterEach(() => {
  disposeProbe?.();
});

test("answers close_project only while the window has no Tauri runtime", async () => {
  const target = window as unknown as {
    __TAURI_INTERNALS__?: { invoke: (cmd: string, ...rest: unknown[]) => Promise<unknown> };
  };
  const had = "__TAURI_INTERNALS__" in window;
  delete target.__TAURI_INTERNALS__;
  try {
    disposeProbe = installPerfProbe();
    // A plain browser has no backend; closing a project still runs its cleanup.
    await expect(invoke("close_project")).resolves.toBeUndefined();
    // A runtime installed after the probe (an e2e stub) receives the command.
    const runtime = vi.fn(async (_cmd: string) => "from runtime");
    target.__TAURI_INTERNALS__ = { invoke: runtime as never };
    await expect(invoke("close_project")).resolves.toBe("from runtime");
    expect(runtime.mock.calls[0]?.[0]).toBe("close_project");
    // Disposing the probe takes its route away.
    disposeProbe?.();
    disposeProbe = undefined;
    runtime.mockClear();
    await invoke("close_project");
    expect(runtime).toHaveBeenCalledOnce();
  } finally {
    if (!had) delete target.__TAURI_INTERNALS__;
  }
});
