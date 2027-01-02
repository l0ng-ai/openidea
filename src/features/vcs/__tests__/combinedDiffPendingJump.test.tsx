import { Fragment, StrictMode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";

const committed = vi.hoisted(() => new Map<string, (text: string) => void>());
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsFileAt: (path: string) =>
        new Promise((resolve) => committed.set(path, (data) => resolve({ status: "ok", data }))),
    },
  };
});

import { provideEditorService } from "@/workbench/contributions";
import { useProject } from "@/platform/project";
import { CombinedDiffView, type CombinedDiffItem } from "../CombinedDiff";
import { focusedDiffNavigator } from "../diffNavigator";
import { loadDiffOptions, saveDiffOptions } from "../diffOptions";

provideEditorService({ openFile: vi.fn(), openInput: vi.fn(), closeInput: vi.fn() } as never);
// jsdom has no layout to scroll; the view moves as blocks above get their height.
HTMLElement.prototype.scrollBy ??= () => {};

/** Thirty lines, the tenth one `edit`: a jump leaves the caret there. */
const text = (edit: string) => Array.from({ length: 30 }, (_, i) => (i === 9 ? edit : `line ${i}`)).join("\n") + "\n";
const loaded = (name: string): CombinedDiffItem => ({
  key: name,
  data: {
    path: `/p/${name}`,
    left: { type: "text", text: text("before"), label: "HEAD" },
    right: { type: "text", text: text("after"), label: "Working tree" },
  },
});
/** Its committed side stays pending until `load`. */
const slow = (name: string): CombinedDiffItem => ({
  key: name,
  data: { ...loaded(name).data, left: { type: "rev", rev: "HEAD" } },
});

const block = (name: string) => screen.getByRole("region", { name });
const editor = (name: string) => {
  const editors = block(name).querySelectorAll<HTMLElement>(".cm-editor");
  return editors.length === 2 ? EditorView.findFromDOM(editors[1]!) : null;
};
const caretLine = (name: string) => {
  const { state } = editor(name)!;
  return state.doc.lineAt(state.selection.main.head).number;
};
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 100)));
const load = async (name: string) => {
  await waitFor(() => expect(committed.has(`/p/${name}`)).toBe(true));
  act(() => committed.get(`/p/${name}`)!(text("before")));
  await waitFor(() => expect(editor(name)).toBeTruthy());
  await settle();
};
/** Shows `items` and puts the caret on the difference of the first one. */
const openFirst = async (items: CombinedDiffItem[]) => {
  render(<CombinedDiffView tabKey="t" items={items} />);
  await waitFor(() => expect(editor("a.ts") && caretLine("a.ts")).toBe(10));
  act(() => editor("a.ts")!.focus());
};

beforeEach(() => {
  localStorage.clear();
  committed.clear();
  saveDiffOptions({ ...loadDiffOptions(), mode: "split", collapse: false });
  useProject.setState({ project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never });
});

describe.each([
  ["", Fragment],
  [" in StrictMode", StrictMode],
])("a file still loading as the view opens at it%s", (_, wrapper) => {
  const onSeparateTabs = vi.fn();
  const open = async () => {
    onSeparateTabs.mockClear();
    render(
      <CombinedDiffView
        tabKey="t"
        reveal="b.ts"
        items={[loaded("a.ts"), slow("b.ts")]}
        onSeparateTabs={onSeparateTabs}
      />,
      { wrapper },
    );
    await waitFor(() => expect(editor("a.ts")).toBeTruthy());
  };

  it("is shown at its first difference", async () => {
    await open();
    await load("b.ts");
    await waitFor(() => expect(caretLine("b.ts")).toBe(10));
  });

  it("stays behind once another file has the focus", async () => {
    await open();
    act(() => editor("a.ts")!.focus());
    await load("b.ts");
    expect(caretLine("b.ts")).toBe(1);
    expect(editor("a.ts")!.hasFocus).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Show Files in Separate Diff Tabs" }));
    expect(onSeparateTabs).toHaveBeenCalledWith(0);
  });

  it("stays behind once the user pressed in the diffs", async () => {
    await open();
    fireEvent.pointerDown(within(block("a.ts")).getByText("a.ts"));
    await load("b.ts");
    expect(caretLine("b.ts")).toBe(1);
  });
});

describe("Next Difference into a file still loading", () => {
  it("keeps the focus where it was and arrives once the file loads", async () => {
    await openFirst([loaded("a.ts"), slow("b.ts")]);
    act(() => focusedDiffNavigator()!.next());
    await settle();
    expect(editor("a.ts")!.hasFocus).toBe(true);
    await load("b.ts");
    await waitFor(() => expect(caretLine("b.ts")).toBe(10));
    expect(editor("b.ts")!.hasFocus).toBe(true);
  });

  it("goes on past an unchanged file to it", async () => {
    const { data } = loaded("same.ts");
    await openFirst([loaded("a.ts"), { key: "same.ts", data: { ...data, left: data.right } }, slow("b.ts")]);
    await waitFor(() => expect(editor("same.ts")).toBeTruthy());
    await settle();
    act(() => focusedDiffNavigator()!.next());
    await settle();
    expect(editor("a.ts")!.hasFocus).toBe(true);
    await load("b.ts");
    await waitFor(() => expect(caretLine("b.ts")).toBe(10));
    expect(editor("b.ts")!.hasFocus).toBe(true);
  });
});
