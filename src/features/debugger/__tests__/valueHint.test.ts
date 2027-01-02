import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { DebugSessionId, Variable } from "@/bindings";
import { showHint } from "@/editor/lsp/hint";
import { clearObjectMarks, markObject } from "../objectMarks";
import { useDebug, type DebugSession } from "../state";
import {
  VALUE_TREE_MIN_HEIGHT,
  VALUE_TREE_MIN_WIDTH,
  VALUE_TREE_SIZE_KEY,
  showQuickValue,
  valueHint,
} from "../editor/valueTooltip";

vi.mock("../ui/ValueHintTree", () => ({
  mountValueTree: (host: HTMLElement) => {
    host.append(Object.assign(document.createElement("div"), { className: "tree" }));
    return { unmount: () => {} };
  },
}));

const session = 7 as DebugSessionId;
const order: Variable = {
  name: "order",
  value: "Order@12",
  typeName: "Order",
  variablesReference: 3,
  evaluateName: "order",
} as Variable;
let view: EditorView;
const expand = () => {
  const button = document.querySelector<HTMLButtonElement>("[aria-label='Expand value']")!;
  button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  button.click();
};

const resizePointer = (target: EventTarget, type: string, x: number, y: number, buttons = 1) => {
  const event = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true, button: 0, buttons });
  Object.defineProperty(event, "pointerId", { value: 1 });
  target.dispatchEvent(event);
};

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.removeItem(VALUE_TREE_SIZE_KEY);
  view = new EditorView({ state: EditorState.create({ doc: "order.total" }), parent: document.body });
});
afterEach(() => {
  view.destroy();
  localStorage.removeItem(VALUE_TREE_SIZE_KEY);
  vi.useRealTimers();
});

describe("value hint", () => {
  it("keeps a hint whose value was expanded past the hint's timeout", () => {
    showHint(view, () => valueHint(view, "order", order, session), { pos: 0, timeout: 4000 });
    expand();
    expect(document.querySelector(".cm-lsp-hint .tree")).not.toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(document.querySelector(".cm-lsp-hint .tree")).not.toBeNull();
  });

  it.each([
    ["an object, shown as its tree", order, ".cm-lsp-hint .tree"],
    ["a plain value", { ...order, value: "12", variablesReference: 0 } as Variable, ".cm-lsp-hint"],
  ])("closes %s when the program resumes (#13629)", (_, value, shown) => {
    const paused = { id: session, status: "paused" } as DebugSession;
    useDebug.setState({ sessions: { [session]: paused } });
    showQuickValue(view, 0, "order", value, session, null);
    expect(document.querySelector(shown)).not.toBeNull();
    useDebug.setState({ sessions: { [session]: { ...paused, status: "running" } } });
    expect(document.querySelector(".cm-lsp-hint")).toBeNull();
    useDebug.setState({ sessions: {} });
  });

  it("hands an expanded hover hint to its pin instead of growing in place", () => {
    const pin = vi.fn();
    showHint(view, () => valueHint(view, "order", order, session, 400, { pin }), { pos: 0 });
    expand();
    expect(pin).toHaveBeenCalled();
    expect(document.querySelector(".tree")).toBeNull();
  });

  it("mounts 8 resize handles only after expanding into a value tree", () => {
    showHint(view, () => valueHint(view, "order", order, session), { pos: 0 });
    expect(document.querySelectorAll(".cm-lsp-hint [data-resize]")).toHaveLength(0);

    expand();
    const handles = [...document.querySelectorAll<HTMLElement>(".cm-lsp-hint [data-resize]")];
    expect(handles.map((h) => h.dataset.resize)).toEqual(["n", "s", "w", "e", "nw", "ne", "sw", "se"]);
    const separators = document.querySelectorAll('.cm-lsp-hint [role="separator"][aria-label="Resize"]');
    expect(separators).toHaveLength(1);
    expect((separators[0] as HTMLElement).dataset.resize).toBe("se");
  });

  it("resizes beyond 480px via the corner grip and saves the size to localStorage", () => {
    showHint(view, () => valueHint(view, "order", order, session, 400, { expanded: true }), {
      pos: 0,
      timeout: null,
    });
    const surface = document.querySelector<HTMLElement>(".cm-tooltip.cm-lsp-hint")!;
    const card = surface.querySelector<HTMLElement>("[data-resize]")!.parentElement!;
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      x: 100,
      y: 100,
      left: 100,
      top: 100,
      right: 560,
      bottom: 360,
      width: 460,
      height: 260,
      toJSON: () => ({}),
    });
    vi.spyOn(card, "getBoundingClientRect").mockReturnValue({
      x: 100,
      y: 100,
      left: 100,
      top: 100,
      right: 560,
      bottom: 360,
      width: 460,
      height: 260,
      toJSON: () => ({}),
    });

    const se = card.querySelector<HTMLElement>('[data-resize="se"]')!;
    resizePointer(se, "pointerdown", 560, 360);
    resizePointer(window, "pointermove", 700, 500);
    resizePointer(window, "pointerup", 700, 500, 0);

    expect(card.hasAttribute("data-resized")).toBe(true);
    expect([card.style.width, card.style.height]).toEqual(["600px", "400px"]);
    expect(JSON.parse(localStorage.getItem(VALUE_TREE_SIZE_KEY)!)).toEqual({ w: 600, h: 400 });
  });

  it("resizes from the left and top edges while keeping opposite edges anchored", () => {
    showHint(view, () => valueHint(view, "order", order, session, 400, { expanded: true }), {
      pos: 0,
      timeout: null,
    });
    const surface = document.querySelector<HTMLElement>(".cm-tooltip.cm-lsp-hint")!;
    const card = surface.querySelector<HTMLElement>("[data-resize]")!.parentElement!;
    const box = {
      x: 200,
      y: 150,
      left: 200,
      top: 150,
      right: 660,
      bottom: 410,
      width: 460,
      height: 260,
      toJSON: () => ({}),
    };
    vi.spyOn(surface, "getBoundingClientRect").mockImplementation(() => box);
    vi.spyOn(card, "getBoundingClientRect").mockImplementation(() => box);

    const west = card.querySelector<HTMLElement>('[data-resize="w"]')!;
    resizePointer(west, "pointerdown", 200, 250);
    resizePointer(window, "pointermove", 120, 250);
    resizePointer(window, "pointerup", 120, 250, 0);

    expect([surface.style.left, card.style.width, card.style.height]).toEqual(["120px", "540px", "260px"]);

    const north = card.querySelector<HTMLElement>('[data-resize="n"]')!;
    resizePointer(north, "pointerdown", 300, 150);
    resizePointer(window, "pointermove", 300, 90);
    resizePointer(window, "pointerup", 300, 90, 0);

    expect([surface.style.top, card.style.width, card.style.height]).toEqual(["90px", "460px", "320px"]);
  });

  it("restores saved size on subsequent open and clamps below minimum bounds", () => {
    localStorage.setItem(VALUE_TREE_SIZE_KEY, JSON.stringify({ w: 620, h: 380 }));
    showHint(view, () => valueHint(view, "order", order, session, 400, { expanded: true }), {
      pos: 0,
      timeout: null,
    });
    let card = document.querySelector<HTMLElement>(".cm-lsp-hint [data-resize]")!.parentElement!;
    expect(card.hasAttribute("data-resized")).toBe(true);
    expect([card.style.width, card.style.height]).toEqual(["620px", "380px"]);

    localStorage.setItem(VALUE_TREE_SIZE_KEY, JSON.stringify({ w: 100, h: 50 }));
    showHint(view, () => valueHint(view, "order", order, session, 400, { expanded: true }), {
      pos: 0,
      timeout: null,
    });
    card = document.querySelector<HTMLElement>(".cm-lsp-hint [data-resize]")!.parentElement!;
    expect([card.style.width, card.style.height]).toEqual([`${VALUE_TREE_MIN_WIDTH}px`, `${VALUE_TREE_MIN_HEIGHT}px`]);
  });

  it("shows a marked object's label beside its identity in the value tooltip", () => {
    try {
      useDebug.setState({
        sessions: { [session]: { id: session, adapter: "java-debug", parent: null, status: "paused" } as DebugSession },
      });
      markObject(session, "12", "order");
      showHint(view, () => valueHint(view, "order", order, session), { pos: 0 });
      expect(document.querySelector(".cm-lsp-hint")?.textContent).toBe("order = {Order@12} [order]");
    } finally {
      clearObjectMarks();
      useDebug.setState({ sessions: {} });
    }
  });
});
