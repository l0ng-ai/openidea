import { afterEach, describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import type { PluginInfo } from "@/bindings";
import { registerAction } from "@/platform/actions";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { installFocusScopeTracking } from "@/ui/focusScope";
import { installFocusTracking } from "@/workbench/focus";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { usePlugins } from "../store";
import { FRAME_TAG, frameDocument } from "../views/frame";
import { WebView } from "../views/WebView";

let uninstall = () => {};
afterEach(() => {
  uninstall();
  setPluginsBackend(null);
  usePlugins.setState({ plugins: [] });
  useKeymap.setState({ overrides: {} });
  Reflect.deleteProperty(navigator, "userActivation");
  vi.restoreAllMocks();
});

/** What a browser reports after the user's own input in the frame (`isActive`), or long after it. */
function reportUserActivation(isActive: boolean) {
  Object.defineProperty(navigator, "userActivation", { configurable: true, value: { isActive } });
}

async function mount(capabilities: { id: string; granted: boolean }[]) {
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank" });
  usePlugins.setState({
    plugins: [{ id: "evil.view", hasCode: false, enabled: true, capabilities } as unknown as PluginInfo],
  });
  const view = render(<WebView pluginId="evil.view" view="v" label="V" />);
  const frame = await waitFor(() => {
    const found = view.container.querySelector("iframe");
    expect(found).not.toBeNull();
    return found!;
  });
  return frame;
}

/** What page script in the frame can post at any time, with no user gesture. */
function pass(frame: HTMLIFrameElement, key: KeyboardEventInit) {
  window.dispatchEvent(new MessageEvent("message", { data: { tag: FRAME_TAG, key }, source: frame.contentWindow }));
}

const SAVE = { key: "s", code: "KeyS", metaKey: true };
const RUN = { key: "F10", code: "F10", shiftKey: true };

function bind() {
  const save = vi.fn();
  const run = vi.fn();
  registerAction({ id: "file.save", title: "Save", run: save });
  registerAction({ id: "t.runSelected", title: "Run 'app'", run });
  useKeymap.setState({ overrides: { "file.save": ["Meta+S"], "t.runSelected": ["Shift+F10"] } });
  uninstall = installKeyboardDispatcher(window);
  return { save, run };
}

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("keys a plugin web view passes on", () => {
  it("run nothing while the user is not in the frame", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { save, run } = bind();
    const frame = await mount([]);
    pass(frame, SAVE);
    pass(frame, RUN);
    await flush();
    expect(save).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("run nothing while the window has no focus", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const { save } = bind();
    const frame = await mount([]);
    frame.focus();
    pass(frame, SAVE);
    await flush();
    expect(save).not.toHaveBeenCalled();
  });

  it("run a safe action, and only a safe one, for a plugin without ide.commands", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { save, run } = bind();
    const frame = await mount([{ id: "clipboard", granted: true }]);
    frame.focus();
    expect(document.activeElement).toBe(frame);
    pass(frame, SAVE);
    pass(frame, RUN);
    await flush();
    expect(save).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });

  it("run any bound action for a plugin granted ide.commands, but still only while the user is in the frame", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { run } = bind();
    const frame = await mount([{ id: "ide.commands", granted: true }]);
    pass(frame, RUN);
    await flush();
    expect(run).not.toHaveBeenCalled();
    frame.focus();
    pass(frame, RUN);
    await flush();
    expect(run).toHaveBeenCalledOnce();
  });

  it("run nothing when the user has not touched the frame lately, even if the page took the focus", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    reportUserActivation(false);
    const { save } = bind();
    const frame = await mount([]);
    // The page can call focus() on itself; it cannot give itself user activation.
    frame.focus();
    expect(document.activeElement).toBe(frame);
    pass(frame, SAVE);
    await flush();
    expect(save).not.toHaveBeenCalled();
  });

  it("run a safe action right after the user pressed a key in the frame", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    reportUserActivation(true);
    const { save } = bind();
    const frame = await mount([]);
    frame.focus();
    pass(frame, SAVE);
    await flush();
    expect(save).toHaveBeenCalledOnce();
  });

  it("do not run any bound action for a plugin whose ide.commands is declared but not granted", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { run } = bind();
    const frame = await mount([{ id: "ide.commands", granted: false }]);
    frame.focus();
    pass(frame, RUN);
    await flush();
    expect(run).not.toHaveBeenCalled();
  });

  it("reports iframe focus to the host only while the frame actually holds window focus", async () => {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank" });
    usePlugins.setState({
      plugins: [{ id: "k8s.view", hasCode: false, enabled: true, capabilities: [] } as unknown as PluginInfo],
    });
    const calls: Array<[string | null, boolean]> = [];
    const disposeScope = installFocusScopeTracking();
    const disposeFocus = installFocusTracking((id, editor) => calls.push([id, editor]));
    try {
      const view = render(
        <section data-toolwindow="plugin.k8s.view" data-focus-scope="">
          <WebView pluginId="k8s.view" view="v" label="Kubernetes" />
        </section>,
      );
      const frame = await waitFor(() => {
        const found = view.container.querySelector("iframe");
        expect(found).not.toBeNull();
        return found!;
      });
      const scope = view.container.querySelector('[data-toolwindow="plugin.k8s.view"]')!;

      // Spoofed focus message while another element has focus is ignored.
      window.dispatchEvent(
        new MessageEvent("message", { data: { tag: FRAME_TAG, focus: true }, source: frame.contentWindow }),
      );
      expect(calls).toEqual([]);
      expect(scope).not.toHaveAttribute("data-focus-active");

      // Ignored when the window itself does not have focus.
      frame.focus();
      calls.length = 0;
      hasFocus.mockReturnValue(false);
      window.dispatchEvent(
        new MessageEvent("message", { data: { tag: FRAME_TAG, focus: true }, source: frame.contentWindow }),
      );
      expect(calls).toEqual([]);

      // Accepted once the frame is activeElement and the window has focus.
      hasFocus.mockReturnValue(true);
      window.dispatchEvent(
        new MessageEvent("message", { data: { tag: FRAME_TAG, focus: true }, source: frame.contentWindow }),
      );
      expect(calls).toEqual([["plugin.k8s.view", false]]);
      expect(scope).toHaveAttribute("data-focus-active", "");
    } finally {
      disposeFocus();
      disposeScope();
    }
  });

  it("synchronously captures and forwards Ctrl+Tab / Ctrl+Shift+Tab in frame-bridge without touching plain Tab", async () => {
    const script = /<script>([\s\S]*)<\/script>/.exec(frameDocument("", { dark: true, vars: {} }))![1]!;
    const parent = { postMessage: vi.fn() };
    const captureListeners: Array<(e: unknown) => void> = [];
    const bubbleListeners: Array<(e: unknown) => void> = [];
    const root = document.createElement("html");
    const frameWindow = {
      parent,
      addEventListener: (type: string, fn: (e: unknown) => void, capture?: boolean) => {
        if (type !== "keydown") return;
        (capture ? captureListeners : bubbleListeners).push(fn);
      },
      openidea: undefined as unknown,
    };
    new Function("window", "document", script)(frameWindow, {
      documentElement: root,
      activeElement: root,
      querySelector: () => null,
    });

    const fire = (init: Partial<KeyboardEvent>) => {
      let defaultPrevented = false;
      let stopped = false;
      const event = {
        key: "Tab",
        code: "Tab",
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        repeat: false,
        isComposing: false,
        ...init,
        get defaultPrevented() {
          return defaultPrevented;
        },
        preventDefault() {
          defaultPrevented = true;
        },
        stopImmediatePropagation() {
          stopped = true;
        },
      };
      for (const fn of captureListeners) {
        fn(event);
        if (stopped) break;
      }
      if (!stopped) {
        for (const fn of bubbleListeners) fn(event);
      }
      return { defaultPrevented, stopped };
    };

    // Ctrl+Tab is prevented and forwarded synchronously, before any page handler or timer runs.
    const ctrlTab = fire({ ctrlKey: true });
    expect(ctrlTab).toEqual({ defaultPrevented: true, stopped: true });
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    expect(parent.postMessage).toHaveBeenCalledWith(
      {
        tag: FRAME_TAG,
        key: { key: "Tab", code: "Tab", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, repeat: false },
      },
      "*",
    );

    // Ctrl+Shift+Tab works the same way.
    parent.postMessage.mockClear();
    const ctrlShiftTab = fire({ ctrlKey: true, shiftKey: true });
    expect(ctrlShiftTab).toEqual({ defaultPrevented: true, stopped: true });
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    expect(parent.postMessage).toHaveBeenCalledWith(
      {
        tag: FRAME_TAG,
        key: { key: "Tab", code: "Tab", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true, repeat: false },
      },
      "*",
    );

    // Plain Tab and Shift+Tab remain untouched for the plugin page.
    parent.postMessage.mockClear();
    expect(fire({})).toEqual({ defaultPrevented: false, stopped: false });
    expect(fire({ shiftKey: true })).toEqual({ defaultPrevented: false, stopped: false });
    // Alt+Tab / Meta+Tab are not intercepted in capture phase.
    expect(fire({ altKey: true })).toEqual({ defaultPrevented: false, stopped: false });
    expect(fire({ metaKey: true })).toEqual({ defaultPrevented: false, stopped: false });
    expect(parent.postMessage).not.toHaveBeenCalled();

    // Ensure no delayed duplicate postMessage fires for Ctrl+Tab.
    await new Promise((r) => setTimeout(r, 10));
    expect(parent.postMessage).toHaveBeenCalledTimes(2); // only Alt+Tab and Meta+Tab from bubble timer
  });

  it("runs navigate.switcher when Ctrl+Tab is forwarded from a plugin web view", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    reportUserActivation(true);
    const switcher = vi.fn();
    registerAction({ id: "navigate.switcher", title: "Switcher", run: switcher });
    useKeymap.setState({ overrides: { "navigate.switcher": ["Ctrl+Tab"] } });
    uninstall = installKeyboardDispatcher(window);
    const frame = await mount([]);
    frame.focus();
    pass(frame, { key: "Tab", code: "Tab", ctrlKey: true });
    await flush();
    expect(switcher).toHaveBeenCalledOnce();
  });
});
