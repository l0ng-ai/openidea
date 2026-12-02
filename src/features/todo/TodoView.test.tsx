import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { _provideOpenEditorPaths } from "@/editor/api";
import { TodoView, useTodoView, useTodoViewOptions } from "./TodoView";
import { setLiveTodos, useTodos } from "./store";
import { setLocalChanges } from "@/workbench/contributions";
import type { TodoReview } from "@/workbench/todoReview";

vi.mock("./store", async (original) => ({
  ...(await original<typeof import("./store")>()),
  scanScope: vi.fn(),
}));

describe("TodoView", () => {
  it("renders grouped items with the keyword emphasised and filters by keyword", () => {
    act(() =>
      useTodos.setState({
        scannedOnce: true,
        scanned: new Map([
          [
            "/p/src/a.ts",
            [
              { path: "/p/src/a.ts", line: 4, col: 3, keyword: "TODO", text: "TODO: wire it" },
              { path: "/p/src/a.ts", line: 9, col: 3, keyword: "FIXME", text: "FIXME broken" },
            ],
          ],
        ]),
      }),
    );
    render(<TodoView />);
    expect(screen.getByText("a.ts")).toBeInTheDocument();
    expect(screen.getByText("2 items")).toBeInTheDocument();
    expect(screen.getByText("5")).toHaveAttribute("title", "(5, 4)");
    expect(screen.getByText(": wire it")).toBeInTheDocument();
    act(() => useTodoView.getState().toggleKeyword("FIXME"));
    expect(screen.getByText("1 item")).toBeInTheDocument();
    act(() => useTodoView.getState().showAll());
  });

  it("lists only changed files on the Changes tab, by change list", () => {
    let clear = () => {};
    act(() => {
      clear = setLocalChanges("vcs", [
        { id: "default", name: "Changes", active: true, files: [{ path: "/p/src/b.ts" }] },
        { id: "ui", name: "UI work", active: false, files: [{ path: "/p/src/a.ts" }] },
      ]);
      useTodos.setState({
        scannedOnce: true,
        scanned: new Map([
          ["/p/src/a.ts", [{ path: "/p/src/a.ts", line: 0, col: 3, keyword: "TODO", text: "TODO a" }]],
          ["/p/src/b.ts", [{ path: "/p/src/b.ts", line: 0, col: 3, keyword: "TODO", text: "TODO b" }]],
        ]),
      });
      useTodoView.getState().setTab("changes");
    });
    render(<TodoView />);
    expect(screen.getByText("b.ts")).toBeInTheDocument();
    expect(screen.queryByText("a.ts")).toBeNull();
    fireEvent.click(screen.getByLabelText("Changelist"));
    fireEvent.click(screen.getByRole("option", { name: /UI work/ }));
    expect(useTodoView.getState().changelist).toBe("ui");
    expect(screen.getByText("a.ts")).toBeInTheDocument();
    expect(screen.queryByText("b.ts")).toBeNull();
    act(() => {
      useTodoView.setState({ tab: "project", changelist: null });
      clear();
    });
  });

  it("shows new, changed and removed live TODOs in Open Files", () => {
    const fresh = "/p/src/fresh.ts";
    const saved = "/p/src/saved.ts";
    const outside = "/p/src/outside.ts";
    const openPaths = [fresh, saved];
    const scoped = new Map([[saved, [{ path: saved, line: 0, col: 3, keyword: "TODO", text: "TODO saved" }]]]);
    const items = (path: string, text: string) => [{ path, line: 0, col: 3, keyword: "TODO", text: `TODO ${text}` }];
    const initialView = useTodoView.getState();
    const initialTodos = useTodos.getState();
    _provideOpenEditorPaths(() => openPaths);
    try {
      act(() => {
        useTodoView.setState({ tab: "scope", scope: "openFiles" });
        useTodos.setState({ scoped, scopedKey: JSON.stringify({ kind: "files", paths: openPaths }) });
        setLiveTodos(outside, items(outside, "outside the scope"));
      });
      render(<TodoView />);
      expect(screen.getByText("saved.ts")).toBeVisible();
      expect(screen.queryByText("fresh.ts")).toBeNull();

      act(() => setLiveTodos(fresh, items(fresh, "first unsaved match")));
      expect(screen.getByText("fresh.ts")).toBeVisible();
      expect(screen.getByText("first unsaved match")).toBeVisible();
      expect(screen.queryByText("outside.ts")).toBeNull();

      act(() => setLiveTodos(fresh, items(fresh, "edited match")));
      expect(screen.getByText("edited match")).toBeVisible();
      expect(screen.queryByText("first unsaved match")).toBeNull();
      act(() => useTodoView.setState({ scope: "productionFiles" }));
      expect(screen.queryByText("fresh.ts")).toBeNull();
      expect(screen.getByText("saved.ts")).toBeVisible();

      act(() => {
        useTodoView.setState({ scope: "openFiles" });
        setLiveTodos(saved, []);
        setLiveTodos(fresh, []);
      });
      expect(screen.queryByText("fresh.ts")).toBeNull();
      expect(screen.queryByText("saved.ts")).toBeNull();
    } finally {
      _provideOpenEditorPaths(() => []);
      act(() => {
        useTodoView.setState(initialView);
        useTodos.setState(initialTodos);
      });
    }
  });

  it("expands and collapses every file group from the toolbar, as IDEA", () => {
    const initialView = useTodoView.getState();
    act(() =>
      useTodos.setState({
        scannedOnce: true,
        scanned: new Map([
          ["/p/src/a.ts", [{ path: "/p/src/a.ts", line: 0, col: 3, keyword: "TODO", text: "TODO alpha" }]],
          ["/p/src/b.ts", [{ path: "/p/src/b.ts", line: 0, col: 3, keyword: "TODO", text: "TODO beta" }]],
        ]),
      }),
    );
    // A group collapsed on another scope tab stays collapsed.
    act(() => useTodoView.setState({ collapsed: new Set(["/p/src/other.ts"]) }));
    render(<TodoView />);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
      expect(screen.queryByText("alpha")).toBeNull();
      expect(screen.queryByText("beta")).toBeNull();
      expect(screen.getByText("a.ts")).toBeVisible();
      expect(useTodoView.getState().collapsed).toEqual(new Set(["/p/src/other.ts", "/p/src/a.ts", "/p/src/b.ts"]));

      fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
      expect(screen.getByText("alpha")).toBeVisible();
      expect(screen.getByText("beta")).toBeVisible();
      expect(useTodoView.getState().collapsed).toEqual(new Set(["/p/src/other.ts"]));
    } finally {
      act(() => useTodoView.setState(initialView));
    }
  });

  it("expands and collapses a commit review's files without touching the scope tabs", () => {
    const initialView = useTodoView.getState();
    const item = { path: "/p/src/c.ts", line: 2, col: 0, keyword: "TODO", text: "TODO gamma" };
    const review: TodoReview = {
      kind: "pending",
      subject: "Fix",
      files: [{ path: item.path, text: "\n\nTODO gamma", items: [item], open: async () => {} }],
      skipped: [],
    };
    act(() =>
      useTodoView.setState({
        reviewTabs: [{ id: "review:1", review, collapsed: new Set() }],
        activeReview: "review:1",
        collapsed: new Set(),
      }),
    );
    render(<TodoView />);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
      expect(screen.queryByText("gamma")).toBeNull();
      expect(useTodoView.getState().reviewTabs[0]?.collapsed).toEqual(new Set([item.path]));
      expect(useTodoView.getState().collapsed).toEqual(new Set());

      fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
      expect(screen.getByText("gamma")).toBeVisible();
    } finally {
      act(() => useTodoView.setState(initialView));
    }
  });

  it("shows the preview pane and does not autoscroll by default, as IDEA", () => {
    expect(useTodoViewOptions.getState()).toEqual({ preview: true, autoscroll: false });
    render(<TodoView />);
    expect(screen.getByText("Select an item to preview")).toBeInTheDocument();
    act(() => useTodoViewOptions.setState({ preview: false }));
    expect(screen.queryByText("Select an item to preview")).toBeNull();
    act(() => useTodoViewOptions.setState({ preview: true }));
  });

  it("previews the selected item as an editable editor, without a switch", async () => {
    act(() =>
      useTodos.setState({
        scannedOnce: true,
        scanned: new Map([
          ["/p/src/a.ts", [{ path: "/p/src/a.ts", line: 4, col: 3, keyword: "TODO", text: "TODO: x" }]],
        ]),
      }),
    );
    render(<TodoView />);
    // Select the file group so the preview has an item (trees select on mousedown).
    fireEvent.mouseDown(screen.getByText("a.ts").closest("[role=treeitem]")!);
    await screen.findByText("5");
    // No editing switch: the preview is simply an editor, like IntelliJ's.
    expect(screen.queryByLabelText("Allow editing")).toBeNull();
    // No document attacher in tests: the editable pane degrades to its error
    // state ("editor not started") instead of crashing.
    await screen.findByText("editor not started");
  });
});
