import { afterEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { useKeymap } from "@/platform/keymap";
import { useFindOptions, useFindSessions } from "@/editor/core/view/FindBar";
import { compareThreeTexts, ThreePaneDiff } from "../ThreePaneDiff";

const KEYMAP = { "find.inFile": ["Meta+F"], "find.replaceInFile": ["Meta+R"] };

afterEach(() => {
  useKeymap.setState({ overrides: {} });
  useFindOptions.setState({ search: "", replace: "" });
  useFindSessions.setState({}, true);
});

describe("Find in the three-pane diff", () => {
  it("opens the editor's find bar over the focused pane and closes it with Esc (#11300)", async () => {
    useKeymap.setState({ overrides: KEYMAP });
    const model = compareThreeTexts(["foo\nbar\n", "foo\nbaz\n", "foo\nqux\n"]);
    const { container } = render(
      <ThreePaneDiff path="/p/a.ts" labels={["Parent 1", "Merge", "Parent 2"]} model={model} />,
    );
    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(3));
    const middle = EditorView.findFromDOM(container.querySelectorAll<HTMLElement>(".cm-editor")[1]!)!;
    middle.contentDOM.dispatchEvent(new FocusEvent("focus"));
    fireEvent.keyDown(middle.contentDOM, { code: "KeyF", key: "f", metaKey: true });

    const bar = await screen.findByRole("search", { name: "Find in file" });
    expect(document.querySelector(".cm-search")).toBeNull();
    expect(bar.closest<HTMLElement>("[data-pane]")?.dataset.pane).toBe("1");
    fireEvent.change(screen.getByRole("textbox", { name: "Find" }), { target: { value: "baz" } });
    await waitFor(() =>
      expect(middle.state.sliceDoc(middle.state.selection.main.from, middle.state.selection.main.to)).toBe("baz"),
    );

    fireEvent.keyDown(screen.getByRole("textbox", { name: "Find" }), { key: "Escape" });
    await waitFor(() => expect(bar.isConnected).toBe(false));
  });

  it("searches each pane for its own text", async () => {
    useKeymap.setState({ overrides: KEYMAP });
    const model = compareThreeTexts(["foo\nbar\n", "foo\nbaz\n", "foo\nqux\n"]);
    const { container } = render(<ThreePaneDiff path="/p/a.ts" labels={["A", "B", "C"]} model={model} />);
    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(3));
    const bar = (pane: number) => container.querySelector<HTMLElement>(`[data-pane="${pane}"] [role="search"]`);
    const search = async (pane: number, text: string) => {
      const view = EditorView.findFromDOM(container.querySelectorAll<HTMLElement>(".cm-editor")[pane]!)!;
      view.contentDOM.dispatchEvent(new FocusEvent("focus"));
      fireEvent.keyDown(view.contentDOM, { code: "KeyF", key: "f", metaKey: true });
      await waitFor(() => expect(bar(pane)).not.toBeNull());
      fireEvent.change(within(bar(pane)!).getByRole("textbox", { name: "Find" }), { target: { value: text } });
      await waitFor(() => expect(view.dom.querySelectorAll(".cm-openidea-findMatch")).toHaveLength(1));
      return view;
    };
    const left = await search(0, "bar");
    await search(2, "qux");
    expect(within(bar(0)!).getByRole("textbox", { name: "Find" })).toHaveValue("bar");
    expect(left.dom.querySelectorAll(".cm-openidea-findMatch")).toHaveLength(1);
    expect(bar(1)).toBeNull();
  });

  it("offers no replace in a read-only pane", async () => {
    useKeymap.setState({ overrides: KEYMAP });
    const model = compareThreeTexts(["a\n", "b\n", "c\n"]);
    const { container } = render(<ThreePaneDiff path="/p/a.ts" labels={["A", "B", "C"]} model={model} />);
    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(3));
    const left = EditorView.findFromDOM(container.querySelectorAll<HTMLElement>(".cm-editor")[0]!)!;
    left.contentDOM.dispatchEvent(new FocusEvent("focus"));
    fireEvent.keyDown(left.contentDOM, { code: "KeyR", key: "r", metaKey: true });
    const bar = await screen.findByRole("search", { name: "Find in file" });
    expect(bar.closest<HTMLElement>("[data-pane]")?.dataset.pane).toBe("0");
    expect(screen.queryByRole("textbox", { name: "Replace" })).toBeNull();
  });
});
