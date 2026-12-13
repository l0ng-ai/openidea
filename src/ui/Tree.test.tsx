import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import type { ComponentProps } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { scrollFocusedTreeToCenter, Tree, type TreeHandle, type TreeRowState } from "./Tree";
import { setTreeStickyScroll } from "./treeStickyScroll";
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
    const end = Number(/translateY\(([\d.]+)px\)/.exec(row.style.transform)![1]) + parseFloat(row.style.height);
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

  afterEach(() => setTreeStickyScroll({ enabled: false, maxRows: 5 }));

  const mount = (props: Partial<ComponentProps<typeof Tree<N>>> = {}) =>
    setup({ roots: stickyData, defaultExpanded: ["root", "src"], rowHeight: 24, ...props });
  const scrollTree = (tree: HTMLElement, offset: number) =>
    act(async () => {
      tree.scrollTop = offset;
      fireEvent.scroll(tree);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
  const stickyRows = (tree: HTMLElement) => [...tree.querySelectorAll<HTMLElement>("[data-sticky]")];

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
});
