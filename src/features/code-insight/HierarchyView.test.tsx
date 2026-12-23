import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { HierarchyItem } from "@/bindings";
import type { HierarchyRoot } from "./hierarchy";

// The tree mounts the rows of its virtual window only: here the first ten.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 22,
    getVirtualItems: () =>
      Array.from({ length: Math.min(count, 10) }, (_, index) => ({ index, key: index, start: index * 22, size: 22 })),
    measureElement: () => {},
    measure: () => {},
    scrollToIndex: () => {},
  }),
}));

const lspTypeHierarchy = vi.fn(async (): Promise<HierarchyItem[]> => []);
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, call: async <T,>(p: Promise<T>) => p, commands: { ...real.commands, lspTypeHierarchy } };
});
vi.mock("./ipc", async (orig) => ({
  ...(await orig<typeof import("./ipc")>()),
  withDocument: async <T,>(_path: string, fn: (doc: number) => Promise<T>) => fn(1),
  lspRequest: async <T,>(run: () => Promise<T>) => run(),
}));

const { useProject } = await import("@/platform/project");
const { useProjectRoots } = await import("@/platform/projectRoots");
const { HierarchyView, useHierarchyOptions } = await import("./HierarchyView");
const { useHierarchy, childId, ROOT_ID } = await import("./hierarchy");
const { setHierarchyScope } = await import("./hierarchyScope");

afterEach(() => {
  cleanup();
  useHierarchyOptions.setState({ sortAlphabetically: false });
});

const typeItem = (name: string, line: number): HierarchyItem => ({
  name,
  kind: "class",
  detail: null,
  path: "/p/Types.java",
  range: { start: { line, col: 0 }, end: { line: line + 5, col: 1 } },
  selectionRange: { start: { line, col: 0 }, end: { line, col: name.length } },
  fromRanges: [],
});

it("loads the level ahead of the rows on screen only", async () => {
  const items = Array.from({ length: 200 }, (_, i) => typeItem(`Impl${i}`, i));
  useHierarchy.setState((s) => ({
    mode: "type",
    direction: "outgoing",
    root: { name: "Runnable", path: "/p/Runnable.java", line: 0, col: 0 },
    children: new Map([[ROOT_ID, items.map((item) => ({ id: childId(ROOT_ID, item), item }))]]),
    expanded: [ROOT_ID],
    generation: s.generation + 1,
  }));
  render(<HierarchyView />);
  // The root row and the first nine subtypes are on screen.
  await vi.waitFor(() => expect(useHierarchy.getState().children.size).toBe(10));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(lspTypeHierarchy).toHaveBeenCalledTimes(9);
});

it("sorts each level by name with Sort Alphabetically, off by default as in IDEA", () => {
  const items = ["Zeta", "beta10", "Alpha", "beta2"].map((name, i) => typeItem(name, i));
  const alpha = childId(ROOT_ID, items[2]!);
  // Below Alpha: same-named classes in other packages, ordered by package.
  const nested = [
    { ...typeItem("Impl", 10), detail: "com.example.z" },
    { ...typeItem("Base", 11), detail: null },
    { ...typeItem("Impl", 12), detail: "com.example.a" },
  ];
  useHierarchy.setState((s) => ({
    mode: "type",
    direction: "outgoing",
    root: { name: "Runnable", path: "/p/Runnable.java", line: 0, col: 0 },
    children: new Map([
      [ROOT_ID, items.map((item) => ({ id: childId(ROOT_ID, item), item }))],
      [alpha, nested.map((item) => ({ id: childId(alpha, item), item }))],
    ]),
    expanded: [ROOT_ID, alpha],
    generation: s.generation + 1,
  }));
  expect(useHierarchyOptions.getState().sortAlphabetically).toBe(false);
  render(<HierarchyView />);
  // "name:line" from each row's tooltip; the line tells the two Impl classes apart.
  const rows = () =>
    screen.getAllByRole("treeitem").map((row) => {
      const [name, location] = (row.querySelector("[title]")?.getAttribute("title") ?? "").split("\n");
      return `${name}:${location?.split(":").pop()}`;
    });
  const unsorted = ["Runnable:1", "Zeta:1", "beta10:2", "Alpha:3", "Impl:11", "Base:12", "Impl:13", "beta2:4"];
  expect(rows()).toEqual(unsorted);

  const sort = screen.getByRole("button", { name: "Sort Alphabetically" });
  expect(sort.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(sort);
  expect(sort.getAttribute("aria-pressed")).toBe("true");
  expect(rows()).toEqual(["Runnable:1", "Alpha:3", "Base:12", "Impl:13", "Impl:11", "beta2:4", "beta10:2", "Zeta:1"]);
  expect(JSON.parse(localStorage.getItem("openidea.hierarchy.view.v1") ?? "{}")).toMatchObject({
    sortAlphabetically: true,
  });

  fireEvent.click(sort);
  expect(rows()).toEqual(unsorted);
});

const callItem = (name: string, path: string, line = 1): HierarchyItem => ({
  name,
  kind: "method",
  detail: null,
  path,
  range: { start: { line, col: 0 }, end: { line: line + 3, col: 1 } },
  selectionRange: { start: { line, col: 2 }, end: { line, col: 2 + name.length } },
  fromRanges: [{ start: { line: line + 1, col: 4 }, end: { line: line + 1, col: 10 } }],
});

it("filters Call Hierarchy callers by Scope (Production, Tests, Project Files, Current File, Custom Scopes)", async () => {
  const prevProject = useProject.getState();
  const prevRoots = useProjectRoots.getState();
  localStorage.clear();
  try {
    useProject.setState({
      project: { root: "/p", name: "p", isGit: false } as never,
      settings: { scopes: [{ name: "API", pattern: "file:src/main/java/api//*" }] } as never,
    });
    useProjectRoots.setState({
      root: "/p",
      detected: [
        { path: "src/main/java", kind: "source", detectedFrom: "pom.xml" },
        { path: "src/test/java", kind: "test", detectedFrom: "pom.xml" },
      ],
      attached: [],
    });

    const rootPath = "/p/src/main/java/OrderService.java";
    const prodApi = callItem("checkout", "/p/src/main/java/api/CheckoutController.java");
    const sameFile = callItem("saveBatch", rootPath, 10);
    const unitTest = callItem("testSaveOrder", "/p/src/test/java/OrderServiceTest.java");
    const libCaller = callItem("externalCall", "/libs/framework/Runner.java");
    const nestedTest = callItem("testCheckout", "/p/src/test/java/CheckoutTest.java");

    const prodNode = { id: childId(ROOT_ID, prodApi), item: prodApi };
    const sameNode = { id: childId(ROOT_ID, sameFile), item: sameFile };
    const testNode = { id: childId(ROOT_ID, unitTest), item: unitTest };
    const libNode = { id: childId(ROOT_ID, libCaller), item: libCaller };
    const nestedTestNode = { id: childId(prodNode.id, nestedTest), item: nestedTest };

    useHierarchy.setState((s) => ({
      mode: "call",
      direction: "incoming",
      root: { name: "saveOrder", path: rootPath, line: 1, col: 7 },
      children: new Map([
        [ROOT_ID, [sameNode, prodNode, testNode, libNode]],
        [prodNode.id, [nestedTestNode]],
      ]),
      expanded: [ROOT_ID, prodNode.id],
      generation: s.generation + 1,
    }));

    render(<HierarchyView />);
    const chooseScope = (label: string | RegExp) => {
      fireEvent.click(screen.getByRole("button", { name: "Scope" }));
      fireEvent.click(screen.getByRole("option", { name: label }));
    };

    // Default scope is All: every caller (production, test, library) is shown.
    expect(screen.getByText("checkout")).toBeInTheDocument();
    expect(screen.getByText("saveBatch")).toBeInTheDocument();
    expect(screen.getByText("testSaveOrder")).toBeInTheDocument();
    expect(screen.getByText("externalCall")).toBeInTheDocument();
    expect(screen.getByText("testCheckout")).toBeInTheDocument();

    // Production excludes unit tests (both top-level and nested) and external libraries.
    // `checkout`'s only loaded child (`testCheckout`) is filtered out, so it is no longer expandable;
    // `saveBatch` has not loaded its children yet, so it stays lazily expandable.
    chooseScope("Production");
    expect(screen.getByText("checkout")).toBeInTheDocument();
    expect(screen.getByText("saveBatch")).toBeInTheDocument();
    expect(screen.queryByText("testSaveOrder")).not.toBeInTheDocument();
    expect(screen.queryByText("testCheckout")).not.toBeInTheDocument();
    expect(screen.queryByText("externalCall")).not.toBeInTheDocument();
    expect(screen.getByText("checkout").closest("[role=treeitem]")).not.toHaveAttribute("aria-expanded");
    expect(screen.getByText("saveBatch").closest("[role=treeitem]")).toHaveAttribute("aria-expanded", "false");

    // Sort Alphabetically composes with the active Production scope filter.
    const itemNames = () =>
      screen
        .getAllByRole("treeitem")
        .map((row) => (row.querySelector("[title]")?.getAttribute("title") ?? "").split("\n")[0]);
    expect(itemNames()).toEqual(["saveOrder", "saveBatch", "checkout"]);
    fireEvent.click(screen.getByRole("button", { name: "Sort Alphabetically" }));
    expect(itemNames()).toEqual(["saveOrder", "checkout", "saveBatch"]);
    fireEvent.click(screen.getByRole("button", { name: "Sort Alphabetically" }));
    expect(itemNames()).toEqual(["saveOrder", "saveBatch", "checkout"]);

    // Tests shows only test callers.
    chooseScope("Tests");
    expect(screen.getByText("testSaveOrder")).toBeInTheDocument();
    expect(screen.queryByText("checkout")).not.toBeInTheDocument();
    expect(screen.queryByText("externalCall")).not.toBeInTheDocument();

    // Project Files includes production + test files, excluding external libraries.
    chooseScope("Project Files");
    expect(screen.getByText("checkout")).toBeInTheDocument();
    expect(screen.getByText("testSaveOrder")).toBeInTheDocument();
    expect(screen.queryByText("externalCall")).not.toBeInTheDocument();

    // Current File keeps only callers in the root's file.
    chooseScope("Current File");
    expect(screen.getByText("saveBatch")).toBeInTheDocument();
    expect(screen.queryByText("checkout")).not.toBeInTheDocument();
    expect(screen.queryByText("testSaveOrder")).not.toBeInTheDocument();

    // Opened at a call: the file it was opened in, not the called method's.
    const openedIn = (openedAt?: HierarchyRoot["openedAt"]) =>
      act(() => useHierarchy.setState((s) => ({ root: { ...s.root!, openedAt } })));
    openedIn({ name: "saveOrder", path: prodApi.path, line: 3, col: 4 });
    expect(screen.getByText("checkout")).toBeInTheDocument();
    expect(screen.queryByText("saveBatch")).not.toBeInTheDocument();
    openedIn();
    // A called method's hierarchy asks at its declaration.
    act(() => useHierarchy.setState((s) => ({ root: { ...s.root!, openedIn: prodApi.path } })));
    expect(screen.getByText("checkout")).toBeInTheDocument();
    expect(screen.queryByText("saveBatch")).not.toBeInTheDocument();
    act(() => useHierarchy.setState((s) => ({ root: { ...s.root!, openedIn: undefined } })));

    // Custom scope from Settings › Scopes matches by pattern.
    chooseScope(/^API/);
    expect(screen.getByText("checkout")).toBeInTheDocument();
    expect(screen.queryByText("saveBatch")).not.toBeInTheDocument();
    expect(screen.queryByText("testSaveOrder")).not.toBeInTheDocument();

    // Removing the active custom scope falls back to All instead of hiding everything.
    act(() => {
      useProject.setState({ settings: { scopes: [] } as never });
    });
    expect(screen.getByText("testSaveOrder")).toBeInTheDocument();
    expect(screen.getByText("externalCall")).toBeInTheDocument();
  } finally {
    setHierarchyScope("/p", "all");
    localStorage.clear();
    useProject.setState(prevProject, true);
    useProjectRoots.setState(prevRoots, true);
  }
});

it("shows a scope-specific empty label when all callers are filtered out and skips look-ahead for hidden subtypes", async () => {
  const prevProject = useProject.getState();
  const prevRoots = useProjectRoots.getState();
  localStorage.clear();
  lspTypeHierarchy.mockClear();
  try {
    useProject.setState({ project: { root: "/p", name: "p", isGit: false } as never, settings: {} as never });
    useProjectRoots.setState({
      root: "/p",
      detected: [
        { path: "src/main/java", kind: "source", detectedFrom: "pom.xml" },
        { path: "src/test/java", kind: "test", detectedFrom: "pom.xml" },
      ],
      attached: [],
    });

    const testOnly = callItem("onlyTestCaller", "/p/src/test/java/OrderServiceTest.java");
    useHierarchy.setState((s) => ({
      mode: "call",
      direction: "incoming",
      root: { name: "saveOrder", path: "/p/src/main/java/OrderService.java", line: 1, col: 7 },
      children: new Map([[ROOT_ID, [{ id: childId(ROOT_ID, testOnly), item: testOnly }]]]),
      expanded: [ROOT_ID],
      generation: s.generation + 1,
    }));

    const view = render(<HierarchyView />);
    fireEvent.click(screen.getByRole("button", { name: "Scope" }));
    fireEvent.click(screen.getByRole("option", { name: "Production" }));
    expect(screen.queryByText("onlyTestCaller")).not.toBeInTheDocument();
    expect(screen.getByText("— none in Production")).toBeInTheDocument();
    expect(screen.getByText("saveOrder").closest("[role=treeitem]")).not.toHaveAttribute("aria-expanded");

    // Switching to Type Hierarchy while Production is active skips look-ahead prefetch for hidden test subtypes.
    const prodSub: HierarchyItem = { ...typeItem("ProdImpl", 1), path: "/p/src/main/java/ProdImpl.java" };
    const testSub: HierarchyItem = { ...typeItem("MockImpl", 1), path: "/p/src/test/java/MockImpl.java" };
    act(() => {
      useHierarchy.setState((s) => ({
        mode: "type",
        direction: "outgoing",
        root: { name: "Service", path: "/p/src/main/java/Service.java", line: 0, col: 0 },
        children: new Map([
          [
            ROOT_ID,
            [
              { id: childId(ROOT_ID, prodSub), item: prodSub },
              { id: childId(ROOT_ID, testSub), item: testSub },
            ],
          ],
        ]),
        expanded: [ROOT_ID],
        generation: s.generation + 1,
      }));
    });
    await vi.waitFor(() => expect(lspTypeHierarchy).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(lspTypeHierarchy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("ProdImpl")).toBeInTheDocument();
    expect(screen.queryByText("MockImpl")).not.toBeInTheDocument();

    // Switching back to All reveals the test subtype and prefetches its level.
    fireEvent.click(screen.getByRole("button", { name: "Scope" }));
    fireEvent.click(screen.getByRole("option", { name: "All" }));
    expect(screen.getByText("MockImpl")).toBeInTheDocument();
    await vi.waitFor(() => expect(lspTypeHierarchy).toHaveBeenCalledTimes(2));
    view.unmount();
  } finally {
    setHierarchyScope("/p", "all");
    localStorage.clear();
    useProject.setState(prevProject, true);
    useProjectRoots.setState(prevRoots, true);
  }
});
