import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useState } from "react";
import { registerEditorKind, type EditorInput } from "@/workbench/contributions";
import { useTabs } from "../controller";
import { changeSplitOrientation, removePane, splitPane, type Tab } from "../model/tabs";
import { EditorAreaView } from "./EditorArea";

vi.mock("../controller", async (original) => ({
  ...(await original<object>()),
  editorController: () => ({ publishContext: vi.fn(), tabMenu: () => [] }),
}));
vi.mock("./TextEditorHost", () => ({
  TextEditorHost: () => <input aria-label="Source" />,
}));
vi.mock("./FindBar", () => ({ FindBar: () => null }));
vi.mock("./Banner", () => ({
  EditorBanners: () => null,
  VirtualBanner: () => null,
}));
vi.mock("./StatusItems", () => ({ CodeBreadcrumbs: () => null }));

const mounts: string[] = [];
const renders: string[] = [];
function Kept({ input }: { input: EditorInput }) {
  const name = input.key;
  useState(() => mounts.push(name));
  renders.push(name);
  return <div data-testid={name}>{name}</div>;
}
const disposers = [
  registerEditorKind({
    kind: "kept",
    component: Kept,
    title: (i) => i.key,
    keepAlive: true,
  }),
  registerEditorKind({ kind: "plain", component: Kept, title: (i) => i.key }),
];

/** Shown, or kept mounted behind the shown tab (its rendering skipped). */
const shown = (id: string) => !screen.getByTestId(id).closest("[aria-hidden]");

const tab = (id: string, kind: string): Tab => ({
  id,
  input: { kind, key: id },
  preview: false,
  pinned: false,
});
const original = useTabs.getState();

function show(tabs: Tab[], active: string) {
  act(() =>
    useTabs.setState((s) => {
      const mru = [active, ...(s.panes.p1?.mru ?? []).filter((id) => id !== active && tabs.some((t) => t.id === id))];
      return {
        layout: { kind: "pane", paneId: "p1" },
        panes: { p1: { id: "p1", tabs, active, mru } },
        activePane: "p1",
        closed: [],
      };
    }),
  );
}

afterEach(() => {
  cleanup();
  mounts.length = 0;
  renders.length = 0;
  useTabs.setState(original, true);
});
afterAll(() => disposers.forEach((d) => d()));

describe("keep-alive editor kinds", () => {
  it("keep their recent tabs mounted and hidden while another tab is active", () => {
    const tabs = [tab("a", "kept"), tab("b", "kept"), tab("c", "plain")];
    show(tabs, "a");
    render(<EditorAreaView />);
    show(tabs, "b");
    show(tabs, "c");
    expect(shown("a")).toBe(false);
    expect(shown("b")).toBe(false);
    expect(shown("c")).toBe(true);
    show(tabs, "a");
    show(tabs, "c");
    // Only the plain tab is built again; the kept ones are shown as they were.
    expect(mounts).toEqual(["a", "b", "c", "c"]);
    expect(screen.queryAllByTestId("c")).toHaveLength(1);
  });

  it("let the least recently used kept tabs go beyond the limit", () => {
    const tabs = Array.from({ length: 7 }, (_, i) => tab(`k${i}`, "kept"));
    show(tabs, "k0");
    render(<EditorAreaView />);
    for (const t of tabs) show(tabs, t.id);
    expect(screen.queryByTestId("k0")).toBeNull();
    expect(screen.queryByTestId("k1")).toBeNull();
    expect(shown("k2")).toBe(false);
    expect(shown("k6")).toBe(true);
  });

  it("clears a kept tab's selection on hide while keeping data-selection for one frame so WebKit clears the highlight", () => {
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
    const caf = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
      frames.length = 0;
    });
    try {
      const tabs = [tab("a", "kept"), tab("b", "plain")];
      show(tabs, "a");
      render(<EditorAreaView />);
      const node = screen.getByTestId("a").firstChild!;
      const wrapper = screen.getByTestId("a").parentElement!;
      const sel = window.getSelection()!;
      sel.setBaseAndExtent(node, 0, node, 1);
      act(() => {
        document.dispatchEvent(new Event("selectionchange"));
      });
      expect(wrapper).toHaveAttribute("data-selection");

      show(tabs, "b");
      expect(shown("a")).toBe(false);
      expect(sel.rangeCount).toBe(0);
      expect(wrapper).toHaveAttribute("data-selection");

      act(() => {
        document.dispatchEvent(new Event("selectionchange"));
      });
      expect(wrapper).toHaveAttribute("data-selection");
      act(() => frames.shift()?.(performance.now()));
      expect(wrapper).toHaveAttribute("data-selection");
      act(() => frames.shift()?.(performance.now()));
      expect(wrapper).not.toHaveAttribute("data-selection");
    } finally {
      raf.mockRestore();
      caf.mockRestore();
      window.getSelection()?.removeAllRanges();
    }
  });

  it("keeps existing pane DOM and kept tabs mounted without re-rendering when splitting and closing a split", () => {
    const tabs = [tab("a", "kept"), tab("b", "kept"), tab("c", "kept")];
    show(tabs, "a");
    render(<EditorAreaView />);
    show(tabs, "b");
    show(tabs, "c");
    expect(mounts).toEqual(["a", "b", "c"]);

    const paneEl = document.querySelector('[data-pane-id="p1"]');
    expect(paneEl).not.toBeNull();
    mounts.length = 0;
    renders.length = 0;

    // Split p1 right: p1 stays mounted, hidden and shown tabs in p1 do not remount or re-render,
    // and only the new pane's copy of "c" mounts.
    let p2Id = "";
    act(() => {
      const next = splitPane(useTabs.getState(), "p1", "row");
      p2Id = next.paneId;
      useTabs.setState(next.state, true);
    });
    expect(document.querySelector('[data-pane-id="p1"]')).toBe(paneEl);
    expect(mounts).toEqual(["c"]);
    expect(renders).toEqual(["c"]);

    mounts.length = 0;
    renders.length = 0;

    // Closing the new split collapses back to a single pane without remounting or re-rendering p1's tabs.
    act(() => {
      useTabs.setState(removePane(useTabs.getState(), p2Id), true);
    });
    expect(document.querySelector('[data-pane-id="p1"]')).toBe(paneEl);
    expect(mounts).toEqual([]);
    expect(renders).toEqual([]);
  });

  it("keeps panes mounted across nested perpendicular splits, orientation changes, and collapse", () => {
    const tabs = [tab("a", "kept"), tab("b", "kept")];
    show(tabs, "a");
    render(<EditorAreaView />);
    show(tabs, "b");

    const p1El = document.querySelector('[data-pane-id="p1"]');
    let p2Id = "";
    act(() => {
      const next = splitPane(useTabs.getState(), "p1", "row");
      p2Id = next.paneId;
      useTabs.setState(next.state, true);
    });
    const p2El = document.querySelector(`[data-pane-id="${p2Id}"]`);
    mounts.length = 0;
    renders.length = 0;

    // Split p2 vertically (nested column inside row), flip orientation, then collapse p3 back.
    let p3Id = "";
    act(() => {
      const next = splitPane(useTabs.getState(), p2Id, "column");
      p3Id = next.paneId;
      useTabs.setState(next.state, true);
    });
    expect(document.querySelector('[data-pane-id="p1"]')).toBe(p1El);
    expect(document.querySelector(`[data-pane-id="${p2Id}"]`)).toBe(p2El);
    expect(mounts).toEqual(["b"]);

    mounts.length = 0;
    renders.length = 0;
    act(() => {
      useTabs.setState(changeSplitOrientation(useTabs.getState(), p2Id), true);
    });
    act(() => {
      useTabs.setState(removePane(useTabs.getState(), p3Id), true);
    });
    expect(document.querySelector('[data-pane-id="p1"]')).toBe(p1El);
    expect(document.querySelector(`[data-pane-id="${p2Id}"]`)).toBe(p2El);
    expect(mounts).toEqual([]);
    expect(renders).toEqual([]);
  });

  it("positions pane frames to match their split slots and clears inline geometry on collapse", () => {
    const rect = (left: number, top: number, width: number, height: number): DOMRect =>
      ({
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;

    const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const el = this as HTMLElement;
      if (el.hasAttribute("data-pane-slot")) {
        const id = el.getAttribute("data-pane-slot");
        return id === "p1" ? rect(10, 20, 400, 600) : rect(411, 20, 399, 600);
      }
      if (el.querySelector("[data-pane-frame]")) return rect(10, 20, 800, 600);
      return rect(0, 0, 0, 0);
    });
    try {
      show([tab("a", "kept")], "a");
      render(<EditorAreaView />);
      let p2Id = "";
      act(() => {
        const next = splitPane(useTabs.getState(), "p1", "row");
        p2Id = next.paneId;
        useTabs.setState(next.state, true);
      });
      const f1 = document.querySelector<HTMLElement>('[data-pane-frame="p1"]')!;
      const f2 = document.querySelector<HTMLElement>(`[data-pane-frame="${p2Id}"]`)!;
      expect(f1.style).toMatchObject({ left: "0px", top: "0px", width: "400px", height: "600px" });
      expect(f2.style).toMatchObject({ left: "401px", top: "0px", width: "399px", height: "600px" });

      act(() => {
        useTabs.setState(removePane(useTabs.getState(), p2Id), true);
      });
      expect(f1.style.left).toBe("");
      expect(f1.style.top).toBe("");
      expect(f1.style.width).toBe("");
      expect(f1.style.height).toBe("");
    } finally {
      spy.mockRestore();
    }
  });
});
