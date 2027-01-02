import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, expect, it, vi } from "vitest";
import { setMachineRoute } from "@/platform/tauriCore";
import { executeAction } from "@/platform/actions";
import { registerFontZoomSurface } from "@/workbench/contributions";
import { activateDiffWindow, installDiffEditorHost, showDiffWindow } from "../DiffWindow";
import { chainNeighbour, diffInput, onDiffWindowInput, openDiff, withChain, workingDiffData } from "../diffInput";
import { setAllInOneDiff } from "../allInOneDiff";

const ask = vi.hoisted(() => vi.fn());
vi.mock("@/workbench/messages", async (original) => ({
  ...(await original<typeof import("@/workbench/messages")>()),
  ask,
}));
vi.mock("../store", async (original) => ({
  ...(await original<typeof import("../store")>()),
  refreshNow: async () => {},
}));
vi.mock("@/editor/core/embeddedDocuments", () => ({
  activateEmbeddedDocuments: () => ({ dirty: () => true }),
}));

afterEach(clearMocks);

it("keeps the diff in the phone workbench", async () => {
  const fallback = vi.fn();
  const launch = vi.fn();
  mockIPC(launch);
  setMachineRoute(() => null);
  try {
    expect(await showDiffWindow(workingDiffData("/repo/a.ts"), fallback)).toBe(true);
    expect(fallback).toHaveBeenCalledOnce();
    expect(launch).not.toHaveBeenCalled();
  } finally {
    setMachineRoute(null);
  }
});

it("sends agent bases as text to the separate window", async () => {
  const launch = vi.fn();
  mockIPC((command, args) => {
    if (command === "agent_base_text") return "before";
    if (command === "window_open_diff") launch(args);
    return null;
  });
  await showDiffWindow(
    { ...workingDiffData("/repo/a.ts"), left: { type: "agentBase", task: "one", label: "Base" } },
    vi.fn(),
  );
  expect(launch.mock.calls[0]?.[0].diff.left).toEqual({ type: "text", label: "Base", text: "before" });
});

it("leaves out of the chain a file whose agent base can't be read, and says so for the one opened", async () => {
  const launch = vi.fn();
  mockIPC((command, args) => {
    if (command === "agent_base_text") {
      if ((args as { path: string }).path === "/repo/large.txt") throw { kind: "invalid", message: "wasn't saved" };
      return "before";
    }
    if (command === "window_open_diff") launch(args);
    return null;
  });
  const diffs = ["/repo/a.ts", "/repo/large.txt"].map((path) => ({
    ...workingDiffData(path),
    left: { type: "agentBase" as const, task: "one", label: "Base" },
  }));

  expect(await showDiffWindow(withChain(diffs, 0), vi.fn())).toBe(true);
  expect(launch.mock.calls[0]?.[0].diff.chain.map((d: { path: string }) => d.path)).toEqual(["/repo/a.ts"]);

  launch.mockClear();
  expect(await showDiffWindow(withChain(diffs, 1), vi.fn())).toBe(false);
  expect(launch).not.toHaveBeenCalled();
});

it("passes the ordered working-tree diff chain to the separate window", async () => {
  const launch = vi.fn();
  mockIPC((command, args) => {
    if (command === "window_open_diff") launch(args);
    return { status: "ok", data: null };
  });
  const diffs = ["/repo/a.ts", "/repo/b.ts", "/repo/c.ts"].map((path) => workingDiffData(path));

  await showDiffWindow(withChain(diffs, 1), vi.fn());

  expect(launch).toHaveBeenCalledWith(
    expect.objectContaining({ diff: expect.objectContaining({ path: "/repo/b.ts", chain: diffs }) }),
  );
});

it("keeps diff navigation local and resumes a later open request when closing is cancelled", async () => {
  mockWindows("diff-main-1");
  const title = vi.fn();
  const diffs = ["/repo/a.ts", "/repo/b.ts"].map((path) => workingDiffData(path));
  const first = withChain(diffs, 0);
  let launch: typeof first | undefined = first;
  mockIPC(
    (command, args) => {
      switch (command) {
        case "window_take_launch": {
          const pending = launch;
          launch = undefined;
          return pending ? { diffWindow: pending } : null;
        }
        case "project_current":
          return { name: "repo", root: "/repo", settings: { files: { autoSave: false } } };
        case "vcs_roots":
          return [{ root: "/repo" }];
        case "plugin:window|set_title":
          title(args);
          break;
      }
      return null;
    },
    { shouldMockEvents: true },
  );
  setAllInOneDiff(true);
  let cancelClose!: (result: { button: string }) => void;
  ask.mockReturnValue(new Promise<{ button: string }>((resolve) => (cancelClose = resolve)));
  const stop = activateDiffWindow("main");
  try {
    await vi.waitFor(() =>
      expect(title).toHaveBeenLastCalledWith(expect.objectContaining({ value: expect.stringContaining("a.ts") })),
    );
    await openDiff(chainNeighbour(first, 1)!);
    expect(title).toHaveBeenLastCalledWith(expect.objectContaining({ value: expect.stringContaining("b.ts") }));

    await emit("tauri://close-requested");
    await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce());
    launch = first;
    await emit("openidea://launch");
    expect(title).toHaveBeenLastCalledWith(expect.objectContaining({ value: expect.stringContaining("b.ts") }));
    cancelClose({ button: "cancel" });
    await vi.waitFor(() =>
      expect(title).toHaveBeenLastCalledWith(expect.objectContaining({ value: expect.stringContaining("a.ts") })),
    );
  } finally {
    cancelClose({ button: "cancel" });
    stop();
    setAllInOneDiff(false);
  }
});

it("registers font-size actions in standalone diff windows so the keymap zooms the diff surface", async () => {
  mockWindows("diff-main-2");
  mockIPC((command) => {
    switch (command) {
      case "window_take_launch":
        return { diffWindow: workingDiffData("/repo/a.ts") };
      case "project_current":
        return { name: "repo", root: "/repo", settings: {} };
      case "vcs_roots":
        return [{ root: "/repo" }];
    }
    return null;
  });
  const host = document.createElement("div");
  host.tabIndex = -1;
  document.body.appendChild(host);
  const deltas: number[] = [];
  const release = registerFontZoomSurface(host, (delta) => deltas.push(delta));
  const stop = activateDiffWindow("main");
  try {
    await vi.waitFor(async () => {
      host.focus();
      expect(await executeAction("editor.increaseFontSize")).toBe(true);
    });
    expect(await executeAction("editor.decreaseFontSize")).toBe(true);
    expect(await executeAction("editor.resetFontSize")).toBe(true);
    expect(await executeAction("editor.resetFontSizeAll")).toBe(true);
    expect(deltas).toEqual([1, -1, 0, 0]);
  } finally {
    stop();
    release();
    host.remove();
  }
});

it("tells its project window each diff it shows, F7 along the chain included", async () => {
  mockWindows("diff-main-3");
  const reported = vi.fn();
  const diffs = ["/repo/a.ts", "/repo/b.ts"].map((path) => workingDiffData(path));
  const first = withChain(diffs, 0);
  // Without event mocks, which would swallow emit_to.
  mockIPC((command, args) => {
    switch (command) {
      case "window_take_launch":
        return { diffWindow: first };
      case "project_current":
        return { name: "repo", root: "/repo", settings: {} };
      case "vcs_roots":
        return [{ root: "/repo" }];
      case "plugin:event|emit_to":
        reported(args);
    }
    return null;
  });
  const shown = (path: string) =>
    expect.objectContaining({
      target: { kind: "AnyLabel", label: "main" },
      event: "openidea://diff/shown",
      payload: expect.objectContaining({ path }),
    });
  const stop = activateDiffWindow("main");
  try {
    await vi.waitFor(() => expect(reported).toHaveBeenLastCalledWith(shown("/repo/a.ts")));
    await openDiff(chainNeighbour(first, 1)!);
    await vi.waitFor(() => expect(reported).toHaveBeenLastCalledWith(shown("/repo/b.ts")));
    expect(reported.mock.lastCall![0].payload).not.toHaveProperty("chain");
  } finally {
    stop();
  }
});

it("hands a diff window's shown diff to the project window's changes trees", async () => {
  mockWindows("main");
  mockIPC(() => null, { shouldMockEvents: true });
  const seen = vi.fn();
  const off = onDiffWindowInput(seen);
  const stop = installDiffEditorHost();
  const data = workingDiffData("/repo/b.ts");
  try {
    await vi.waitFor(async () => {
      await emit("openidea://diff/shown", data);
      expect(seen).toHaveBeenCalledWith(expect.objectContaining({ kind: "diff", key: diffInput(data).key }));
    });
  } finally {
    stop();
    off();
  }
});
