import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import type { ComponentProps } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { scrollFocusedTreeToCenter, Tree, type TreeHandle, type TreeRowState } from "./Tree";
import { setTreeStickyScroll } from "./treeStickyScroll";
import { computeStickyRows, stickyScrollTarget, type StickyRowInfo } from "./treeSticky";
import { getContext } from "@/platform/context";
import { registerAction } from "@/platform/actions";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";

interface N {
  id: string;
  children?: N[];
}

const data: N[] = [
  {
    id: "src",
    children: [{ id: "main", children: [{ id: "App.tsx" }, { id: "index.ts" }] }, { id: "util.ts" }],
  },
  { id: "README.md" },
];

function setup(props: Partial<React.ComponentProps<typeof Tree<N>>> = {}) {
  const onActivate = vi.fn();
  const utils = render(
    <Tree<N>
      aria-label="Files"
      roots={data}
      getKey={(n) => n.id}
      getLabel={(n) => n.id}
      getChildren={(n) => n.children}
      isExpandable={(n) => !!n.children}
      onActivate={onActivate}
      {...props}
    />,
  );
  const tree = screen.getByRole("tree");
  tree.focus();
  const lead = () => {
    const id = tree.getAttribute("aria-activedescendant");
    return id ? document.getElementById(id)?.textContent : null;
  };
  const key = (k: string, init: Partial<KeyboardEventInit> = {}) => fireEvent.keyDown(tree, { key: k, ...init });
  return { ...utils, tree, lead, key, onActivate };
}

const labels = (tree: HTMLElement) =>
  within(tree)
    .queryAllByRole("treeitem")
    .map((el) => el.textContent);

describe("Tree context-menu selection", () => {
  it.each([
    { os: "windows", gesture: { button: 2 } },
    { os: "macos", gesture: { button: 0, ctrlKey: true } },
  ])("marks $os context-menu selection without changing ordinary activation", ({ os, gesture }) => {
    const previousOs = usePlatform.getState().os;
    usePlatform.setState({ os });
    try {
      const selection = vi.fn();
      const menu = vi.fn();
      const { tree, key, onActivate } = setup({ onSelectionChange: selection, onContextMenu: menu });
      const readme = within(tree).getByRole("treeitem", { name: "README.md" });
      fireEvent.mouseDown(readme, gesture);
      fireEvent.contextMenu(readme, gesture);
      expect(selection).toHaveBeenLastCalledWith(new Set(["README.md"]), data[1], "contextMenu");
      expect(menu).toHaveBeenCalledWith(data[1], new Set(["README.md"]), expect.anything());
      expect(onActivate).not.toHaveBeenCalled();
      key("Home");
      expect(selection).toHaveBeenLastCalledWith(new Set(["src"]), data[0]);
      fireEvent.mouseDown(readme, { button: 0 });
      expect(selection).toHaveBeenLastCalledWith(new Set(["README.md"]), data[1]);
      key("Enter");
      expect(onActivate).toHaveBeenCalledWith(data[1], expect.anything());
    } finally {
      usePlatform.setState({ os: previousOs });
    }
  });
});

describe("Tree directory context", () => {
  it("does not contribute virtual document URIs as filesystem directories", () => {
    const { key } = setup({ getDirectory: () => "jdt://contents/library.jar/package" });
    key("Home");
    expect(getContext().focusedDirectory).toBeUndefined();
  });

  it("follows the selected lead, clears on non-path rows, blur and unmount", () => {
    const { tree, key, unmount } = setup({
      getDirectory: (n) => (n.id === "main" ? null : `/p/${n.id}`),
    });
    expect(getContext().focusedDirectory).toBeUndefined();
    key("ArrowDown");
    expect(getContext().focusedDirectory).toBe("/p/src");
    key("End", { shiftKey: true });
    expect(getContext().focusedDirectory).toBe("/p/README.md");
    key("Home");
    key("ArrowRight");
    key("ArrowRight");
    expect(getContext().focusedDirectory).toBeUndefined();
    key("Home");
    fireEvent.blur(tree);
    expect(getContext().focusedDirectory).toBeUndefined();
    fireEvent.focus(tree);
    expect(getContext().focusedDirectory).toBe("/p/src");
    unmount();
    expect(getContext().focusedDirectory).toBeUndefined();
  });

  it("updates a controlled selection while focused and clears a removed selection", () => {
    const view = (selected: Set<string>, roots = data) => (
      <Tree<N>
        roots={roots}
        getKey={(n) => n.id}
        getLabel={(n) => n.id}
        getChildren={(n) => n.children}
        isExpandable={(n) => !!n.children}
        selected={selected}
        getDirectory={(n) => `/p/${n.id}`}
      />
    );
    const { rerender } = render(view(new Set(["src"])));
    screen.getByRole("tree").focus();
    expect(getContext().focusedDirectory).toBe("/p/src");
    rerender(view(new Set()));
    expect(getContext().focusedDirectory).toBeUndefined();
    rerender(view(new Set(["src"])));
    expect(getContext().focusedDirectory).toBe("/p/src");
    rerender(view(new Set(["src"]), []));
    expect(getContext().focusedDirectory).toBeUndefined();
  });

  it("clears on focus transfer and an old tree's unmount does not clear the new owner", () => {
    const view = (showFirst: boolean) => (
      <>
        {showFirst && (
          <Tree<N>
            roots={data}
            getKey={(n) => n.id}
            getLabel={(n) => n.id}
            getChildren={() => []}
            isExpandable={() => false}
            defaultSelected={["src"]}
            getDirectory={() => "/first"}
          />
        )}
        <Tree<N>
          roots={data}
          getKey={(n) => n.id}
          getLabel={(n) => n.id}
          getChildren={() => []}
          isExpandable={() => false}
          defaultSelected={["src"]}
          getDirectory={() => "/second"}
        />
        <input aria-label="Editor" />
      </>
    );
    const { rerender } = render(view(true));
    const [first, second] = screen.getAllByRole("tree");
    first!.focus();
    expect(getContext().focusedDirectory).toBe("/first");
    second!.focus();
    expect(getContext().focusedDirectory).toBe("/second");
    rerender(view(false));
    expect(getContext().focusedDirectory).toBe("/second");
    screen.getByLabelText("Editor").focus();
    expect(getContext().focusedDirectory).toBeUndefined();
  });
});

describe("Tree keyboard navigation", () => {
  it("moves with arrows, expands with Right and collapses / goes to parent with Left", () => {
    const { tree, lead, key } = setup();
    expect(labels(tree)).toEqual(["src", "README.md"]);
    key("ArrowDown");
    expect(lead()).toBe("src");
    key("ArrowRight");
    expect(labels(tree)).toEqual(["src", "main", "util.ts", "README.md"]);
    key("ArrowRight");
    expect(lead()).toBe("main");
    key("ArrowRight");
    key("ArrowDown");
    expect(lead()).toBe("App.tsx");
    key("ArrowLeft");
    expect(lead()).toBe("main");
    key("ArrowLeft");
    expect(labels(tree)).toEqual(["src", "main", "util.ts", "README.md"]);
    key("End");
    expect(lead()).toBe("README.md");
    key("Home");
    expect(lead()).toBe("src");
  });

  it("collapsing a node collapses everything expanded below it", () => {
    const onExpandedChange = vi.fn();
    const { tree, key } = setup({ defaultExpanded: ["src", "main"], onExpandedChange });
    expect(labels(tree)).toEqual(["src", "main", "App.tsx", "index.ts", "util.ts", "README.md"]);
    key("Home");
    key("ArrowLeft");
    expect(labels(tree)).toEqual(["src", "README.md"]);
    expect([...onExpandedChange.mock.calls[0]![0]]).toEqual([]);
    key("ArrowRight");
    expect(labels(tree)).toEqual(["src", "main", "util.ts", "README.md"]);
  });

  it("collapses a node whose expanded descendant has more children than fit in call arguments", () => {
    // 600k: above the ~494k arguments a vitest worker thread takes, so a spread fails here.
    const leaves = Array.from({ length: 600_000 }, (_, i) => ({ id: `leaf${i}` }));
    const big: N[] = [{ id: "root", children: [{ id: "dir", children: leaves }] }];
    const onExpandedChange = vi.fn();
    const { tree, key } = setup({ roots: big, defaultExpanded: ["root", "dir"], onExpandedChange });
    key("Home");
    key("ArrowLeft");
    expect(labels(tree)).toEqual(["root"]);
    expect([...onExpandedChange.mock.calls[0]![0]]).toEqual([]);
  });

  it("Enter toggles folders and activates leaves", () => {
    const { tree, lead, key, onActivate } = setup();
    key("ArrowDown");
    key("Enter");
    expect(labels(tree)).toContain("main");
    key("End");
    expect(lead()).toBe("README.md");
    key("Enter");
    expect(onActivate).toHaveBeenCalledWith(expect.objectContaining({ id: "README.md" }), expect.anything());
  });

  it("F4 and ⌘↓ activate like Enter (Jump to Source)", () => {
    const { key, onActivate } = setup();
    key("End");
    key("F4");
    expect(onActivate).toHaveBeenCalledTimes(1);
    key("ArrowDown", { metaKey: true });
    expect(onActivate).toHaveBeenCalledTimes(2);
    expect(onActivate).toHaveBeenLastCalledWith(expect.objectContaining({ id: "README.md" }), expect.anything());
  });

  it("does not reactivate a cleared or inherited Jump to Source shortcut", () => {
    const initial = useKeymap.getState();
    try {
      const { key, onActivate } = setup({ jumpToSourceAction: "project.open" });
      key("End");
      useKeymap.setState({ overrides: { "view.jumpToSource": ["Ctrl+F8"] } });
      key("F4");
      useKeymap.setState({ overrides: { "project.open": [] } });
      key("ArrowDown", { metaKey: true });
      expect(onActivate).not.toHaveBeenCalled();
      key("Enter");
      expect(onActivate).toHaveBeenCalledOnce();
    } finally {
      useKeymap.setState(initial);
    }
  });

  it("jumps to the selected row's source with the shortcut set for it, without moving the selection", () => {
    const initial = useKeymap.getState();
    try {
      const { key, lead, onActivate } = setup();
      key("End");
      const row = lead();
      useKeymap.setState({ overrides: { "view.jumpToSource": ["Ctrl+Down"] } });
      key("ArrowDown", { code: "ArrowDown", ctrlKey: true });
      expect(onActivate).toHaveBeenCalledOnce();
      expect(lead()).toBe(row);
      key("F4");
      expect(onActivate).toHaveBeenCalledOnce();
      key("ArrowUp");
      expect(lead()).not.toBe(row);
    } finally {
      useKeymap.setState(initial);
    }
  });

  it("F4 and ⌘↓ go to onJumpToSource instead of activating when the tree has one", () => {
    const onJumpToSource = vi.fn();
    const { key, onActivate } = setup({ onJumpToSource });
    key("End");
    key("F4");
    key("ArrowDown", { metaKey: true });
    expect(onActivate).not.toHaveBeenCalled();
    expect(onJumpToSource).toHaveBeenCalledTimes(2);
    expect(onJumpToSource).toHaveBeenLastCalledWith(expect.objectContaining({ id: "README.md" }), expect.any(Set));
  });

  it("extends the selection with Shift+Arrow", () => {
    const onSelectionChange = vi.fn();
    const { key } = setup({ defaultExpanded: ["src"], onSelectionChange });
    key("ArrowDown");
    key("ArrowDown", { shiftKey: true });
    key("ArrowDown", { shiftKey: true });
    const last = onSelectionChange.mock.calls.at(-1)![0] as Set<string>;
    expect([...last].sort()).toEqual(["main", "src", "util.ts"]);
  });

  it("lazy-loads children on expand", () => {
    const loadChildren = vi.fn();
    const { tree, key } = setup({ getChildren: () => undefined, loadChildren });
    key("ArrowDown");
    key("ArrowRight");
    expect(loadChildren).toHaveBeenCalledWith(expect.objectContaining({ id: "src" }));
    expect(tree.textContent).toContain("Loading");
  });
});

describe("Tree speed search", () => {
  it("jumps to and highlights matches, cycles with arrows and clears with Escape", () => {
    const { tree, lead, key } = setup({ defaultExpanded: ["src", "main"] });
    key("ArrowDown");
    key("i");
    key("n");
    key("d");
    expect(lead()).toBe("index.ts");
    expect(screen.getByRole("status")).toHaveTextContent("ind");
    expect([...tree.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["ind"]);
    key("Backspace");
    // "in" matches "main" (above) and "index.ts": arrows cycle between matches.
    key("ArrowUp");
    expect(lead()).toBe("main");
    key("ArrowDown");
    expect(lead()).toBe("index.ts");
    key("ArrowDown");
    expect(lead()).toBe("main");
    key("Escape");
    expect(screen.queryByRole("status")).toBeNull();
    expect(tree.querySelectorAll("mark")).toHaveLength(0);
  });

  it("Home / End jump to the first / last match; Left closes the search and collapses", () => {
    const { tree, lead, key } = setup({ defaultExpanded: ["src", "main"] });
    key("ArrowDown");
    key("t");
    key("s");
    // "ts" matches App.tsx, index.ts and util.ts.
    key("End");
    expect(lead()).toBe("util.ts");
    key("Home");
    expect(lead()).toBe("App.tsx");
    key("ArrowLeft");
    expect(screen.queryByRole("status")).toBeNull();
    expect(lead()).toBe("main");
    expect(labels(tree)).toContain("App.tsx");
  });

  it("⌘⌫ erases the query and ⌥⌫ its last word instead of running the view's ⌘⌫ action", () => {
    const drop = vi.fn();
    useKeymap.setState({ preset: "intellij-macos", overrides: { "test.drop": ["Meta+Backspace", "Alt+Backspace"] } });
    const dispose = [registerAction({ id: "test.drop", title: "Drop", run: drop }), installKeyboardDispatcher()];
    try {
      const { tree, lead, key } = setup({ defaultExpanded: ["src", "main"] });
      key("ArrowDown");
      for (const c of "index.t") key(c);
      expect(lead()).toBe("index.ts");
      key("Backspace", { altKey: true });
      expect(screen.getByRole("status")).toHaveTextContent(/^index\.$/);
      key("Backspace", { metaKey: true });
      expect(screen.queryByRole("status")).toBeNull();
      expect(drop).not.toHaveBeenCalled();
      // Without a query the shortcut reaches the view again.
      key("Backspace", { metaKey: true });
      expect(drop).toHaveBeenCalledOnce();
      expect(tree).toHaveFocus();
    } finally {
      dispose.forEach((d) => d());
      useKeymap.setState({ overrides: {} });
    }
  });

  it.each([
    { os: "macos", preset: "intellij-macos", binding: "Meta+V", key: "v", modifiers: { metaKey: true } },
    { os: "windows", preset: "intellij-windows", binding: "Ctrl+V", key: "v", modifiers: { ctrlKey: true } },
    {
      os: "windows",
      preset: "intellij-windows",
      binding: "Shift+Insert",
      key: "Insert",
      modifiers: { shiftKey: true },
    },
  ])("$binding routes clipboard text to speed search", ({ os, preset, binding, key, modifiers }) => {
    const previousOs = usePlatform.getState().os;
    usePlatform.setState({ os });
    const pasteFiles = vi.fn();
    useKeymap.setState({ preset, overrides: { "test.paste": [binding] } });
    const find = os === "macos" ? { metaKey: true } : { ctrlKey: true };
    const dispose = [
      registerAction({ id: "test.paste", title: "Paste", run: pasteFiles }),
      installKeyboardDispatcher(),
    ];
    try {
      const view = setup({
        defaultExpanded: ["src", "main"],
        roots: [...data, { id: "notes v1" }, { id: "notes  v1" }],
      });
      const tree = view.tree;
      const paste = (text: string) =>
        fireEvent.paste(tree, { clipboardData: { getData: () => text } } as unknown as ClipboardEventInit);
      view.key("ArrowDown");
      // Find arms the search with an empty query; the clipboard text becomes the query.
      view.key("f", find);
      expect(screen.getByRole("status").textContent).toBe("");
      paste("index.t");
      expect(screen.getByRole("status")).toHaveTextContent(/^index\.t$/);
      expect(view.lead()).toBe("index.ts");
      // A line of pasted text joins the query as typing it would; a wrapped name stays one line.
      paste("s");
      expect(screen.getByRole("status")).toHaveTextContent(/^index\.ts$/);
      // Paste is the query's, not the view's file Paste, while the search is active.
      view.key(key, modifiers);
      expect(pasteFiles).not.toHaveBeenCalled();
      // A blank clipboard changes nothing.
      paste("   ");
      expect(screen.getByRole("status")).toHaveTextContent(/^index\.ts$/);
      // Closed, the view's Paste owns the shortcut again.
      view.key("Escape");
      view.key(key, modifiers);
      expect(pasteFiles).toHaveBeenCalledOnce();
      expect(view.tree).toHaveFocus();
      // A multi-line clipboard is flattened into the one-line query.
      view.key("f", find);
      paste("App\n.tsx");
      expect(screen.getByRole("status")).toHaveTextContent(/^App \.tsx$/);
      view.key("Escape");
      view.key("f", find);
      paste("notes  v1");
      expect(screen.getByRole("status").textContent).toBe("notes  v1");
      expect(view.lead()).toBe("notes  v1");
    } finally {
      dispose.forEach((d) => d());
      useKeymap.setState({ overrides: {} });
      usePlatform.setState({ os: previousOs });
    }
  });

  it("filter mode hides non-matching rows but keeps ancestors", () => {
    const { tree, key } = setup({ defaultExpanded: ["src", "main"], speedSearchMode: "filter" });
    key("ArrowDown");
    for (const c of "App") key(c);
    expect(labels(tree)).toEqual(["src", "main", "App.tsx"]);
  });

  it("the field's toggle switches to showing only matches without ending the search", () => {
    const { tree, key } = setup({ defaultExpanded: ["src", "main"], speedSearchField: true });
    for (const c of "App") key(c);
    expect(labels(tree)).toEqual(["src", "main", "App.tsx", "index.ts", "util.ts", "README.md"]);
    const toggle = screen.getByRole("button", { name: "Show Only Matches" });
    expect(fireEvent.mouseDown(toggle)).toBe(false);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(labels(tree)).toEqual(["src", "main", "App.tsx"]);
    fireEvent.click(toggle);
    expect(labels(tree)).toHaveLength(6);
  });

  it("a row expanded while only matches show lists all of its contents", () => {
    const { tree, key } = setup({ defaultExpanded: ["src"], speedSearchMode: "filter" });
    for (const c of "main") key(c);
    expect(labels(tree)).toEqual(["src", "main"]);
    const main = within(tree).getAllByRole("treeitem")[1]!;
    fireEvent.mouseDown(main.querySelector("[data-tree-toggle]")!, { button: 0 });
    expect(labels(tree)).toEqual(["src", "main", "App.tsx", "index.ts"]);
    fireEvent.mouseDown(main.querySelector("[data-tree-toggle]")!, { button: 0 });
    expect(labels(tree)).toEqual(["src", "main"]);
    key("Escape");
    expect(labels(tree)).toEqual(["src", "main", "util.ts", "README.md"]);
  });

  it("keeps Show Only Matches on while rows are expanded or collapsed from the keyboard", () => {
    const { tree, key } = setup({ speedSearchField: true });
    for (const c of "src") key(c);
    fireEvent.click(screen.getByRole("button", { name: "Show Only Matches" }));
    expect(labels(tree)).toEqual(["src"]);
    key("ArrowRight");
    expect(labels(tree)).toEqual(["src", "main", "util.ts"]);
    expect(screen.getByRole("status")).toHaveTextContent("src");
    key("ArrowLeft");
    expect(labels(tree)).toEqual(["src"]);
    expect(screen.getByRole("status")).toHaveTextContent("src");
    key("Enter");
    expect(labels(tree)).toEqual(["src", "main", "util.ts"]);
    expect(screen.getByRole("status")).toHaveTextContent("src");
  });

  it("⌘F / Ctrl+F opens the field before anything is typed, and Escape closes it", () => {
    const os = usePlatform.getState().os;
    try {
      for (const [platform, init] of [
        ["macos", { metaKey: true }],
        ["windows", { ctrlKey: true }],
      ] as const) {
        usePlatform.setState({ os: platform });
        const { key, unmount } = setup({ speedSearchField: true });
        expect(screen.queryByRole("status")).toBeNull();
        key("f", init);
        expect(screen.getByRole("status")).toHaveTextContent("");
        key("u");
        expect(screen.getByRole("status")).toHaveTextContent("u");
        key("Escape");
        expect(screen.queryByRole("status")).toBeNull();
        unmount();
      }
    } finally {
      usePlatform.setState({ os });
    }
  });
});

describe("Tree occurrences", () => {
  it("selects the next / previous leaf, expanding its ancestors", () => {
    const handle = createRef<TreeHandle>();
    const onSelectionChange = vi.fn();
    const { tree, lead } = setup({ handleRef: handle, onSelectionChange });
    let step: ReturnType<TreeHandle["selectOccurrence"]> = null;
    act(() => void (step = handle.current!.selectOccurrence(1)));
    expect(step).toMatchObject({ key: "App.tsx", index: 1, total: 4 });
    expect(labels(tree)).toEqual(["src", "main", "App.tsx", "index.ts", "util.ts", "README.md"]);
    expect(lead()).toBe("App.tsx");
    expect(onSelectionChange).toHaveBeenLastCalledWith(
      new Set(["App.tsx"]),
      expect.objectContaining({ id: "App.tsx" }),
    );
    act(() => void (step = handle.current!.selectOccurrence(1)));
    expect(step).toMatchObject({ key: "index.ts", index: 2 });
    act(() => void (step = handle.current!.selectOccurrence(-1)));
    expect(step).toMatchObject({ key: "App.tsx", index: 1 });
    act(() => void (step = handle.current!.selectOccurrence(-1)));
    expect(step).toBeNull();
    expect(lead()).toBe("App.tsx");
  });

  it("starts from the selected group and honours isOccurrence", () => {
    const handle = createRef<TreeHandle>();
    const { key } = setup({ handleRef: handle, isOccurrence: (n) => n.id !== "src" });
    key("ArrowDown"); // src
    let step: ReturnType<TreeHandle["selectOccurrence"]> = null;
    act(() => void (step = handle.current!.selectOccurrence(1)));
    expect(step).toMatchObject({ key: "main", index: 1, total: 5 });
    act(() => void (step = handle.current!.selectOccurrence(-1)));
    expect(step).toBeNull();
  });

  it("skips the lead's subtree on request", () => {
    const handle = createRef<TreeHandle>();
    const { key } = setup({ handleRef: handle, defaultExpanded: ["src"] });
    key("ArrowDown");
    key("ArrowDown"); // main
    let step: ReturnType<TreeHandle["selectOccurrence"]> = null;
    act(() => void (step = handle.current!.selectOccurrence(1, { skipSubtree: true })));
    expect(step).toMatchObject({ key: "util.ts", index: 3 });
  });
});

describe("siblingPositions", () => {
  it("numbers rows among siblings", async () => {
    const { siblingPositions } = await import("./Tree");
    expect(
      siblingPositions([{ parentKey: null }, { parentKey: "a" }, { parentKey: "a" }, { parentKey: null }]),
    ).toEqual([
      [1, 2],
      [1, 2],
      [2, 2],
      [2, 2],
    ]);
  });
});

describe("Tree horizontal scrolling", () => {
  const spacer = (tree: HTMLElement) => tree.querySelector<HTMLElement>("[data-content-width]");
  // Widths are measured on the next animation frame.
  const frame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

  it("is off unless asked for", () => {
    const { tree } = setup();
    expect(spacer(tree)).toBeNull();
  });

  it("remeasures mounted rows with the same key, including narrower content", async () => {
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(640);
    try {
      const { tree, key } = setup({ horizontalScroll: true, defaultExpanded: ["src"] });
      await frame();
      expect(spacer(tree)?.style.width).toBe("640px");
      width.mockReturnValue(100);
      key("ArrowDown");
      await frame();
      expect(spacer(tree)?.style.width).toBe("100px");
    } finally {
      width.mockRestore();
    }
  });

  it("measures once per frame however many times it renders", async () => {
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(640);
    try {
      const { tree, key } = setup({ horizontalScroll: true, defaultExpanded: ["src"] });
      await frame();
      width.mockClear();
      key("ArrowDown");
      key("ArrowDown");
      key("ArrowDown");
      expect(width).not.toHaveBeenCalled();
      await frame();
      expect(width).toHaveBeenCalledTimes(tree.querySelectorAll("[data-row]").length);
    } finally {
      width.mockRestore();
    }
  });

  it("measures its rows once after the pane stops resizing", async () => {
    const observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        targets = new Set<Element>();
        constructor(callback: ResizeObserverCallback) {
          observers.push({ callback, targets: this.targets });
        }
        observe(target: Element) {
          this.targets.add(target);
        }
        unobserve(target: Element) {
          this.targets.delete(target);
        }
        disconnect() {
          this.targets.clear();
        }
      },
    );
    const resize = (tree: HTMLElement, all: boolean) =>
      act(() => {
        for (const { callback, targets } of observers) {
          const entries = [...targets].filter((target) => all || target !== tree).map((target) => ({ target }));
          if (targets.has(tree) && [...targets].some((target) => target.hasAttribute("data-row")))
            callback(entries as unknown as ResizeObserverEntry[], {} as ResizeObserver);
        }
      });
    let shown = 300;
    const pane = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => shown);
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(640);
    try {
      const { tree } = setup({ horizontalScroll: true, defaultExpanded: ["src"] });
      await frame();
      resize(tree, true); // What the observer reports first.
      await frame();
      width.mockClear();
      width.mockReturnValue(700);
      for (let i = 0; i < 3; i++) {
        shown += 10;
        resize(tree, true);
        // The rows follow in a batch of their own when the tree renders in between.
        resize(tree, false);
        // oxlint-disable-next-line no-await-in-loop -- one resize a frame
        await frame();
      }
      expect(width).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(spacer(tree)?.style.width).toBe("700px"));
      expect(width).toHaveBeenCalledTimes(tree.querySelectorAll("[data-row]").length);

      // Rows that change alone, as with another font, and a pane shown again are measured right away.
      width.mockReturnValue(720);
      resize(tree, false);
      await frame();
      expect(spacer(tree)?.style.width).toBe("720px");
      shown = 0;
      resize(tree, true);
      await frame();
      width.mockReturnValue(740);
      shown = 300;
      resize(tree, true);
      await frame();
      expect(spacer(tree)?.style.width).toBe("740px");
    } finally {
      width.mockRestore();
      pane.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("removes widths belonging to collapsed descendants", async () => {
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.textContent === "util.ts" ? 640 : 100;
    });
    try {
      const { tree, key } = setup({ horizontalScroll: true, defaultExpanded: ["src"] });
      await frame();
      expect(spacer(tree)?.style.width).toBe("640px");
      key("Home");
      key("ArrowLeft");
      await frame();
      expect(spacer(tree)?.style.width).toBe("100px");
    } finally {
      width.mockRestore();
    }
  });

  it("measures without the viewport minimum and restores it before returning", async () => {
    const minimums: string[] = [];
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.hasAttribute("data-row")) minimums.push(this.style.minWidth);
      return parseFloat(this.style.minWidth) === 0 ? 100 : 800;
    });
    try {
      const { tree } = setup({ horizontalScroll: true });
      await frame();
      expect(spacer(tree)?.style.width).toBe("100px");
      expect(minimums.length).toBeGreaterThan(0);
      expect(minimums.every((value) => parseFloat(value) === 0)).toBe(true);
      for (const row of tree.querySelectorAll<HTMLElement>("[data-row]")) expect(row.style.minWidth).toBe("");
    } finally {
      width.mockRestore();
    }
  });
});

describe("Tree wheel scrolling", () => {
  const { os } = usePlatform.getState();
  afterEach(() => {
    usePlatform.setState({ os });
    delete document.documentElement.dataset.reduceMotion;
    vi.useRealTimers();
  });

  function scrollable({
    os: platformOs = "windows",
    horizontalOverlay = false,
  }: { os?: string; horizontalOverlay?: boolean } = {}) {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    usePlatform.setState({ os: platformOs });
    const { tree } = setup(horizontalOverlay ? { horizontalScroll: true, overlayHorizontalScrollbar: true } : {});
    let scrollHeight = 20_000;
    Object.defineProperty(tree, "clientHeight", { value: 200 });
    Object.defineProperty(tree, "scrollHeight", { get: () => scrollHeight, configurable: true });
    tree.scrollTo = ((to: ScrollToOptions) => {
      const max = Math.max(0, scrollHeight - tree.clientHeight);
      tree.scrollTop = Math.max(0, Math.min(to.top ?? tree.scrollTop, max));
    }) as typeof tree.scrollTo;
    // `ticks` is 120 per mouse notch; a trackpad sends other values.
    const wheel = (deltaY: number, ticks = -1.2 * deltaY, deltaX = 0) => {
      const event = new WheelEvent("wheel", { deltaY, deltaX, bubbles: true, cancelable: true });
      Object.defineProperty(event, "wheelDeltaY", { value: ticks });
      act(() => void tree.dispatchEvent(event));
      return event;
    };
    return {
      tree,
      wheel,
      run: (ms: number) => act(() => void vi.advanceTimersByTime(ms)),
      setScrollHeight: (value: number) => (scrollHeight = value),
    };
  }

  it("animates mouse notches and covers the whole distance of a fast spin", () => {
    const { tree, wheel, run } = scrollable();
    expect(wheel(100).defaultPrevented).toBe(true);
    expect(tree.scrollTop).toBe(0);
    run(32);
    expect(tree.scrollTop).toBeGreaterThan(0);
    expect(tree.scrollTop).toBeLessThan(100);
    wheel(100);
    // The browser joins notches it could not deliver in time.
    wheel(400);
    run(1000);
    expect(tree.scrollTop).toBe(600);
  });

  it("stops when something else scrolls", () => {
    const { tree, wheel, run } = scrollable();
    wheel(100);
    run(32);
    tree.scrollTop = 5000;
    run(1000);
    expect(tree.scrollTop).toBe(5000);
  });

  it.each([
    ["a trackpad", () => {}, -36],
    ["reduced motion", () => (document.documentElement.dataset.reduceMotion = ""), -120],
    ["other systems", () => usePlatform.setState({ os: "macos" }), -120],
  ])("scrolls at once with %s", (_name, prepare, ticks) => {
    const { tree, wheel } = scrollable();
    prepare();
    wheel(100, ticks);
    expect(tree.scrollTop).toBe(100);
  });

  it("cancels macOS wheel input at the top and bottom without scrolling", () => {
    const { tree, wheel } = scrollable({ os: "macos" });
    expect(wheel(-100).defaultPrevented).toBe(true);
    expect(tree.scrollTop).toBe(0);
    tree.scrollTop = 19_800;
    expect(wheel(100).defaultPrevented).toBe(true);
    expect(tree.scrollTop).toBe(19_800);
  });

  it("scrolls macOS wheel input only from the main-thread offset", () => {
    const { tree, wheel } = scrollable({ os: "macos" });
    expect(wheel(100).defaultPrevented).toBe(true);
    expect(tree.scrollTop).toBe(100);
    expect(wheel(-40).defaultPrevented).toBe(true);
    expect(tree.scrollTop).toBe(60);
  });

  it("cancels macOS vertical wheel input at horizontal overlay limits", () => {
    const { tree, wheel } = scrollable({ os: "macos", horizontalOverlay: true });
    Object.defineProperty(tree, "clientWidth", { value: 200 });
    Object.defineProperty(tree, "scrollWidth", { value: 1000 });
    expect(wheel(-100).defaultPrevented).toBe(true);
    expect(tree.scrollTop).toBe(0);
    tree.scrollTop = 19_800;
    expect(wheel(100).defaultPrevented).toBe(true);
    expect(tree.scrollTop).toBe(19_800);
  });

  it("keeps the scripted path after macOS content height changes", () => {
    const { tree, wheel, setScrollHeight } = scrollable({ os: "macos" });
    // Everything fits: the wheel scrolls the page around the tree.
    setScrollHeight(200);
    expect(wheel(100).defaultPrevented).toBe(false);
    expect(tree.scrollTop).toBe(0);
    setScrollHeight(20_000);
    expect(wheel(100).defaultPrevented).toBe(true);
    expect(tree.scrollTop).toBe(100);
  });
});

describe("Tree scroll following", () => {
  let scrollTo: ReturnType<typeof vi.fn>;
  let original: PropertyDescriptor | undefined;

  beforeAll(() => {
    // jsdom has no Element.scrollTo; virtual-core calls it to write scrollTop.
    scrollTo = vi.fn();
    original = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTo");
    Object.defineProperty(Element.prototype, "scrollTo", { value: scrollTo, configurable: true, writable: true });
  });

  afterAll(() => {
    if (original) Object.defineProperty(Element.prototype, "scrollTo", original);
    else delete (Element.prototype as { scrollTo?: unknown }).scrollTo;
  });

  it("brings the keyboard lead into view", () => {
    const { key } = setup();
    scrollTo.mockClear();
    key("End");
    expect(scrollTo).toHaveBeenCalled();
  });

  it("keeps the viewport when expanding a folder above the selection", () => {
    // The selected file stays selected while rows inserted above it shift its
    // index; scrolling then would jump to the selection from the opened folder.
    const { tree } = setup({ defaultSelected: ["README.md"] });
    scrollTo.mockClear();
    const chevron = tree.querySelector("[data-tree-toggle]");
    expect(chevron).not.toBeNull();
    fireEvent.mouseDown(chevron!, { button: 0 });
    expect(scrollTo).not.toHaveBeenCalled();
    // The folder did open, inserting rows above the selection.
    expect(within(tree).queryAllByRole("treeitem").length).toBeGreaterThan(2);
  });

  it.each(["defaultSelected", "selected"] as const)("scrolls a late %s lead once when its row loads", (selection) => {
    const view = (roots: N[]) => (
      <Tree<N>
        roots={roots}
        getKey={(n) => n.id}
        getLabel={(n) => n.id}
        getChildren={(n) => n.children}
        isExpandable={(n) => n.id === "src" || !!n.children}
        defaultExpanded={["src"]}
        {...{ [selection]: new Set(["late.ts"]) }}
      />
    );
    const { rerender } = render(view([{ id: "src" }]));
    scrollTo.mockClear();
    // An intermediate load still does not contain the selected row.
    rerender(view([{ id: "src", children: [{ id: "main", children: [{ id: "App.tsx" }] }] }]));
    expect(scrollTo).not.toHaveBeenCalled();
    rerender(view([{ id: "src", children: [{ id: "main", children: [{ id: "App.tsx" }] }, { id: "late.ts" }] }]));
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("treeitem", { name: "late.ts" })).toHaveAttribute("aria-selected", "true");
    scrollTo.mockClear();
    const folder = screen.getByRole("treeitem", { name: "main" });
    fireEvent.mouseDown(folder.querySelector("[data-tree-toggle]")!, { button: 0 });
    expect(screen.getByRole("treeitem", { name: "App.tsx" })).toBeInTheDocument();
    expect(scrollTo).not.toHaveBeenCalled();
    fireEvent.mouseDown(folder.querySelector("[data-tree-toggle]")!, { button: 0 });
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("replaces a pending lead when the user selects another row", () => {
    const view = (roots: N[]) => (
      <Tree<N>
        roots={roots}
        getKey={(n) => n.id}
        getLabel={(n) => n.id}
        getChildren={(n) => n.children}
        isExpandable={(n) => !!n.children}
        defaultSelected={["late.ts"]}
      />
    );
    const { rerender } = render(view([{ id: "README.md" }]));
    fireEvent.keyDown(screen.getByRole("tree"), { key: "End" });
    scrollTo.mockClear();
    rerender(view([{ id: "late.ts" }, { id: "README.md" }]));
    expect(screen.getByRole("treeitem", { name: "README.md" })).toHaveAttribute("aria-selected", "true");
    expect(scrollTo).not.toHaveBeenCalled();
  });

  const tall: N[] = Array.from({ length: 100 }, (_, i) => ({ id: `row ${i}` }));

  it("explicitly reveals an unchanged lead", () => {
    const handle = createRef<TreeHandle>();
    setup({ roots: tall, handleRef: handle, defaultSelected: ["row 60"] });
    scrollTo.mockClear();
    act(() => handle.current!.reveal("row 60"));
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it("reveals a row already in view without scrolling", () => {
    const handle = createRef<TreeHandle>();
    const { lead } = setup({ roots: tall, handleRef: handle });
    fireEvent.mouseDown(screen.getByRole("treeitem", { name: "row 20" }), { button: 0 });
    expect(lead()).toBe("row 20");
    scrollTo.mockClear();
    act(() => handle.current!.reveal("row 20"));
    expect(scrollTo).not.toHaveBeenCalled();
    expect(lead()).toBe("row 20");
  });

  it("reveals a row at the bottom edge without centering it when the offset is rounded to a device pixel", () => {
    const handle = createRef<TreeHandle>();
    const { tree } = setup({ roots: tall, handleRef: handle });
    const row = screen.getByRole("treeitem", { name: "row 30" });
    const end = parseFloat(row.style.top) + parseFloat(row.style.height);
    tree.scrollTop = end - tree.clientHeight - 0.4;
    fireEvent.mouseDown(row, { button: 0 });
    scrollTo.mockClear();
    act(() => handle.current!.reveal("row 30"));
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("centers the focused tree's selection without changing it", () => {
    const { tree, key, lead } = setup({ defaultSelected: ["README.md"] });
    key("End");
    expect(lead()).toBe("README.md");
    expect(document.activeElement).toBe(tree);
    expect(getContext().treeFocus).toBe(true);
    scrollTo.mockClear();
    scrollFocusedTreeToCenter();
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(lead()).toBe("README.md");
    fireEvent.blur(tree);
    scrollTo.mockClear();
    scrollFocusedTreeToCenter();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("brings speed search matches into view", () => {
    const { key, lead } = setup({ defaultExpanded: ["src", "main"] });
    key("Home");
    scrollTo.mockClear();
    key("u");
    expect(lead()).toBe("util.ts");
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });
});

describe("Tree indents", () => {
  // Settings › Appearance › "Use smaller indents in trees" sets `--tree-indent`
  // on the root; the row padding reads it so the setting reaches every tree at
  // once, without a restart, and chevrons keep aligning with it.
  const pads = (root: HTMLElement) =>
    within(root)
      .queryAllByRole("treeitem")
      .map((el) => el.style.paddingLeft);

  it("pads each level through --tree-indent, falling back to the indent prop", () => {
    const { tree } = setup({ defaultExpanded: ["src"] });
    expect(pads(tree)).toEqual([
      "calc(0px + 0 * var(--tree-indent, 18px))", // src
      "calc(0px + 1 * var(--tree-indent, 18px))", // main
      "calc(0px + 1 * var(--tree-indent, 18px))", // util.ts
      "calc(0px + 0 * var(--tree-indent, 18px))", // README.md
    ]);
  });

  it("honours a custom indent prop as the fallback value", () => {
    const { tree } = setup({ defaultExpanded: ["src"], indent: 16 });
    expect(pads(tree)[1]).toBe("calc(0px + 1 * var(--tree-indent, 16px))");
  });

  it("indents lazy-loading placeholder rows past their parent level", () => {
    const { tree, key } = setup({ getChildren: () => undefined, loadChildren: () => undefined });
    key("ArrowDown");
    key("ArrowRight");
    // Loading placeholders are `role="presentation"`, not tree items.
    const placeholder = tree.querySelector<HTMLElement>('[role="presentation"]');
    expect(placeholder?.style.paddingLeft).toBe("calc(20px + 1 * var(--tree-indent, 18px))");
  });
});

describe("Tree double-click", () => {
  it("selects on the first press without cancelling its default", () => {
    const { tree } = setup();
    const row = within(tree).getByRole("treeitem", { name: "README.md" });
    expect(fireEvent.mouseDown(row, { button: 0, detail: 1 })).toBe(true);
    expect(row).toHaveAttribute("aria-selected", "true");
  });

  it("cancels the second press so double-clicking cannot select label text, and still activates", () => {
    const { tree, onActivate } = setup();
    const row = within(tree).getByRole("treeitem", { name: "README.md" });
    fireEvent.mouseDown(row, { button: 0, detail: 1 });
    // The browser starts its word selection on this press; cancelling it keeps
    // the labels unselected (jsdom reports cancellation through dispatchEvent).
    expect(fireEvent.mouseDown(row, { button: 0, detail: 2 })).toBe(false);
    fireEvent.doubleClick(row);
    expect(onActivate).toHaveBeenCalledWith(expect.objectContaining({ id: "README.md" }), expect.anything());
    expect(row).toHaveAttribute("aria-selected", "true");
  });

  it("still expands a folder on double-click", () => {
    const { tree } = setup();
    const row = within(tree).getByRole("treeitem", { name: "src" });
    fireEvent.mouseDown(row, { button: 0, detail: 1 });
    fireEvent.mouseDown(row, { button: 0, detail: 2 });
    fireEvent.doubleClick(row);
    expect(labels(tree)).toEqual(["src", "main", "util.ts", "README.md"]);
  });
});

describe("Tree autoFocus", () => {
  it("marks the tree as its window's focus target only when asked", () => {
    const { tree, unmount } = setup({ autoFocus: true });
    expect(tree.hasAttribute("data-autofocus")).toBe(true);
    unmount();
    expect(setup().tree.hasAttribute("data-autofocus")).toBe(false);
  });
});

/**
 * A parent that owns `expanded` and never applies the changes the tree asks for.
 */
function IgnoringExpandParent({ roots }: { roots: N[] }) {
  return (
    <Tree<N>
      stickyScroll
      aria-label="Files"
      roots={roots}
      getKey={(node) => node.id}
      getLabel={(node) => node.id}
      getChildren={(node) => node.children}
      isExpandable={(node) => !!node.children}
      expanded={STICKY_EXPANDED}
      rowHeight={24}
    />
  );
}

const STICKY_EXPANDED: ReadonlySet<string> = new Set(["root", "src"]);

describe("Tree sticky scroll", () => {
  const stickyData: N[] = [
    {
      id: "root",
      children: [{ id: "src", children: Array.from({ length: 40 }, (_, index) => ({ id: `f${index}` })) }],
    },
  ];
  let scrollTo: ReturnType<typeof vi.fn>;
  let original: PropertyDescriptor | undefined;

  beforeAll(() => {
    // jsdom has no Element.scrollTo; virtual-core calls it to write scrollTop.
    scrollTo = vi.fn();
    original = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTo");
    Object.defineProperty(Element.prototype, "scrollTo", { value: scrollTo, configurable: true, writable: true });
  });

  afterAll(() => {
    if (original) {
      Object.defineProperty(Element.prototype, "scrollTo", original);
    } else {
      delete (Element.prototype as { scrollTo?: unknown }).scrollTo;
    }
  });

  afterEach(() => {
    setTreeStickyScroll({ enabled: false, maxRows: 5 });
    scrollTo.mockReset();
  });

  const mount = (props: Partial<ComponentProps<typeof Tree<N>>> = {}) =>
    setup({ roots: stickyData, defaultExpanded: ["root", "src"], rowHeight: 24, ...props });
  const scrollTree = (tree: HTMLElement, offset: number) =>
    act(async () => {
      tree.scrollTop = offset;
      fireEvent.scroll(tree);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
  const stickyRows = (tree: HTMLElement) => [...tree.querySelectorAll<HTMLElement>("[data-sticky]")];
  /**
   * Makes `scrollTo` write `scrollTop` and send the scroll event, as a browser does, so a scroll can settle.
   * Unlike a browser it sends the event synchronously, so a scroll from a layout effect logs React's
   * "flushSync was called from inside a lifecycle method" here only (the e2e fixture logs nothing).
   */
  const writeScrolls = () =>
    scrollTo.mockImplementation(function (this: HTMLElement, options: ScrollToOptions) {
      if (options.top !== undefined) {
        this.scrollTop = options.top;
        fireEvent.scroll(this);
      }
    });
  /**
   * The tree's `scrollTop` after each of the next `count` frames.
   */
  const scrollTopPerFrame = async (tree: HTMLElement, count: number): Promise<number[]> => {
    if (count === 0) {
      return [];
    }
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    const sample = tree.scrollTop;
    return [sample, ...(await scrollTopPerFrame(tree, count - 1))];
  };

  it("renders no sticky rows without the prop or with the setting off", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const withoutProp = mount();
    await scrollTree(withoutProp.tree, 300);
    expect(withoutProp.tree.querySelector("[data-tree-sticky]")).toBeNull();
    withoutProp.unmount();

    setTreeStickyScroll({ enabled: false, maxRows: 5 });
    const settingOff = mount({ stickyScroll: true });
    await scrollTree(settingOff.tree, 300);
    expect(settingOff.tree.querySelector("[data-tree-sticky]")).toBeNull();
  });

  it("pins the ancestors of the top row", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const { tree } = mount({ stickyScroll: true });
    await scrollTree(tree, 300);
    const pinned = stickyRows(tree);
    expect(pinned.map((row) => row.textContent)).toEqual(["root", "src"]);
    expect(pinned.map((row) => row.dataset.row)).toEqual(["0", "1"]);
    expect(tree.querySelector("[data-tree-sticky]")).toHaveAttribute("aria-hidden", "true");
    expect(tree.firstElementChild).toHaveAttribute("data-tree-sticky");
    // The host has no height; the stack inside it carries the pinned height.
    expect(tree.querySelector<HTMLElement>("[data-tree-sticky] > [data-tree-sticky-stack]")?.style.height).toBe("48px");
    expect(pinned.some((row) => row.hasAttribute("id") || row.hasAttribute("role"))).toBe(false);
    expect(
      within(tree)
        .queryAllByRole("treeitem")
        .some((row) => row.hasAttribute("data-sticky")),
    ).toBe(false);
  });

  it("passes sticky to renderNode", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const renderNode = vi.fn((node: N) => node.id);
    const { tree } = mount({ stickyScroll: true, renderNode, defaultSelected: ["src"] });
    await scrollTree(tree, 300);
    expect(stickyRows(tree).map((row) => row.textContent)).toEqual(["root", "src"]);
    const calls = renderNode.mock.calls as unknown as [N, TreeRowState][];
    const pinned = calls.filter(([, state]) => state.sticky);
    expect(new Set(pinned.map(([node]) => node.id))).toEqual(new Set(["root", "src"]));
    expect(pinned.every(([, state]) => !state.selected && !state.lead)).toBe(true);
    expect(calls.filter(([, state]) => !state.sticky).every(([, state]) => state.sticky === false)).toBe(true);
    expect(calls.some(([node, state]) => node.id === "src" && state.sticky === false && state.selected)).toBe(true);
  });

  it("hides the stack while the tree has no height", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(0);
    try {
      const { tree } = mount({ stickyScroll: true });
      await scrollTree(tree, 300);
      expect(stickyRows(tree)).toEqual([]);
    } finally {
      height.mockRestore();
    }
  });

  it("does not measure sticky rows for the content width", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    let stickyReads = 0;
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.hasAttribute("data-sticky")) {
        stickyReads++;
        return 900;
      }
      return 640;
    });
    try {
      const { tree } = mount({ stickyScroll: true, horizontalScroll: true });
      await scrollTree(tree, 300);
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      expect(stickyRows(tree)).toHaveLength(2);
      expect(tree.querySelector<HTMLElement>("[data-content-width]")?.style.width).toBe("640px");
      expect(stickyReads).toBe(0);
    } finally {
      width.mockRestore();
    }
  });

  const stickySrc = stickyData[0]!.children![0]!;
  const geometry = { rowHeight: 24, padY: 4, viewportHeight: 600, maxRows: 5 };
  /**
   * The rendered rows of `roots` with `expanded` open, as the sticky computation reads them.
   */
  const flatten = (roots: N[], expanded: ReadonlySet<string>) => {
    const rows: StickyRowInfo[] = [];
    const walk = (nodes: N[], depth: number, parentKey: string | null) => {
      for (const node of nodes) {
        rows.push({ key: node.id, depth, parentKey });
        if (node.children && expanded.has(node.id)) {
          walk(node.children, depth + 1, node.id);
        }
      }
    };
    walk(roots, 0, null);
    return { rows, indexOfKey: new Map(rows.map((row, index) => [row.key, index])) };
  };
  const stickyRow = (tree: HTMLElement, label: string) => {
    const row = stickyRows(tree).find((candidate) => candidate.textContent === label);
    if (!row) {
      throw new Error(`no sticky row ${label}`);
    }
    return row;
  };

  it("selects a sticky row without toggling it and scrolls it to its slot", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const onSelectionChange = vi.fn();
    const { tree, onActivate } = mount({ stickyScroll: true, onSelectionChange });
    await scrollTree(tree, 300);
    fireEvent.mouseDown(stickyRow(tree, "src"), { button: 0, detail: 1 });
    expect(onSelectionChange).toHaveBeenLastCalledWith(new Set(["src"]), stickySrc);
    expect(within(tree).getByRole("treeitem", { name: "src" })).toHaveAttribute("aria-expanded", "true");
    const { rows, indexOfKey } = flatten(stickyData, new Set(["root", "src"]));
    expect(tree.scrollTop).toBe(stickyScrollTarget(rows, indexOfKey, geometry, 1, 1));
    expect(tree.scrollTop).toBe(4);
    expect(document.activeElement).toBe(tree);
    expect(onActivate).not.toHaveBeenCalled();
  });

  it("extends and toggles the selection through sticky rows as on real rows", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const onSelectionChange = vi.fn();
    const { tree } = mount({ stickyScroll: true, onSelectionChange, defaultSelected: ["f12"] });
    await scrollTree(tree, 300);
    fireEvent.mouseDown(stickyRow(tree, "src"), { button: 0, detail: 1, shiftKey: true });
    const range = new Set(["src", ...Array.from({ length: 13 }, (_, index) => `f${index}`)]);
    expect(onSelectionChange).toHaveBeenLastCalledWith(range, stickySrc);
    fireEvent.mouseDown(stickyRow(tree, "root"), { button: 0, detail: 1, metaKey: true });
    expect(onSelectionChange).toHaveBeenLastCalledWith(new Set([...range, "root"]), stickyData[0]);
    fireEvent.mouseDown(stickyRow(tree, "root"), { button: 0, detail: 1, metaKey: true });
    expect(onSelectionChange).toHaveBeenLastCalledWith(range, stickyData[0]);
  });

  it("ignores the second press of a double-click on a sticky row", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const onSelectionChange = vi.fn();
    const { tree } = mount({ stickyScroll: true, onSelectionChange });
    await scrollTree(tree, 300);
    const notPrevented = fireEvent.mouseDown(stickyRow(tree, "src"), { button: 0, detail: 2 });
    expect(notPrevented).toBe(false);
    expect(onSelectionChange).not.toHaveBeenCalled();
    expect(tree.scrollTop).toBe(300);
  });

  it("selects for the context menu without scrolling", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const onSelectionChange = vi.fn();
    const onContextMenu = vi.fn();
    const { tree } = mount({ stickyScroll: true, onSelectionChange, onContextMenu });
    await scrollTree(tree, 300);
    scrollTo.mockClear();
    const src = stickyRow(tree, "src");
    fireEvent.mouseDown(src, { button: 2 });
    fireEvent.contextMenu(src, { button: 2 });
    expect(onSelectionChange).toHaveBeenLastCalledWith(new Set(["src"]), stickySrc, "contextMenu");
    expect(onContextMenu).toHaveBeenCalledWith(stickySrc, new Set(["src"]), expect.anything());
    expect(tree.scrollTop).toBe(300);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "reserves macOS Control-click on the chevron for the context menu (sticky=%s)",
    async (sticky) => {
      const previousOs = usePlatform.getState().os;
      usePlatform.setState({ os: "macos" });
      setTreeStickyScroll({ enabled: sticky, maxRows: 5 });
      try {
        const onContextMenu = vi.fn();
        const onExpandedChange = vi.fn();
        const { tree } = mount({ stickyScroll: true, onContextMenu, onExpandedChange });
        if (sticky) await scrollTree(tree, 300);
        const row = sticky ? stickyRow(tree, "src") : within(tree).getByRole("treeitem", { name: "src" });
        const chevron = row.querySelector("[data-tree-toggle]")!;
        const offset = tree.scrollTop;
        fireEvent.mouseDown(chevron, { button: 0, ctrlKey: true });
        fireEvent.contextMenu(chevron, { ctrlKey: true });
        expect(onExpandedChange).not.toHaveBeenCalled();
        expect(onContextMenu).toHaveBeenCalledWith(stickySrc, new Set(["src"]), expect.anything());
        expect(tree.scrollTop).toBe(offset);
      } finally {
        usePlatform.setState({ os: previousOs });
      }
    },
  );

  it("collapses through the sticky chevron and keeps the folder under the pointer", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const onSelectionChange = vi.fn();
    const { tree, lead } = mount({ stickyScroll: true, onSelectionChange, defaultSelected: ["f20"] });
    await scrollTree(tree, 300);
    const chevron = stickyRow(tree, "src").querySelector("[data-tree-toggle]");
    expect(chevron).not.toBeNull();
    fireEvent.mouseDown(chevron!, { button: 0 });
    expect(within(tree).getByRole("treeitem", { name: "src" })).toHaveAttribute("aria-expanded", "false");
    expect(onSelectionChange).toHaveBeenLastCalledWith(new Set(["src"]), stickySrc);
    expect(lead()).toBe("src");
    const { rows, indexOfKey } = flatten(stickyData, new Set(["root"]));
    expect(tree.scrollTop).toBe(stickyScrollTarget(rows, indexOfKey, geometry, 1, 1));
  });

  it("puts a sticky row pressed during a filter under the pointer of the unfiltered rows", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const roots: N[] = [
      {
        id: "root",
        children: [
          { id: "a", children: Array.from({ length: 20 }, (_, index) => ({ id: `a${index}` })) },
          { id: "src", children: Array.from({ length: 40 }, (_, index) => ({ id: `f${index}` })) },
        ],
      },
    ];
    const expanded = ["root", "a", "src"];
    const { tree, key, lead } = mount({
      stickyScroll: true,
      roots,
      defaultExpanded: expanded,
      speedSearchMode: "filter",
    });
    key("f");
    key("3");
    expect(labels(tree)).not.toContain("a");
    await scrollTree(tree, 100);
    fireEvent.mouseDown(stickyRow(tree, "src"), { button: 0 });
    expect(labels(tree)).toContain("a");
    expect(lead()).toBe("src");
    const { rows, indexOfKey } = flatten(roots, new Set(expanded));
    expect(tree.scrollTop).toBe(stickyScrollTarget(rows, indexOfKey, geometry, indexOfKey.get("src")!, 1));
    expect(tree.scrollTop).toBe(508);
  });

  it("keeps PageDown and reveal clear of the stack", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const handle = createRef<TreeHandle>();
    const { tree, key, lead } = mount({ stickyScroll: true, handleRef: handle, defaultSelected: ["f5"] });
    Object.defineProperty(tree, "scrollHeight", { configurable: true, value: 42 * 24 + 8 });
    await scrollTree(tree, 300);
    expect(tree.querySelector<HTMLElement>("[data-tree-sticky] > div")?.style.height).toBe("48px");
    expect(lead()).toBe("f5");
    key("PageDown");
    // f5 is row 7; a page is floor((600 - 48) / 24) - 1 = 22 rows.
    expect(lead()).toBe("f27");
    await scrollTree(tree, 300);
    writeScrolls();
    // f11 starts at 316, under the stack (300..348). Centred at 28, it is clear of the stack there.
    act(() => {
      handle.current!.reveal("f11");
    });
    expect(await scrollTopPerFrame(tree, 10)).toEqual(Array(10).fill(28));
  });

  it("settles a revealed row centred when the stack leaves it clear", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    // A 72px pane holds a one-row stack.
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(72);
    const viewport = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(72);
    try {
      const handle = createRef<TreeHandle>();
      const { tree } = mount({ stickyScroll: true, handleRef: handle });
      Object.defineProperty(tree, "scrollHeight", { configurable: true, value: 42 * 24 + 8 });
      await scrollTree(tree, 42 * 24 + 8 - 72);
      writeScrolls();
      // f0 starts at 52; centred at 28, it sits right below a stack of `root` alone (28..52).
      act(() => {
        handle.current!.reveal("f0");
      });
      expect(await scrollTopPerFrame(tree, 10)).toEqual(Array(10).fill(28));
    } finally {
      height.mockRestore();
      viewport.mockRestore();
    }
  });

  it("puts a revealed row the stack would cover once centred right below the stack", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    // A 60px pane holds a one-row stack, taller than the space above a centred row.
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(60);
    const viewport = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(60);
    try {
      const handle = createRef<TreeHandle>();
      // f11 is already the lead: only the reveal scrolls.
      const { tree } = mount({ stickyScroll: true, handleRef: handle, defaultSelected: ["f11"] });
      Object.defineProperty(tree, "scrollHeight", { configurable: true, value: 42 * 24 + 8 });
      await scrollTree(tree, 0);
      writeScrolls();
      // f11 starts at 316; centred at 298, `src` covers it (298..322). At 292 it sits right below `src`.
      act(() => {
        handle.current!.reveal("f11");
      });
      expect(await scrollTopPerFrame(tree, 10)).toEqual(Array(10).fill(292));
    } finally {
      height.mockRestore();
      viewport.mockRestore();
    }
  });

  it("slides the last sticky row up under the next sibling", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const siblings: N[] = [
      {
        id: "root",
        children: ["a", "b"].map((folder) => ({
          id: folder,
          children: Array.from({ length: 20 }, (_, index) => ({ id: `${folder}${index}` })),
        })),
      },
    ];
    const { tree } = mount({ stickyScroll: true, roots: siblings, defaultExpanded: ["root", "a", "b"] });
    await scrollTree(tree, 494);
    const { rows, indexOfKey } = flatten(siblings, new Set(["root", "a", "b"]));
    const state = computeStickyRows(rows, indexOfKey, { ...geometry, scrollOffset: 494 });
    const last = state.rows[1]!;
    const push = 24 - last.top;
    expect(push).toBeGreaterThan(0);
    const pinned = stickyRows(tree);
    expect(pinned.map((row) => row.textContent)).toEqual(["root", "a"]);
    expect(pinned[1]!.parentElement!.style.height).toBe(`${24 - push}px`);
    expect(pinned[1]!.style.transform).toBe(`translateY(${-push}px)`);
    expect(pinned[0]!.style.transform).toBe("");
  });

  it("recomputes the cap when the viewport resizes", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 20 });
    const observed: Array<() => void> = [];
    class CapturingObserver {
      callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe() {
        observed.push(() => this.callback([], this as unknown as ResizeObserver));
      }
      unobserve() {}
      disconnect() {}
    }
    const previous = window.ResizeObserver;
    window.ResizeObserver = CapturingObserver as unknown as typeof ResizeObserver;
    globalThis.ResizeObserver = window.ResizeObserver;
    let height: { mockRestore(): void } | undefined;
    try {
      // d0 > d1 > ... > d11 > l0..l39: deep enough for the 40% cap to bind.
      let deep: N = { id: "d11", children: Array.from({ length: 40 }, (_, index) => ({ id: `l${index}` })) };
      for (let depth = 10; depth >= 0; depth--) {
        deep = { id: `d${depth}`, children: [deep] };
      }
      const expanded = Array.from({ length: 12 }, (_, depth) => `d${depth}`);
      const { tree } = mount({ stickyScroll: true, roots: [deep], defaultExpanded: expanded });
      await scrollTree(tree, 300);
      // 40% of 600 holds 10 rows.
      expect(stickyRows(tree).map((row) => row.textContent)).toEqual(expanded.slice(2));
      // 40% of 595 holds 9; the visible range is unchanged, so the tree itself does not render.
      height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(595);
      await act(async () => {
        for (const notify of observed) {
          notify();
        }
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(stickyRows(tree).map((row) => row.textContent)).toEqual(expanded.slice(3));
    } finally {
      height?.mockRestore();
      window.ResizeObserver = previous;
      globalThis.ResizeObserver = previous;
    }
  });

  it("drops a chevron collapse the parent never applied", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const { rerender } = render(<IgnoringExpandParent roots={stickyData} />);
    const tree = screen.getByRole("tree");
    await scrollTree(tree, 300);
    fireEvent.mouseDown(stickyRow(tree, "src").querySelector("[data-tree-toggle]")!, { button: 0 });
    expect(tree.scrollTop).toBe(300);
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    // A later, unrelated change of the rows, like a file watcher adding a file.
    rerender(<IgnoringExpandParent roots={[...stickyData, { id: "other" }]} />);
    expect(tree.scrollTop).toBe(300);
  });

  it("follows a keyboard lead change after a press on the sticky lead", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const onSelectionChange = vi.fn();
    const { tree, key } = mount({ stickyScroll: true, defaultSelected: ["src"], onSelectionChange });
    await scrollTree(tree, 300);
    fireEvent.mouseDown(stickyRow(tree, "src"), { button: 0, detail: 1 });
    expect(onSelectionChange).toHaveBeenLastCalledWith(new Set(["src"]), stickySrc);
    await scrollTree(tree, 300);
    scrollTo.mockClear();
    key("ArrowDown");
    expect(onSelectionChange).toHaveBeenLastCalledWith(new Set(["f0"]), stickySrc.children![0]);
    // f0 starts at 52, above the viewport: the lead is followed.
    expect(scrollTo).toHaveBeenCalled();
  });

  it("scrolls a row the stack covers to just below the stack", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const onSelectionChange = vi.fn();
    const { tree, key } = mount({ stickyScroll: true, defaultSelected: ["f13"], onSelectionChange });
    // jsdom has no layout; virtual-core clamps scroll targets to scrollHeight - clientHeight.
    Object.defineProperty(tree, "scrollHeight", { configurable: true, value: 42 * 24 + 8 });
    await scrollTree(tree, 300);
    writeScrolls();
    key("ArrowUp");
    expect(onSelectionChange).toHaveBeenLastCalledWith(new Set(["f12"]), stickySrc.children![12]);
    // f12 starts at 340, under the 48px stack (300..348): it ends up right below the stack.
    expect(await scrollTopPerFrame(tree, 10)).toEqual(Array(10).fill(340 - 48));
  });

  it("settles the first child of a pinned folder below the stack", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const { tree, key, lead } = mount({ stickyScroll: true, defaultSelected: ["f1"] });
    Object.defineProperty(tree, "scrollHeight", { configurable: true, value: 42 * 24 + 8 });
    await scrollTree(tree, 50);
    writeScrolls();
    key("ArrowUp");
    expect(lead()).toBe("f0");
    // f0 starts at 52, under `root` and `src` (50..98). Only at 4 does the stack, then empty, leave it clear.
    expect(await scrollTopPerFrame(tree, 10)).toEqual(Array(10).fill(4));
  });

  const realRow = (tree: HTMLElement, label: string) => within(tree).getByRole("treeitem", { name: label });

  it("activates the sticky-pressed row when the double-click ends on another real row", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const onSelectionChange = vi.fn();
    const { tree } = mount({ stickyScroll: true, onSelectionChange });
    await scrollTree(tree, 300);
    fireEvent.mouseDown(stickyRow(tree, "src"), { button: 0, detail: 1 });
    expect(onSelectionChange).toHaveBeenLastCalledWith(new Set(["src"]), stickySrc);
    // `src` landed below the pointer: the second press hits its parent's real row.
    const root = realRow(tree, "root");
    expect(fireEvent.mouseDown(root, { button: 0, detail: 2 })).toBe(false);
    fireEvent.doubleClick(root);
    expect(realRow(tree, "root")).toHaveAttribute("aria-expanded", "true");
    expect(realRow(tree, "src")).toHaveAttribute("aria-expanded", "false");
    expect(onSelectionChange).toHaveBeenCalledTimes(1);
  });

  it("activates the sticky-pressed row when the double-click ends on a sticky ancestor", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const onSelectionChange = vi.fn();
    const { tree } = mount({ stickyScroll: true, onSelectionChange });
    await scrollTree(tree, 300);
    fireEvent.mouseDown(stickyRow(tree, "src"), { button: 0, detail: 1 });
    // The row landed where the stack still covers the pointer with an ancestor.
    await scrollTree(tree, 300);
    const root = stickyRow(tree, "root");
    expect(fireEvent.mouseDown(root, { button: 0, detail: 2 })).toBe(false);
    expect(tree.scrollTop).toBe(300);
    fireEvent.doubleClick(root);
    expect(realRow(tree, "root")).toHaveAttribute("aria-expanded", "true");
    expect(realRow(tree, "src")).toHaveAttribute("aria-expanded", "false");
    expect(onSelectionChange).toHaveBeenCalledTimes(1);
    expect(onSelectionChange).toHaveBeenLastCalledWith(new Set(["src"]), stickySrc);
  });

  it("forgets the sticky press once a real row is pressed", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const { tree } = mount({ stickyScroll: true });
    await scrollTree(tree, 300);
    fireEvent.mouseDown(stickyRow(tree, "src"), { button: 0, detail: 1 });
    const root = realRow(tree, "root");
    fireEvent.mouseDown(root, { button: 0, detail: 1 });
    fireEvent.mouseDown(root, { button: 0, detail: 2 });
    fireEvent.doubleClick(root);
    expect(realRow(tree, "root")).toHaveAttribute("aria-expanded", "false");
  });

  it("activates the real row under a plain double-click", async () => {
    setTreeStickyScroll({ enabled: true, maxRows: 5 });
    const { tree, onActivate } = mount({ stickyScroll: true });
    await scrollTree(tree, 300);
    const file = realRow(tree, "f15");
    fireEvent.mouseDown(file, { button: 0, detail: 1 });
    fireEvent.mouseDown(file, { button: 0, detail: 2 });
    fireEvent.doubleClick(file);
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(onActivate).toHaveBeenCalledWith(stickySrc.children![15], expect.anything());
    expect(realRow(tree, "src")).toHaveAttribute("aria-expanded", "true");
  });
});
