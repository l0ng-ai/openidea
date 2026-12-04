import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { useTabs } from "../controller";
import type { Tab } from "../model/tabs";
import { isMaximizedInSplit, toggleMaximizedInSplit } from "../splitSizes";
import { EditorAreaView } from "./EditorArea";

vi.mock("../controller", async (original) => ({
  ...(await original<object>()),
  editorController: () => ({ publishContext: vi.fn(), tabMenu: () => [], slotFor: () => null }),
}));
vi.mock("./TextEditorHost", () => ({ TextEditorHost: () => null }));
vi.mock("./FindBar", () => ({ FindBar: () => null }));
vi.mock("./Banner", () => ({ EditorBanners: () => null, VirtualBanner: () => null }));
vi.mock("./StatusItems", () => ({ CodeBreadcrumbs: () => null }));

const tab = (id: string): Tab => ({
  id,
  input: { kind: "file", key: `/${id}.ts`, path: `/${id}.ts` },
  preview: false,
  pinned: false,
});
const originalTabs = useTabs.getState();

beforeEach(() => {
  const panes = Object.fromEntries(
    ["p1", "p2", "p3"].map((p) => [p, { id: p, tabs: [tab(`t${p}`)], active: `t${p}`, mru: [`t${p}`] }]),
  );
  useTabs.setState({
    layout: {
      kind: "split",
      id: "outer",
      dir: "row",
      children: [
        { kind: "pane", paneId: "p1" },
        {
          kind: "split",
          id: "inner",
          dir: "column",
          children: [
            { kind: "pane", paneId: "p2" },
            { kind: "pane", paneId: "p3" },
          ],
        },
      ],
    },
    panes,
    activePane: "p3",
    closed: [],
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useTabs.setState(originalTabs, true);
});

/**
 * jsdom has no layout: every split group measures 1200 px and each panel its share of it, as set by
 * react-resizable-panels in `flex-grow`, so the library and the maximized check see real sizes.
 */
function layOut() {
  const rect = (size: number) => ({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    width: size,
    height: size,
    right: size,
    bottom: size,
  });
  const offset = function (this: HTMLElement) {
    return this.hasAttribute("data-panel") ? (Number(this.style.flexGrow) / 100) * 1200 : 1200;
  };
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(offset);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(offset);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const el = this as HTMLElement;
    if (el.hasAttribute("data-separator")) return rect(0) as DOMRect;
    if (el.hasAttribute("data-panel")) return rect((Number(el.style.flexGrow) / 100) * 1200) as DOMRect;
    return rect(1200) as DOMRect;
  });
}
const share = (id: string) => Math.round(Number(document.getElementById(id)!.style.flexGrow));
const maximized = (paneId: string) => isMaximizedInSplit(useTabs.getState().layout, paneId);
const toggle = (paneId: string) => act(() => toggleMaximizedInSplit(useTabs.getState().layout, paneId));

describe("EditorArea › Maximize Editor / Normalize Splits", () => {
  it("grows the pane in each split around it, then gives every split equal sizes", () => {
    layOut();
    render(<EditorAreaView />);
    expect([share("p1"), share("inner"), share("p2"), share("p3")]).toEqual([50, 50, 50, 50]);
    expect(maximized("p3")).toBe(false);
    toggle("p3");
    expect(share("p1")).toBeLessThan(15);
    expect(share("p2")).toBeLessThan(15);
    expect(maximized("p3")).toBe(true);
    expect(maximized("p2")).toBe(false);
    expect(maximized("p1")).toBe(false);
    toggle("p3");
    expect([share("p1"), share("inner"), share("p2"), share("p3")]).toEqual([50, 50, 50, 50]);
    expect(maximized("p3")).toBe(false);
  });

  it("maximizing another pane changes only the splits around it", () => {
    layOut();
    render(<EditorAreaView />);
    toggle("p3");
    const inner = [share("p2"), share("p3")];
    toggle("p1");
    expect(share("inner")).toBeLessThan(15);
    expect([share("p2"), share("p3")]).toEqual(inner);
    expect(maximized("p1")).toBe(true);
    expect(maximized("p3")).toBe(false);
  });

  it("forgets the splits once the editor area unmounts", () => {
    layOut();
    const { unmount } = render(<EditorAreaView />);
    toggle("p3");
    expect(maximized("p3")).toBe(true);
    unmount();
    expect(maximized("p3")).toBe(false);
  });
});
