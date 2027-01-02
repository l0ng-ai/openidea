import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { registerAction } from "@/platform/actions";
import { editorPrefs } from "@/platform/editorSettings";
import { useFormFactor } from "@/platform/formFactor";
import { anchorPos, buttonLeft, selectionButtonExtension } from "./selectionButton";

const mocks = vi.hoisted(() => ({ active: null as unknown }));
vi.mock("@/editor/api", async (original) => ({
  ...(await original<typeof import("@/editor/api")>()),
  activeEditor: () => (mocks.active ? { view: mocks.active } : null),
}));

const DOC = "one\ntwo\nthree\n";
const ctx = (over: Partial<EditorDocContext> = {}): EditorDocContext => ({
  doc: 1,
  path: "/p/a.ts",
  language: "typescript",
  uiMode: null,
  readOnly: false,
  ...over,
});

let view: EditorView;
let run: ReturnType<typeof vi.fn<() => void>>;
let enabled = true;
let dispose: () => void;

function open(over?: Partial<EditorDocContext>) {
  view = new EditorView({
    state: EditorState.create({ doc: DOC, extensions: selectionButtonExtension(ctx(over)) }),
    parent: document.body,
  });
  mocks.active = view;
  view.focus();
}
const select = (anchor: number, head: number) => view.dispatch({ selection: { anchor, head } });
/** Whether the button takes clicks once the selection has rested. */
function shown(): boolean {
  vi.advanceTimersByTime(400);
  const button = view.dom.querySelector<HTMLButtonElement>(".cm-agent-selection");
  // Laid out in the browser only: here the title tells that it was offered.
  return !!button?.title;
}

beforeEach(() => {
  vi.useFakeTimers();
  enabled = true;
  run = vi.fn<() => void>();
  dispose = registerAction({ id: "agents.sendToAgent", title: "Send to Agent", enabled: () => enabled, run });
});

afterEach(() => {
  dispose();
  view?.destroy();
  mocks.active = null;
  editorPrefs().appearance.agentSelectionButton = true;
  useFormFactor.setState({ formFactor: "desktop" });
  vi.useRealTimers();
});

describe("Send to Agent button", () => {
  it("is offered for a selection and sends it, keeping the editor's focus and selection", () => {
    open();
    select(0, 7);
    expect(shown()).toBe(true);
    const button = view.dom.querySelector<HTMLButtonElement>(".cm-agent-selection")!;
    expect(button.getAttribute("aria-label")).toBe("Send to Agent");
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    button.click();
    expect(run).toHaveBeenCalledOnce();
    expect(view.state.selection.main).toMatchObject({ from: 0, to: 7 });
    expect(button.hidden).toBe(true);
  });

  it("is not offered for a caret, or for a selection dropped before it settled", () => {
    open();
    expect(shown()).toBe(false);
    select(0, 7);
    vi.advanceTimersByTime(100);
    select(3, 3);
    expect(shown()).toBe(false);
  });

  it("is not offered in an editor that is not the active one", () => {
    open();
    mocks.active = null;
    select(0, 7);
    expect(shown()).toBe(false);
  });

  it("is not offered when turned off, without agents, or on a phone", () => {
    open();
    editorPrefs().appearance.agentSelectionButton = false;
    select(0, 7);
    expect(shown()).toBe(false);

    editorPrefs().appearance.agentSelectionButton = true;
    enabled = false;
    select(0, 6);
    expect(shown()).toBe(false);

    enabled = true;
    useFormFactor.setState({ formFactor: "phone" });
    select(0, 5);
    expect(shown()).toBe(false);
  });

  it("is left out of virtual documents, which have no file to reference", () => {
    open({ virtual: true, path: "jdt://contents/A.class" });
    select(0, 7);
    expect(view.dom.querySelector(".cm-agent-selection")).toBeNull();
  });
});

describe("the button's place", () => {
  const anchor = (from: number, to: number) =>
    anchorPos(EditorState.create({ doc: DOC, selection: EditorSelection.single(from, to) }));

  it("is the line where the selection ends, not the next line when whole lines are selected", () => {
    expect(anchor(0, 6)).toBe(6);
    expect(anchor(0, 8)).toBe(7);
    // Selected upwards, it follows the moving end.
    expect(anchor(8, 4)).toBe(4);
  });

  it("stays on screen for a line longer than the editor, and right of the gutter when scrolled past", () => {
    const visible = { left: 50, right: 500 };
    expect(buttonLeft(200, visible, 20)).toBe(208);
    expect(buttonLeft(900, visible, 20)).toBe(472);
    expect(buttonLeft(-300, visible, 20)).toBe(50);
  });
});
