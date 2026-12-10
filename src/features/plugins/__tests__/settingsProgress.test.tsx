import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PluginEvent, PluginsSnapshot } from "@/bindings";
import { SettingsLayout } from "@/features/settings/dialog/SettingsDialog";
import { useSettingsDialog } from "@/features/settings/model/staging";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { mountEarlyProgress, SettingsLoadingProgress } from "../earlyProgressSkin";
import { pluginStartup } from "../pluginStartup";
import { defineUiPoint, uiPoint } from "../projection";
import { activateSettingsPages } from "../settingsPages";
import { usePlugins } from "../store";
import { syncPluginProjection } from "../themeRuntime";
import { FRAME_TAG } from "../views/frame";
import { clearPendingViewMessages } from "../views/viewStore";

async function setupPlugins(surface: "settings-loading" | "project-opening" = "settings-loading") {
  const backend = createMemoryPluginsBackend();
  const original = await backend.list();
  const pluginId = "skin.settings";
  const snapshot: PluginsSnapshot = {
    plugins: [{ ...original.plugins[0]!, id: pluginId }],
    activeTheme: null,
    ui: [
      {
        pluginId,
        point: "progressBar",
        key: "runner",
        decl: { id: "runner", width: 120, height: 20, surfaces: [surface] },
      },
      { pluginId, point: "commands", key: "open", decl: { id: "open", title: "Open" } },
    ],
  };
  let finishLoading!: (snapshot: PluginsSnapshot) => void;
  const pending = new Promise<PluginsSnapshot>((resolve) => (finishLoading = resolve));
  let notify: ((e: PluginEvent) => void) | undefined;
  const unsubscribe = vi.fn(() => (notify = undefined));
  const onEvent = vi.fn((handler: (e: PluginEvent) => void) => {
    notify = handler;
    return unsubscribe;
  });
  const list = vi.fn(() => {
    expect(notify).toBeDefined();
    return pending;
  });
  setPluginsBackend({ ...backend, onEvent, list, webPageUrl: async () => "about:blank" });
  return {
    pluginId,
    list,
    onEvent,
    unsubscribe,
    finishLoading: () => finishLoading(snapshot),
    emit: (event: PluginEvent) => notify?.(event),
  };
}

function setupSplash() {
  const splash = document.createElement("div");
  splash.id = "splash";
  splash.innerHTML = '<div class="splash-progress"><div class="splash-bar" role="progressbar"><i></i></div></div>';
  document.body.append(splash);
  return splash;
}

async function progressFrame(root: ParentNode) {
  return waitFor(() => {
    const frame = root.querySelector("iframe");
    expect(frame).not.toBeNull();
    return frame!;
  });
}

function ready(frame: HTMLIFrameElement) {
  fireEvent.load(frame);
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        data: { tag: FRAME_TAG, op: "progress.ready", call: 1 },
      }),
    );
  });
}

afterEach(async () => {
  await act(async () => {
    document.getElementById("splash")?.remove();
    window.dispatchEvent(new Event("pagehide"));
  });
  cleanup();
  useSettingsDialog.setState({ pagesLoading: false });
  usePlugins.setState(usePlugins.getInitialState());
  clearPendingViewMessages();
  setPluginsBackend(null);
});

it("keeps the native splash fill until ready and retains one channel and skin during Settings activation", async () => {
  const backend = await setupPlugins();
  const splash = setupSplash();
  const slot = splash.querySelector(".splash-progress")!;
  const native = slot.querySelector(".splash-bar > i");
  act(() => mountEarlyProgress("settings-loading"));
  expect(backend.list).toHaveBeenCalledTimes(1);
  expect(slot.hasAttribute("data-skin-ready")).toBe(false);
  expect(uiPoint("commands")).toBeUndefined();
  await act(async () => backend.finishLoading());
  const frame = await progressFrame(slot);
  expect(slot.hasAttribute("data-skin-ready")).toBe(false);
  ready(frame);
  expect(slot.hasAttribute("data-skin-ready")).toBe(true);
  expect(slot.querySelector(".splash-bar > i")).toBe(native);

  const receive = vi.spyOn(frame.contentWindow!, "postMessage");
  let deactivate!: () => void;
  act(() => {
    deactivate = activateSettingsPages();
    backend.emit({ type: "viewMessage", pluginId: backend.pluginId, view: "runner", message: "actor reply" });
  });
  expect(uiPoint("commands")).toBeDefined();
  expect(backend.list).toHaveBeenCalledTimes(1);
  expect(backend.onEvent).toHaveBeenCalledTimes(1);
  expect(slot.querySelector("iframe")).toBe(frame);
  expect(receive).toHaveBeenCalledWith({ tag: FRAME_TAG, text: "actor reply" }, "*", []);

  await act(async () => splash.classList.add("splash-out"));
  expect(slot.hasAttribute("data-skin-ready")).toBe(true);
  expect(frame.parentElement?.getAttribute("aria-valuenow")).toBe("100");
  await act(async () => splash.remove());
  expect(slot.querySelector("iframe")).toBeNull();
  expect(slot.hasAttribute("data-skin-ready")).toBe(false);
  expect(backend.unsubscribe).not.toHaveBeenCalled();

  act(deactivate);
  expect(backend.unsubscribe).toHaveBeenCalledTimes(1);
});

it("keeps the native indicator through a fast Settings fade while the plugin list is still pending", async () => {
  const backend = await setupPlugins();
  const splash = setupSplash();
  act(() => mountEarlyProgress("settings-loading"));
  await act(async () => splash.classList.add("splash-out"));
  await act(async () => backend.finishLoading());
  expect(splash.querySelector(".splash-progress-skin")).toBeNull();
  expect(splash.querySelector(".splash-bar > i")).not.toBeNull();
  expect(backend.unsubscribe).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  "keeps the project splash frame across the full projection (early first: %s)",
  async (earlyFirst) => {
    const backend = await setupPlugins("project-opening");
    const splash = setupSplash();
    const point = vi.fn();
    const start = () => {
      const undefine = defineUiPoint("commands", { project: point });
      const stop = pluginStartup().extend(syncPluginProjection, () => {});
      return () => {
        stop();
        undefine();
      };
    };
    const mount = () => act(() => mountEarlyProgress("project-opening"));
    let stop: (() => void) | undefined;
    try {
      if (!earlyFirst) act(() => (stop = start()));
      mount();
      await act(async () => backend.finishLoading());
      const frame = await progressFrame(splash);
      ready(frame);
      const receive = vi.spyOn(frame.contentWindow!, "postMessage");
      const emit = (message: string) =>
        act(() => backend.emit({ type: "viewMessage", pluginId: backend.pluginId, view: "runner", message }));
      emit("before");
      if (earlyFirst) act(() => (stop = start()));
      emit("after");
      expect(splash.querySelector("iframe")).toBe(frame);
      expect(receive.mock.calls.flatMap(([data]) => (data.text ? [data.text] : []))).toEqual(["before", "after"]);
      expect(backend.onEvent).toHaveBeenCalledTimes(1);
      expect(backend.list).toHaveBeenCalledTimes(1);
      expect(point).toHaveBeenCalledTimes(1);

      await act(async () => splash.classList.add("splash-out"));
      expect(frame.parentElement?.getAttribute("data-ready")).toBe("true");
      expect(frame.parentElement?.hasAttribute("aria-valuenow")).toBe(false);
      await act(async () => splash.remove());
      expect(splash.querySelector("iframe")).toBeNull();
      expect(backend.unsubscribe).not.toHaveBeenCalled();
    } finally {
      act(() => stop?.());
    }
  },
);

it("keeps the Settings loading spinner and text until the skin is ready, then removes the skin with the loading state", async () => {
  const backend = await setupPlugins();
  const deactivate = activateSettingsPages();
  useSettingsDialog.setState({ pagesLoading: true });
  try {
    const { container } = render(<SettingsLayout LoadingProgress={SettingsLoadingProgress} />);
    expect(screen.getByRole("status", { name: "Loading" })).toBeTruthy();
    expect(screen.getByText("Loading…")).toBeTruthy();
    await act(async () => backend.finishLoading());
    const frame = await progressFrame(container);
    expect(screen.getByRole("status", { name: "Loading" })).toBeTruthy();
    ready(frame);
    expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();
    expect(screen.getByRole("progressbar", { name: "Loading…" }).contains(frame)).toBe(true);
    expect(screen.getByText("Loading…")).toBeTruthy();
    act(() => useSettingsDialog.setState({ pagesLoading: false }));
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  } finally {
    act(deactivate);
  }
});
