import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { registerPopupDocument } from "@/ui/popupDocument";
import {
  detectsCopiedTraces,
  looksLikeCopiedTrace,
  setDetectsCopiedTraces,
  watchCopiedTraces,
} from "./clipboardTraces";
import { useStackTraces } from "./stackTrace";
import { StackTraceDialogOverlay } from "./StackTraceViews";
import { useRun } from "./store";
import jdk25Sync from "./threadDump/__fixtures__/jdk25-sync.txt?raw";

const app = vi.hoisted(() => ({
  handlers: new Map<string, () => void>(),
  clipboard: null as string | null,
  /** Null as on Linux. */
  count: 0 as number | null,
  reads: 0,
  desktop: true,
  show: vi.fn<(id: string, focus?: boolean) => void>(),
}));

vi.mock("@tauri-apps/api/webviewWindow", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/webviewWindow")>()),
  getCurrentWebviewWindow: () => ({
    label: "main",
    listen: async (event: string, handler: () => void) => {
      app.handlers.set(event, handler);
      return () => app.handlers.delete(event);
    },
  }),
}));

vi.mock("@/platform/clipboard", async (original) => ({
  ...(await original<typeof import("@/platform/clipboard")>()),
  hasDesktopClipboard: () => app.desktop,
}));

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      clipboardChangeCount: async () => ({ status: "ok" as const, data: app.count }),
      clipboardText: async () => {
        app.reads++;
        return { status: "ok" as const, data: app.clipboard };
      },
    },
  };
});

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  toolWindowService: () => ({ show: app.show }),
}));

const frames = (n: number) =>
  Array.from({ length: n }, (_, i) => `\tat com.acme.Orders.step${i}(Orders.java:${i + 1})`).join("\n");
const TRACE = `java.lang.IllegalStateException: boom\n${frames(3)}`;

const copy = (text: string | null) => {
  app.clipboard = text;
  if (app.count !== null) app.count++;
};
const leave = async () => {
  app.handlers.get("ide://application-deactivated")!();
  await vi.advanceTimersByTimeAsync(0);
};
const comeBack = async () => {
  app.handlers.get("ide://application-activated")!();
  await vi.advanceTimersByTimeAsync(1000);
};
const tabs = () => useStackTraces.getState().tabs;

let stop = () => {};
let focused = true;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  Object.assign(app, { clipboard: "notes", count: 1, reads: 0, desktop: true });
  app.handlers.clear();
  app.show.mockClear();
  focused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  useProject.setState({ project: { root: "/work/shop" } as never });
  useStackTraces.setState({ tabs: [], dialog: null });
  setDetectsCopiedTraces(true);
  stop = watchCopiedTraces();
});

afterEach(() => {
  stop();
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  useProject.setState({ project: null });
});

describe("looksLikeCopiedTrace", () => {
  it("takes thread dumps, also with CRLF", () => {
    expect(looksLikeCopiedTrace(jdk25Sync)).toBe(true);
    expect(looksLikeCopiedTrace(jdk25Sync.replace(/\r?\n/g, "\r\n"))).toBe(true);
  });

  it("takes a stack trace with three frames in a row", () => {
    expect(looksLikeCopiedTrace(TRACE)).toBe(true);
    expect(looksLikeCopiedTrace(TRACE.replace(/\n/g, "\r\n"))).toBe(true);
    expect(looksLikeCopiedTrace(frames(2))).toBe(false);
    expect(looksLikeCopiedTrace(`${frames(2)}\nsee above\n${frames(2)}`)).toBe(false);
  });

  it("takes frames with a module, a lambda, a constructor and a jar", () => {
    expect(
      looksLikeCopiedTrace(
        [
          "    at java.base/java.util.ArrayList.forEach(ArrayList.java:1596)",
          "    at app//com.acme.Main$$Lambda/0x01.<init>(Main.kt:7) ~[app.jar:1.0]",
          "    at com.acme.Main.lambda$main$0(Main.kt:9)",
        ].join("\n"),
      ),
    ).toBe(true);
  });

  it("counts native frames", () => {
    expect(
      looksLikeCopiedTrace(
        "\tat a.B.c(B.java:1)\n\tat java.base/java.lang.Object.wait0(Native Method)\n\tat a.D.e(Unknown Source)",
      ),
    ).toBe(true);
  });

  it("leaves other text alone", () => {
    expect(looksLikeCopiedTrace('"POST /login" status=200 sid=1 tid=55')).toBe(false);
    expect(looksLikeCopiedTrace("")).toBe(false);
    expect(looksLikeCopiedTrace("meet at noon (room 3)\nat home\nat work")).toBe(false);
    expect(looksLikeCopiedTrace('"name": "tid=1"\n"id": 4')).toBe(false);
    expect(looksLikeCopiedTrace(`${"x".repeat(5_000_000)}\n${TRACE}`)).toBe(false);
  });
});

describe.each([
  ["with a change count", 1],
  ["without one", null],
])("a trace copied outside, %s", (_, count) => {
  beforeEach(() => {
    app.count = count;
  });

  it("opens a thread dump on return", async () => {
    await leave();
    copy(jdk25Sync);
    await comeBack();
    expect(tabs().map((t) => t.kind)).toEqual(["threads"]);
    expect(useRun.getState().activeSession).toBe(tabs()[0]!.id);
    expect(app.show).toHaveBeenCalledWith("run");
  });

  it("opens a stack trace, and the same text only once", async () => {
    await leave();
    copy(TRACE);
    await comeBack();
    await leave();
    await comeBack();
    expect(tabs().map((t) => t.title)).toEqual(["IllegalStateException"]);
  });

  it("does not open the same text again when it is written again", async () => {
    await leave();
    copy(TRACE);
    await comeBack();
    copy("notes");
    await leave();
    copy(TRACE);
    await comeBack();
    expect(tabs()).toHaveLength(1);
  });

  it("leaves the trace to a project window when a window without a project comes first", async () => {
    const { project } = useProject.getState();
    useProject.setState({ project: null });
    await leave();
    copy(TRACE);
    await comeBack();
    expect(localStorage.getItem("openidea.run.copiedTraceChecked")).toBeNull();
    useProject.setState({ project });
    await comeBack();
    expect(tabs()).toHaveLength(1);
  });

  it("ignores text copied before leaving", async () => {
    copy(TRACE);
    await leave();
    await comeBack();
    expect(tabs()).toEqual([]);
  });

  it("ignores text copied inside while the focus moves between the application's windows", async () => {
    await leave();
    await comeBack();
    copy(TRACE);
    await comeBack();
    expect(tabs()).toEqual([]);
  });

  it("waits until the project window gets the focus", async () => {
    await leave();
    copy(TRACE);
    focused = false;
    await comeBack();
    expect(tabs()).toEqual([]);
    focused = true;
    await comeBack();
    expect(tabs()).toHaveLength(1);
  });

  it("gives the focus time to reach the window", async () => {
    await leave();
    copy(TRACE);
    focused = false;
    app.handlers.get("ide://application-activated")!();
    await vi.advanceTimersByTimeAsync(50);
    focused = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(tabs()).toHaveLength(1);
  });

  it("does not open again in the next project window", async () => {
    await leave();
    copy(TRACE);
    focused = false;
    await comeBack();
    window.dispatchEvent(new StorageEvent("storage", { key: "openidea.run.copiedTraceChecked", newValue: "1" }));
    focused = true;
    await comeBack();
    expect(tabs()).toEqual([]);
  });

  it("ignores text copied in another window of the application on the way to the project", async () => {
    await leave();
    focused = false;
    await comeBack();
    copy(TRACE);
    focused = true;
    await comeBack();
    expect(tabs()).toEqual([]);
  });

  it("opens when a detached tool window took the focus", async () => {
    const detached = document.implementation.createHTMLDocument();
    vi.spyOn(detached, "hasFocus").mockReturnValue(true);
    const unregister = registerPopupDocument(detached);
    await leave();
    copy(TRACE);
    focused = false;
    await comeBack();
    unregister();
    expect(tabs()).toHaveLength(1);
  });

  it("survives a clipboard without text", async () => {
    copy(null);
    await leave();
    await comeBack();
    await leave();
    copy(TRACE);
    await comeBack();
    await leave();
    copy(null);
    await comeBack();
    expect(tabs()).toHaveLength(1);
  });

  it("waits for the user when the dialog is open, and needs a project", async () => {
    useStackTraces.setState({ dialog: "" });
    await leave();
    copy(TRACE);
    await comeBack();
    useStackTraces.setState({ dialog: null });
    useProject.setState({ project: null });
    await leave();
    copy(jdk25Sync);
    await comeBack();
    expect(tabs()).toEqual([]);
  });

  it("does not read the clipboard while the option is off", async () => {
    setDetectsCopiedTraces(false);
    await leave();
    copy(TRACE);
    await comeBack();
    expect(app.reads).toBe(0);
    expect(tabs()).toEqual([]);
  });

  it("reads the text only when the clipboard changed and has a change count", async () => {
    await leave();
    await comeBack();
    expect(app.reads).toBe(count === null ? 2 : 0);
  });

  it("does nothing after the feature is disposed", async () => {
    await leave();
    copy(TRACE);
    app.handlers.get("ide://application-activated")!();
    stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(tabs()).toEqual([]);
  });
});

describe("the option in the dialog", () => {
  const box = () => screen.queryByRole("checkbox", { name: /^Automatically detect and analyze thread dumps/ });

  it("is off by default and kept as soon as it changes", () => {
    localStorage.clear();
    useStackTraces.setState({ dialog: "" });
    render(<StackTraceDialogOverlay />);
    expect(box()).toHaveProperty("checked", false);
    fireEvent.click(box()!);
    expect(detectsCopiedTraces()).toBe(true);
    fireEvent.click(box()!);
    expect(detectsCopiedTraces()).toBe(false);
  });

  it("is hidden where the clipboard cannot be read without asking", () => {
    app.desktop = false;
    useStackTraces.setState({ dialog: "" });
    render(<StackTraceDialogOverlay />);
    expect(box()).toBeNull();
    app.handlers.clear();
    watchCopiedTraces()();
    expect(app.handlers.size).toBe(0);
  });
});
