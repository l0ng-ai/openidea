import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { openTestEditor } from "@/test/editorController";
import { provideToolWindowService } from "@/workbench/contributions";
import { UsagesView, usagesReportText } from "./UsagesView";
import { previewText } from "./ipc";
import { useUsageAccessOptions } from "./UsageAccessFilter";
import { activeUsageSearch, showUsageResults, useUsages, useUsagesOptions } from "./usages";

vi.mock("./ipc", async (original) => {
  const ipc = await original<typeof import("./ipc")>();
  return { ...ipc, previewText: vi.fn(ipc.previewText) };
});

const PATH = "/p/a.ts";
const OTHER = "/p/b.ts";
const TEXT = "class A {}\nnew A(1);\nnew A(2);\n";
const at = (line: number, path = PATH) => ({ path, range: { start: { line, col: 4 }, end: { line, col: 5 } } });
let editor: Awaited<ReturnType<typeof openTestEditor>>;

beforeEach(async () => {
  editor = await openTestEditor({ [PATH]: TEXT, [OTHER]: TEXT.replaceAll("(", "(0") });
  provideToolWindowService({ show: () => {}, hide: () => {} } as never);
  useUsagesOptions.setState({ preview: true });
  await showUsageResults({ symbol: "A", locations: [at(1), at(2), at(1, OTHER)] });
});

afterEach(() => {
  cleanup();
  editor.controller.stop();
  useUsages.setState({ tabs: [], active: null });
});

const row = (n: number) => screen.getByRole("treeitem", { name: new RegExp(`new A\\(${n}`) });

it("opens a usage at its code after lines were added above it", async () => {
  render(<UsagesView />);
  editor.prepend("// 1\n// 2\n");
  fireEvent.doubleClick(row(2));
  await waitFor(() => expect(editor.atCaret()).toBe("A(2);"));
  // The rows and the exported report show the line the usage is on now.
  await waitFor(() => expect(row(2)).toHaveTextContent(/^5/));
  const search = activeUsageSearch(useUsages.getState())!;
  expect(usagesReportText(search, "/p", { read: true, write: true, imports: true }, new Set())).toContain(
    "        5  new A(2);",
  );
});

it("previews usages at their code after edits, and keeps the preview through edits of other files", async () => {
  const { container } = render(<UsagesView />);
  const marked = (line: number) => container.querySelector(`[data-line="${line}"][class*="currentLine"] mark`);
  fireEvent.mouseDown(row(1));
  await waitFor(() => expect(marked(1)?.textContent).toBe("A"));
  editor.prepend("// 1\n");
  fireEvent.mouseDown(row(2));
  // The text from before the edit keeps its marks until the edited one is loaded.
  expect(marked(1)?.closest("[data-line]")).toHaveTextContent("new A(1);");
  await waitFor(() => expect(marked(3)?.closest("[data-line]")).toHaveTextContent("new A(2);"));
  expect(container.querySelectorAll("[data-line] mark")).toHaveLength(2);
  const loads = vi.mocked(previewText).mock.calls.length;
  await editor.controller.openFile(OTHER);
  editor.prepend("// 1\n");
  fireEvent.mouseDown(row(1));
  await waitFor(() => expect(marked(2)?.closest("[data-line]")).toHaveTextContent("new A(1);"));
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(previewText).toHaveBeenCalledTimes(loads);
});

it.each(["added", "removed again"])(
  "previews a usage at its code when a line is %s before the preview loads",
  async (edit) => {
    const { container } = render(<UsagesView />);
    const current = () => container.querySelector('[data-line][class*="currentLine"]');
    if (edit === "removed again") editor.prepend("// 1\n");
    fireEvent.mouseDown(row(2));
    if (edit === "added") editor.prepend("// 1\n");
    else editor.view().dispatch({ changes: { from: 0, to: 5 } });
    await waitFor(() => expect(current()).toHaveTextContent("new A(2);"));
    expect(current()?.querySelector("mark")).toHaveTextContent("A");
  },
);

it("previews the selected usage at its code when the rest of the search listed it again", async () => {
  const { container } = render(<UsagesView />);
  const current = () => container.querySelector('[data-line][class*="currentLine"]');
  fireEvent.mouseDown(row(2));
  await waitFor(() => expect(current()).toHaveTextContent("new A(2);"));
  act(() => useUsages.setState((s) => ({ tabs: s.tabs.map((t) => ({ ...t, groups: structuredClone(t.groups) })) })));
  editor.prepend("// 1\n");
  act(() => useUsagesOptions.setState({ preview: false }));
  act(() => useUsagesOptions.setState({ preview: true }));
  await waitFor(() => expect(current()).toHaveTextContent("new A(2);"));
});

it("keeps the preview's marks when the file selected before loads late", async () => {
  let finish!: (text: string) => void;
  const { container } = render(<UsagesView />);
  const current = () => container.querySelector('[data-line][class*="currentLine"]');
  const loads = vi.mocked(previewText).mock.calls.length;
  vi.mocked(previewText).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  fireEvent.mouseDown(screen.getByRole("treeitem", { name: /^b\.ts/ }));
  await waitFor(() => expect(previewText).toHaveBeenCalledTimes(loads + 1));
  fireEvent.mouseDown(row(1));
  await waitFor(() => expect(current()).toHaveTextContent("new A(1);"));
  editor.prepend("// 1\n");
  await act(async () => finish(TEXT));
  expect(current()).toHaveTextContent("new A(1);");
});

it("marks only the usages of a line the access filter leaves, after an edit above it", async () => {
  const usage = (col: number, access: "read" | "write") => ({
    path: PATH,
    line: 2,
    col,
    endCol: col + 1,
    text: "new A(2);",
    access,
  });
  useUsages.setState((s) => ({
    tabs: s.tabs.map((t) => ({ ...t, groups: [{ path: PATH, usages: [usage(4, "read"), usage(6, "write")] }] })),
  }));
  const { container } = render(<UsagesView />);
  const marked = () =>
    [...container.querySelectorAll("[data-line] mark")].map(
      (m) => `${m.closest("[data-line]")!.getAttribute("data-line")}:${m.textContent}`,
    );
  fireEvent.mouseDown(screen.getByRole("treeitem", { name: /^a\.ts/ }));
  await waitFor(() => expect(marked()).toEqual(["2:A", "2:2"]));
  editor.prepend("// 1\n");
  act(() => useUsageAccessOptions.setState({ read: true, write: false, imports: true }));
  await waitFor(() => expect(marked()).toEqual(["3:A"]));
  act(() => useUsageAccessOptions.setState({ read: true, write: true, imports: true }));
  expect(marked()).toEqual(["3:A", "3:2"]);
});
