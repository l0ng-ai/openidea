import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { _provideOpenEditorPaths } from "@/editor/api";
import type { ProjectInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { TodoView, todoContextMenuItems } from "./TodoView";
import { useTodoHeaderMenu, useTodoView, useTodoViewOptions } from "./todoViewState";
import { setLiveTodos, useTodos } from "./store";
import { occurrenceNavigator, provideEditorService, setLocalChanges } from "@/workbench/contributions";
import type { TodoItem } from "@/platform/todo";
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
    expect(useTodoViewOptions.getState()).toEqual({ preview: true, autoscroll: false, groupByDirectory: false });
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

  describe("Group By › Directory", () => {
    const todo = (path: string, text: string): [string, TodoItem[]] => [
      path,
      [{ path, line: 0, col: 3, keyword: "TODO", text }],
    ];
    const setup = () => {
      const initialView = useTodoView.getState();
      act(() => {
        useProject.setState({ project: { root: "/p" } as ProjectInfo });
        useTodos.setState({
          scannedOnce: true,
          scanned: new Map([
            todo("/p/src/ui/b.ts", "TODO beta"),
            todo("/p/src/a.ts", "TODO alpha"),
            todo("/p/src/ui/c.ts", "TODO gamma"),
            todo("/p/README.md", "TODO readme"),
          ]),
        });
        useTodoView.setState({ collapsed: new Set(["/p/src/other.ts"]) });
      });
      return () =>
        act(() => {
          useTodoView.setState(initialView);
          useTodoViewOptions.setState({ groupByDirectory: false });
          useProject.setState({ project: null });
        });
    };
    const rows = () =>
      screen.getAllByRole("treeitem").map((row) => [Number(row.getAttribute("aria-level")), row.textContent]);

    it("is a ⋮ menu toggle under Group By, off by default as IDEA", () => {
      const { result } = renderHook(() => useTodoHeaderMenu());
      expect(result.current.slice(0, 3)).toMatchObject([
        { kind: "header", label: "Group By" },
        { id: "groupByDirectory", label: "Directory", checked: false },
        { kind: "separator" },
      ]);
      act(() => (result.current[1] as { run: () => void }).run());
      expect(useTodoViewOptions.getState().groupByDirectory).toBe(true);
      expect(result.current[1]).toMatchObject({ id: "groupByDirectory", checked: true });
      act(() => (result.current[1] as { run: () => void }).run());
      expect(useTodoViewOptions.getState().groupByDirectory).toBe(false);
    });

    it("lists files flat with their directory when off", () => {
      const restore = setup();
      try {
        render(<TodoView />);
        expect(rows().filter(([level]) => level === 1)).toEqual([
          [1, "README.md1 item"],
          [1, "a.tssrc1 item"],
          [1, "b.tssrc/ui1 item"],
          [1, "c.tssrc/ui1 item"],
        ]);
      } finally {
        restore();
      }
    });

    it("puts files under their project-relative directory, sorted, with item counts", () => {
      const restore = setup();
      try {
        act(() => useTodoViewOptions.setState({ groupByDirectory: true }));
        render(<TodoView />);
        expect(rows()).toEqual([
          [1, "p1 item"],
          [2, "README.md1 item"],
          [3, "1TODO readme"],
          [1, "src1 item"],
          [2, "a.ts1 item"],
          [3, "1TODO alpha"],
          [1, "src/ui2 items"],
          [2, "b.ts1 item"],
          [3, "1TODO beta"],
          [2, "c.ts1 item"],
          [3, "1TODO gamma"],
        ]);
        const dir = { kind: "dir", key: "dir\u0000src", label: "src", groups: [] };
        expect(todoContextMenuItems(dir as unknown as Parameters<typeof todoContextMenuItems>[0], vi.fn())).toEqual([]);
      } finally {
        restore();
      }
    });

    it("collapses a directory, and Collapse All / Expand All reach directories and files", () => {
      const restore = setup();
      try {
        act(() => useTodoViewOptions.setState({ groupByDirectory: true }));
        render(<TodoView />);
        fireEvent.mouseDown(
          screen.getByText("src/ui").closest("[role=treeitem]")!.querySelector("[data-tree-toggle]")!,
        );
        expect(screen.queryByText("b.ts")).toBeNull();
        expect(screen.getByText("a.ts")).toBeVisible();

        fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
        expect(rows()).toEqual([
          [1, "p1 item"],
          [1, "src1 item"],
          [1, "src/ui2 items"],
        ]);
        expect(useTodoView.getState().collapsed).toEqual(
          new Set([
            "/p/src/other.ts",
            "dir\u0000",
            "/p/README.md",
            "dir\u0000src",
            "/p/src/a.ts",
            "dir\u0000src/ui",
            "/p/src/ui/b.ts",
            "/p/src/ui/c.ts",
          ]),
        );

        fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
        expect(rows()).toHaveLength(11);
        expect(useTodoView.getState().collapsed).toEqual(new Set(["/p/src/other.ts"]));
      } finally {
        restore();
      }
    });

    it("Next Occurrence reveals an item inside a collapsed directory and file", () => {
      const restore = setup();
      try {
        act(() => useTodoViewOptions.setState({ groupByDirectory: true }));
        render(<TodoView />);
        const openFile = vi.fn(async () => {});
        provideEditorService({ openFile } as never);
        fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
        act(() => void occurrenceNavigator("todo")!.go(1, false));
        expect(openFile).toHaveBeenCalledWith("/p/README.md", expect.objectContaining({ focus: false }));
        expect(screen.getByText("readme")).toBeVisible();
        expect(useTodoView.getState().collapsed).toEqual(
          new Set([
            "/p/src/other.ts",
            "dir\u0000src",
            "/p/src/a.ts",
            "dir\u0000src/ui",
            "/p/src/ui/b.ts",
            "/p/src/ui/c.ts",
          ]),
        );
      } finally {
        restore();
      }
    });
  });
});
