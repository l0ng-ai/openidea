import { render, waitFor } from "@testing-library/react";
import { createElement, useCallback, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { executeAction, getAction, registerAction } from "@/platform/actions";
import { emitLocalIdeEvent, onIdeEvent } from "@/platform/ipc";
import {
  loadLazyRunConfigTypes,
  registerLazyRunConfigTypeLoader,
  registerToolWindow,
  useContributions,
} from "@/workbench/contributions";
import { ToolWindowView } from "@/workbench/toolwindows/ToolWindows";
import { lazyFeature } from "./lazyFeature";

describe("lazyFeature", () => {
  it("registers tool window stubs synchronously and loads the real feature when mounted", async () => {
    const activated = vi.fn();
    const realDispose = vi.fn();
    const load = vi.fn(async () => ({
      activate: () => {
        activated();
        const stopTw = registerToolWindow({
          id: "testLazyTw",
          title: "Lazy Real",
          icon: "toolwindow-debug",
          anchor: "bottom",
          component: () => createElement("div", null, "real-tw-content"),
        });
        return () => {
          stopTw();
          realDispose();
        };
      },
    }));

    const dispose = lazyFeature({
      id: "test-lazy-tw",
      load,
      toolWindows: [
        {
          id: "testLazyTw",
          title: "Lazy Stub",
          icon: "toolwindow-debug",
          anchor: "bottom",
        },
      ],
    })();

    try {
      expect(load).not.toHaveBeenCalled();
      const stub = useContributions.getState().toolWindows.get("testLazyTw");
      expect(stub?.icon).toBe("toolwindow-debug");

      const { unmount } = render(createElement(stub!.component, { id: "testLazyTw" }));
      await waitFor(() => expect(activated).toHaveBeenCalledTimes(1));
      expect(useContributions.getState().toolWindows.get("testLazyTw")?.title).toBe("Lazy Real");
      unmount();
    } finally {
      dispose();
    }

    expect(realDispose).toHaveBeenCalledTimes(1);
    expect(useContributions.getState().toolWindows.has("testLazyTw")).toBe(false);
  });

  it("loads on stub action or actionPrefix execution and delegates to the real action", async () => {
    const ran = vi.fn();
    const load = vi.fn(async () => ({
      activate: () => {
        const d1 = registerAction({
          id: "testLazy.stubbed",
          title: "Stubbed",
          run: ({ arg }) => ran("stubbed", arg),
        });
        const d2 = registerAction({
          id: "testLazy.hiddenInternal",
          title: "Hidden",
          hidden: true,
          run: ({ arg }) => ran("hidden", arg),
        });
        return () => {
          d1();
          d2();
        };
      },
    }));

    const dispose = lazyFeature({
      id: "test-lazy-actions",
      load,
      actions: [{ id: "testLazy.stubbed", title: "Stubbed" }],
      actionPrefixes: ["testLazy."],
    })();

    try {
      expect(getAction("testLazy.stubbed")).toBeDefined();
      expect(load).not.toHaveBeenCalled();

      await executeAction("testLazy.hiddenInternal", 42);
      expect(load).toHaveBeenCalledTimes(1);
      expect(ran).toHaveBeenCalledWith("hidden", 42);

      await executeAction("testLazy.stubbed", "ok");
      expect(load).toHaveBeenCalledTimes(1);
      expect(ran).toHaveBeenCalledWith("stubbed", "ok");
    } finally {
      dispose();
    }
    expect(getAction("testLazy.stubbed")).toBeUndefined();
    expect(getAction("testLazy.hiddenInternal")).toBeUndefined();
  });

  it("loads on matching IdeEvent and replays the buffered event after activation", async () => {
    const received: string[] = [];
    const load = vi.fn(async () => ({
      activate: () =>
        onIdeEvent("dbSourcesChanged", () => {
          received.push("dbSourcesChanged");
        }),
    }));

    const dispose = lazyFeature({
      id: "test-lazy-event",
      load,
      ideEvents: ["dbSourcesChanged"],
    })();

    try {
      emitLocalIdeEvent({ type: "dbSourcesChanged" });
      await waitFor(() => expect(received).toEqual(["dbSourcesChanged"]));
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it("loads lazily registered run configuration type loaders on demand", async () => {
    const loader = vi.fn(async () => {});
    const off = registerLazyRunConfigTypeLoader(loader);
    try {
      await loadLazyRunConfigTypes();
      expect(loader).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
    await loadLazyRunConfigTypes();
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("remounts ToolWindowView header cleanly when a lazy tool window swaps in a hook-based headerMenu", async () => {
    function useRealHeaderMenu() {
      const [label] = useState("Real Option");
      const run = useCallback(() => {}, []);
      return [{ label, run }];
    }

    const dispose = lazyFeature({
      id: "test-lazy-header-menu",
      load: async () => ({
        activate: () =>
          registerToolWindow({
            id: "testLazyHeaderTw",
            title: "Lazy Header Real",
            icon: "toolwindow-database",
            anchor: "right",
            headerMenu: useRealHeaderMenu,
            component: () => createElement("div", null, "loaded-body"),
          }),
      }),
      toolWindows: [
        {
          id: "testLazyHeaderTw",
          title: "Lazy Header Stub",
          icon: "toolwindow-database",
          anchor: "right",
        },
      ],
    })();

    function Harness() {
      const tw = useContributions((s) => s.toolWindows.get("testLazyHeaderTw"));
      return tw ? createElement(ToolWindowView, { tw, hidden: false }) : null;
    }

    try {
      const { getByText, unmount } = render(createElement(Harness));
      await waitFor(() => expect(getByText("loaded-body")).toBeTruthy());
      expect(getByText("Lazy Header Real")).toBeTruthy();
      unmount();
    } finally {
      dispose();
    }
  });
});
