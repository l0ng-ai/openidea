import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { contributedIntentions, intentionsChanged } from "@/editor/api";
import { breakpointGutter } from "../editor/breakpointGutter";
import { breakpointIntentions } from "../editor/breakpointIntentions";
import {
  addFieldWatchpoint,
  addMethodBreakpoint,
  loadSpecialBreakpoints,
  removeAllSpecial,
  useSpecialBreakpoints,
} from "../breakpoints/special";
import {
  addBreakpoint,
  breakpointsOf,
  loadBreakpoints,
  moveBreakpoint,
  removeAllBreakpoints,
  updateBreakpoint,
} from "../breakpoints/store";
import { closeBreakpointPopover, useOverlays } from "../ui/popoverStore";

const path = "/p/main.go";
const text = "a();\nb();\nc();\n";

const views: EditorView[] = [];
/** An editor with the caret on 0-based `line`. */
const editor = (line = 1) => {
  const ctx = { doc: 7, path, language: "go", uiMode: null, readOnly: false };
  const refreshes = vi.fn();
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: text,
      selection: { anchor: line * 5 + 2 },
      extensions: [
        breakpointGutter(ctx),
        breakpointIntentions(ctx),
        EditorView.updateListener.of((u) => {
          if (u.transactions.some((tr) => tr.effects.some((e) => e.is(intentionsChanged)))) refreshes();
        }),
      ],
    }),
  });
  views.push(view);
  return Object.assign(view, { refreshes });
};
const labels = (view: EditorView) => contributedIntentions(view).map((i) => i.label);
const run = (view: EditorView, label: string) =>
  contributedIntentions(view)
    .find((i) => i.label === label)!
    .run();

beforeEach(() => {
  localStorage.clear();
  loadBreakpoints("/p");
  loadSpecialBreakpoints("/p");
});
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  removeAllBreakpoints();
  removeAllSpecial();
  closeBreakpointPopover();
});

describe("breakpoint intentions (IDEA's ⌥↵ on a line with a breakpoint)", () => {
  it("are offered only on the breakpoint's line of the same file", () => {
    addBreakpoint(path, 1);
    addBreakpoint("/p/other.go", 2);
    expect(labels(editor(1))).toEqual(["Remove Breakpoint", "Disable Breakpoint", "Edit Breakpoint"]);
    expect(labels(editor(0))).toEqual([]);
    expect(labels(editor(2))).toEqual([]);
  });

  it("removes only that breakpoint", () => {
    addBreakpoint(path, 0);
    addBreakpoint(path, 1);
    const view = editor();
    run(view, "Remove Breakpoint");
    expect(breakpointsOf(path).map((b) => b.line)).toEqual([0]);
    expect(labels(view)).toEqual([]);
  });

  it("disables and enables it, keeping its properties", () => {
    const bp = addBreakpoint(path, 1, { condition: "n > 3" });
    const view = editor();
    run(view, "Disable Breakpoint");
    expect(breakpointsOf(path)).toEqual([{ ...bp, enabled: false }]);
    expect(labels(view)).toEqual(["Remove Breakpoint", "Enable Breakpoint", "Edit Breakpoint"]);
    run(view, "Enable Breakpoint");
    expect(breakpointsOf(path)).toEqual([bp]);
  });

  it("does what the row said when the breakpoint changed while the list was open", () => {
    const bp = addBreakpoint(path, 1);
    const [remove, disable] = contributedIntentions(editor());
    updateBreakpoint(path, bp.id, { enabled: false });
    void disable!.run();
    expect(breakpointsOf(path)[0]!.enabled).toBe(false);
    moveBreakpoint(path, bp.id, 2);
    addBreakpoint(path, 1);
    void remove!.run();
    expect(breakpointsOf(path).map((b) => b.line)).toEqual([1]);
  });

  it("opens the properties of the breakpoint", () => {
    const bp = addBreakpoint(path, 1);
    const view = editor();
    run(view, "Edit Breakpoint");
    expect(useOverlays.getState().popover).toMatchObject({ path, id: bp.id });
    // Closing them returns the focus to where it was when they opened.
    expect(view.hasFocus).toBe(true);
  });

  it("act on a method breakpoint and a field watchpoint", () => {
    const method = addMethodBreakpoint("main.b", { path, line: 1 });
    const field = addFieldWatchpoint({ dataId: "total", label: "Order.total" }, { path, line: 2 });
    run(editor(1), "Disable Breakpoint");
    expect(useSpecialBreakpoints.getState().methods).toEqual([{ ...method, enabled: false }]);
    run(editor(1), "Edit Breakpoint");
    expect(useOverlays.getState().popover?.id).toBe(method.id);
    run(editor(2), "Remove Breakpoint");
    expect(useSpecialBreakpoints.getState().fields).not.toContainEqual(field);
    expect(useSpecialBreakpoints.getState().methods).toHaveLength(1);
  });

  it("act on the breakpoint the gutter shows when a line has two", () => {
    addBreakpoint(path, 1);
    addMethodBreakpoint("main.b", { path, line: 1 });
    const view = editor();
    expect(labels(view)).toHaveLength(3);
    run(view, "Remove Breakpoint");
    expect(useSpecialBreakpoints.getState().methods).toEqual([]);
    expect(breakpointsOf(path)).toHaveLength(1);
  });

  it("have the light bulb looked up again when a breakpoint comes or goes", async () => {
    const view = editor();
    await Promise.resolve();
    expect(view.refreshes).not.toHaveBeenCalled();
    const bp = addBreakpoint(path, 1);
    await vi.waitFor(() => expect(view.refreshes).toHaveBeenCalledTimes(1));
    updateBreakpoint(path, bp.id, { description: "note" });
    run(view, "Remove Breakpoint");
    await vi.waitFor(() => expect(view.refreshes).toHaveBeenCalledTimes(2));
  });
});
