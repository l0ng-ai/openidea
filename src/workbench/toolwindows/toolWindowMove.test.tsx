import { readFileSync } from "node:fs";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Window as NativeWindow } from "@tauri-apps/api/window";
import { Webview } from "@tauri-apps/api/webview";
import { executeAction } from "@/platform/actions";
import { usePlatform } from "@/platform/platformInfo";
import { registerToolWindow } from "../contributions";
import { installToolWindowActions } from "./actions";
import { ToolWindowSurface } from "./DetachedToolWindow";
import {
  isDetachedMode,
  loadToolWindowLayout,
  resetToolWindowLayout,
  showToolWindow,
  useToolWindowLayout,
  viewModeOf,
  type ToolWindowViewMode,
} from "./store";

vi.mock("@/platform/auxWindow", () => ({ windowLabel: () => "main" }));

const id = "guarded-plugin";
const popupSource = readFileSync("public/tool-window.js", "utf8");
const disposers: Array<() => void> = [];

beforeEach(() => {
  localStorage.clear();
  resetToolWindowLayout();
  usePlatform.setState({ os: "windows" });
  disposers.push(registerToolWindow({ id, title: "Plugin", icon: "folder", anchor: "left", component: () => null }));
  loadToolWindowLayout("move-test");
  showToolWindow(id);
  disposers.push(installToolWindowActions());
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  for (const stop of disposers.splice(0).reverse()) stop();
  vi.restoreAllMocks();
});

function Panel() {
  const mode = useToolWindowLayout((state) => {
    const value = viewModeOf(id, state.viewModes);
    return isDetachedMode(value) && state.detached.includes(id) ? value : undefined;
  });
  return (
    <ToolWindowSurface id={id} title="Plugin" mode={mode}>
      <iframe data-plugin-frame="" sandbox="allow-scripts" title="Plugin content" />
    </ToolWindowSurface>
  );
}

function popup() {
  const outer = document.createElement("iframe");
  document.body.append(outer);
  const host = outer.contentWindow!;
  host.document.body.innerHTML = '<main id="tool-window"></main>';
  new Function("window", "document", popupSource)(host, host.document);
  vi.spyOn(host, "close").mockImplementation(() => {});
  const result = {
    host,
    doc: host.document,
    closeRequested: undefined as undefined | ((event: { preventDefault(): void }) => void),
    native: {
      destroy: vi.fn().mockResolvedValue(undefined),
      once: vi.fn().mockResolvedValue(() => {}),
      onCloseRequested: vi.fn(async (callback: (event: { preventDefault(): void }) => void) => {
        result.closeRequested = callback;
        return () => {};
      }),
    },
  };
  disposers.push(() => outer.remove());
  return result;
}

async function setup(count = 2) {
  const popups = Array.from({ length: count }, popup);
  const open = vi.spyOn(window, "open").mockImplementation(() => popups[open.mock.calls.length - 1]?.host ?? null);
  vi.spyOn(NativeWindow, "getByLabel").mockImplementation(
    async () => (popups[open.mock.calls.length - 1]?.native as unknown as NativeWindow) ?? null,
  );
  vi.spyOn(Webview, "getByLabel").mockResolvedValue({
    setZoom: vi.fn().mockResolvedValue(undefined),
  } as unknown as Webview);
  const view = render(<Panel />);
  disposers.push(() => view.unmount());
  const frame = view.getByTitle("Plugin content") as HTMLIFrameElement;
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return { popups, open, frame };
}

async function request(frame: HTMLIFrameElement, mode: ToolWindowViewMode) {
  const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
  post.mockClear();
  let accepted = false;
  await act(async () => {
    accepted = await executeAction("toolwindow.viewMode." + mode, id);
  });
  expect(accepted).toBe(true);
  expect(post).toHaveBeenCalled();
  const token = (post.mock.lastCall![0] as { prepareMove: string }).prepareMove;
  return { post, token };
}

async function reply(frame: HTMLIFrameElement, token: string, ok = true) {
  await act(async () => {
    frame.ownerDocument.defaultView!.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        data: { tag: "openidea-view", movePrepared: token, ok, error: ok ? undefined : "checkpoint failed" },
      }),
    );
  });
}

it("the real menu action returns before checkpointing and moves dock -> popup -> another popup -> dock only after ACK", async () => {
  const { frame, popups, open } = await setup();
  const surface = frame.parentElement!;
  const first = await request(frame, "window");
  expect(viewModeOf(id)).toBe("dockPinned");
  expect(frame.ownerDocument).toBe(document);
  expect(surface.inert).toBe(true);
  expect(open).not.toHaveBeenCalled();
  await reply(frame, first.token);
  await waitFor(() => expect(frame.ownerDocument).toBe(popups[0]!.doc));
  expect(viewModeOf(id)).toBe("window");
  expect(surface.inert).toBe(false);

  const second = await request(frame, "float");
  expect(viewModeOf(id)).toBe("window");
  expect(frame.ownerDocument).toBe(popups[0]!.doc);
  expect(popups[0]!.native.destroy).not.toHaveBeenCalled();
  await reply(frame, second.token);
  await waitFor(() => expect(frame.ownerDocument).toBe(popups[1]!.doc));
  expect(viewModeOf(id)).toBe("float");
  expect(popups[0]!.native.destroy).toHaveBeenCalledOnce();

  const third = await request(frame, "dockPinned");
  expect(frame.ownerDocument).toBe(popups[1]!.doc);
  expect(popups[1]!.native.destroy).not.toHaveBeenCalled();
  await reply(frame, third.token);
  await waitFor(() => expect(frame.ownerDocument).toBe(document));
  expect(viewModeOf(id)).toBe("dockPinned");
  expect(popups[1]!.native.destroy).toHaveBeenCalledOnce();
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
});

it("keeps native close open on checkpoint failure, then hides and reopens in the preferred mode", async () => {
  const { frame, popups } = await setup(2);
  const first = await request(frame, "window");
  await reply(frame, first.token);
  await waitFor(() => expect(frame.ownerDocument).toBe(popups[0]!.doc));
  const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
  const preventDefault = vi.fn();
  await act(async () => {
    popups[0]!.closeRequested!({ preventDefault });
  });
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(popups[0]!.native.destroy).not.toHaveBeenCalled();
  let token = (post.mock.lastCall![0] as { prepareMove: string }).prepareMove;
  await reply(frame, token, false);
  expect(viewModeOf(id)).toBe("window");
  expect(frame.ownerDocument).toBe(popups[0]!.doc);
  expect(frame.parentElement!.inert).toBe(false);
  expect(popups[0]!.native.destroy).not.toHaveBeenCalled();

  await act(async () => {
    popups[0]!.closeRequested!({ preventDefault });
  });
  token = (post.mock.lastCall![0] as { prepareMove: string }).prepareMove;
  await reply(frame, token);
  await waitFor(() => expect(frame.ownerDocument).toBe(document));
  expect(viewModeOf(id)).toBe("window");
  expect(useToolWindowLayout.getState().detached).not.toContain(id);
  expect(popups[0]!.native.destroy).toHaveBeenCalledOnce();
  const reopen = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
  await act(async () => {
    showToolWindow(id);
  });
  expect(frame.ownerDocument).toBe(document);
  token = (reopen.mock.lastCall![0] as { prepareMove: string }).prepareMove;
  await reply(frame, token);
  await waitFor(() => expect(frame.ownerDocument).toBe(popups[1]!.doc));
  expect(viewModeOf(id)).toBe("window");
});

it("cancels obsolete mode requests and ignores their late ACK while retaining the input barrier", async () => {
  const { frame, popups, open } = await setup(1);
  const first = await request(frame, "window");
  const second = await request(frame, "float");
  expect(frame.parentElement!.inert).toBe(true);
  await reply(frame, first.token);
  expect(viewModeOf(id)).toBe("dockPinned");
  expect(open).not.toHaveBeenCalled();
  expect(frame.parentElement!.inert).toBe(true);
  await reply(frame, second.token);
  await waitFor(() => expect(frame.ownerDocument).toBe(popups[0]!.doc));
  expect(viewModeOf(id)).toBe("float");
  expect(frame.parentElement!.inert).toBe(false);
});

it("a blocked popup returns to dock without moving or reloading the original frame", async () => {
  const { frame, open } = await setup(0);
  const originalWindow = frame.contentWindow;
  const first = await request(frame, "window");
  await reply(frame, first.token);
  expect(open).toHaveBeenCalledOnce();
  expect(frame.ownerDocument).toBe(document);
  expect(frame.contentWindow).toBe(originalWindow);
  await waitFor(() => expect(viewModeOf(id)).toBe("dockPinned"));
  expect(frame.contentWindow).toBe(originalWindow);
});
