import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { OutlineItem, Settings } from "@/platform/ipc";
import type { EditorStatus } from "../controller";

const { openFile, slots } = vi.hoisted(() => ({ openFile: vi.fn(async () => {}), slots: new Map() }));

/** Writes the dotted key into the current settings, as the host does. */
const ipc = vi.hoisted(() => ({
  settingsSet: vi.fn(async (_scope: string, key: string, value: string) => {
    const { useProject } = await import("@/platform/project");
    const settings = structuredClone(useProject.getState().settings ?? {}) as Record<string, unknown>;
    const path = key.split(".");
    let node = settings;
    for (const part of path.slice(0, -1)) node = (node[part] ??= {}) as Record<string, unknown>;
    node[path.at(-1)!] = JSON.parse(value);
    return { status: "ok" as const, data: settings };
  }),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, ...ipc } };
});

vi.mock("../controller", async () => {
  const { create } = await import("zustand");
  return {
    editorController: () => ({ openFile, slots }),
    useEditorStatus: create<{ status: EditorStatus | null }>(() => ({ status: null })),
    useGotoLine: create(() => ({ open: false })),
    useTabs: create(() => ({ panes: {}, activePane: "" })),
    isTextInput: (input: { kind: string }) => input.kind === "file" || input.kind === "virtual",
  };
});

const { KINDS } = vi.hoisted(() => ({
  KINDS: {} as Record<string, { kind: "class" | "interface"; springBoot?: boolean }>,
}));
// The JVM presentation batch is covered in filePresentation.cache.test.tsx; here the
// resolved presentation is staged per path and the real icon mapping still runs.
vi.mock("@/ui/filePresentation", async (original) => {
  const mod = await original<typeof import("@/ui/filePresentation")>();
  return {
    ...mod,
    useFilePresentation: (path: string) => {
      const info = KINDS[path] && { springBoot: false, runnable: false, deprecated: false, ...KINDS[path] };
      return {
        icon: mod.presentationIcon(path, info, [], null, false),
        runnable: !!info?.runnable,
        deprecated: !!info?.deprecated,
      };
    },
  };
});

// The real chain still runs; the spy only counts scans so hidden strips can be
// checked for not consulting the outline.
vi.mock("./outline", async (original) => {
  const mod = await original<typeof import("./outline")>();
  return { ...mod, symbolChain: vi.fn(mod.symbolChain) };
});

const { useEditorStatus, useTabs } = await import("../controller");
const { useDocMeta, useOutline } = await import("../model/document");
const { useProject } = await import("@/platform/project");
const { clearProjectViewLead, setProjectViewLead, useEditorNavigation } = await import("@/workbench/contributions");
const { Breadcrumbs, CodeBreadcrumbs, CaretStatus } = await import("./StatusItems");
const { NavBarPopup } = await import("./NavBarPopup");
const { openNavBarPopup, useNavBarPopup } = await import("./navBarState");
const { useContextMenuStore } = await import("@/ui");
const { clearBreadcrumbOverrides, useBreadcrumbOverrides } = await import("../breadcrumbs");
const { symbolChain } = await import("./outline");

afterEach(() => clearBreadcrumbOverrides());

const PATH = "/p/Orders.ts";
const span = (from: number, to: number) => ({ start: { line: from, col: 0 }, end: { line: to, col: 0 } });
const item = (name: string, from: number, to: number, children: OutlineItem[] = []): OutlineItem =>
  ({
    name,
    detail: null,
    kind: "method",
    range: span(from, to),
    selection_range: span(from, from),
    children,
  }) as OutlineItem;

const caret = (line: number, col: number): EditorStatus => ({
  path: PATH,
  doc: 1,
  line,
  col,
  offset: line * 80 + col,
  selectedChars: 0,
  selectedLines: 0,
  carets: 1,
});

describe("caret-driven status widgets", () => {
  it("re-render when the symbol at the caret changes, not on every caret move", () => {
    useProject.setState({
      project: {
        root: "/workspace",
        name: "Workspace",
        settings: { appearance: { navigationBar: "top" } },
        trusted: true,
        isGit: false,
        workspace: { version: 1, name: "Workspace", projects: ["/a", "/b"] },
      },
      settings: { appearance: { navigationBar: "top" } } as unknown as Settings,
    });
    useOutline.setState({ [PATH]: [item("Orders", 0, 40, [item("place", 2, 10), item("cancel", 12, 20)])] });
    act(() => useEditorStatus.setState({ status: caret(3, 4) }));
    let commits = 0;
    const count = () => void commits++;
    render(
      <>
        <Profiler id="breadcrumbs" onRender={count}>
          <Breadcrumbs />
        </Profiler>
        <Profiler id="code" onRender={count}>
          <CodeBreadcrumbs path={PATH} tabId="t1" position="bottom" />
        </Profiler>
        <Profiler id="navbar" onRender={count}>
          <NavBarPopup />
        </Profiler>
      </>,
    );
    expect(screen.getAllByText("place")).toHaveLength(2);
    commits = 0;

    // Typing inside `place`: line and column move, the chain does not.
    for (let col = 5; col < 25; col++) act(() => useEditorStatus.setState({ status: caret(4, col) }));
    expect(commits).toBe(0);

    // Into `cancel`: both breadcrumbs follow.
    act(() => useEditorStatus.setState({ status: caret(14, 0) }));
    expect(screen.getAllByText("cancel")).toHaveLength(2);
    expect(screen.queryByText("place")).toBeNull();
    expect(commits).toBeGreaterThan(0);
  });

  it("keeps an inactive split's symbol when the active tab shows the same document via a symlink", () => {
    const alias = "/link/Orders.ts";
    useProject.setState({ settings: { editor: { breadcrumbs: { show: true, placement: "bottom" } } } as never });
    useTabs.setState({ activePane: "right", panes: { right: { active: "right-tab" } } } as never);
    useDocMeta.setState({ [alias]: { doc: 1 } } as never);
    slots.set("left-tab", { caret: () => caret(3, 0) });
    useOutline.setState({ [alias]: [item("Orders", 0, 40, [item("place", 2, 10), item("cancel", 12, 20)])] });
    useEditorStatus.setState({ status: caret(14, 0) });
    try {
      render(<CodeBreadcrumbs path={alias} tabId="left-tab" position="bottom" />);
      expect(screen.getByRole("navigation", { name: "Code breadcrumbs" })).toHaveTextContent("place");
    } finally {
      slots.clear();
      act(() => {
        useTabs.setState({ panes: {}, activePane: "" });
        useDocMeta.setState({}, true);
      });
    }
  });

  it("renders the active editor's forced breadcrumb visibility", () => {
    useProject.setState({
      settings: {
        appearance: { navigationBar: "top" },
        editor: { breadcrumbs: { show: false, placement: "bottom", disabledLanguages: ["typescript"] } },
      } as never,
    });
    useOutline.setState({ [PATH]: [item("Orders", 0, 40, [item("place", 2, 10)])] });
    act(() => useEditorStatus.setState({ status: caret(3, 4) }));
    render(
      <>
        <CodeBreadcrumbs path={PATH} tabId="t1" position="bottom" />
        <CodeBreadcrumbs path={PATH} tabId="t2" position="bottom" />
      </>,
    );
    expect(screen.queryByRole("navigation", { name: "Code breadcrumbs" })).toBeNull();

    act(() => useBreadcrumbOverrides.setState({ t1: true }));
    expect(screen.getAllByRole("navigation", { name: "Code breadcrumbs" })).toHaveLength(1);
    expect(screen.getByRole("navigation", { name: "Code breadcrumbs" }).textContent).toContain("place");

    act(() => useBreadcrumbOverrides.setState({ t1: false }));
    expect(screen.queryByRole("navigation", { name: "Code breadcrumbs" })).toBeNull();
  });

  it("follows the caret into a Vue component's <script> declarations", () => {
    useOutline.setState({
      [PATH]: [item("template", 0, 4), { ...item("script", 5, 30), children: [item("size", 10, 20)] }],
    });
    act(() => useEditorStatus.setState({ status: caret(12, 2) }));
    render(<Breadcrumbs />);
    const crumbs = screen.getByRole("navigation", { name: "Breadcrumbs" }).textContent!;
    expect(crumbs).toContain("script");
    expect(crumbs).toContain("size");
  });

  it("keeps the code breadcrumbs strip mounted when the caret leaves a symbol or the outline temporarily empties", () => {
    useProject.setState({
      settings: { editor: { breadcrumbs: { show: true, placement: "bottom" } } } as never,
    });
    useOutline.setState({ [PATH]: [item("Orders", 2, 10)] });
    act(() => useEditorStatus.setState({ status: caret(5, 0) }));
    const view = render(<CodeBreadcrumbs path={PATH} tabId="t1" position="bottom" />);
    try {
      expect(screen.getByRole("navigation", { name: "Code breadcrumbs" })).toHaveTextContent("Orders");

      // Caret moves outside any symbol (e.g. blank lines at file bottom): strip stays mounted.
      act(() => useEditorStatus.setState({ status: caret(25, 0) }));
      expect(screen.getByRole("navigation", { name: "Code breadcrumbs" })).toHaveTextContent("");

      // Outline temporarily empties while editing a syntax error: strip still stays mounted.
      act(() => useOutline.setState({ [PATH]: [] }));
      expect(screen.getByRole("navigation", { name: "Code breadcrumbs" })).toHaveTextContent("");

      // Switching to a different file with no outline hides the strip.
      view.rerender(<CodeBreadcrumbs path="/p/notes.txt" tabId="t1" position="bottom" />);
      expect(screen.queryByRole("navigation", { name: "Code breadcrumbs" })).toBeNull();
    } finally {
      view.unmount();
    }
  });

  it("does not scan the outline for hidden breadcrumb strips and still updates visible ones", () => {
    useOutline.setState({ [PATH]: [item("Orders", 0, 40, [item("place", 2, 10), item("cancel", 12, 20)])] });
    useTabs.setState({ panes: {}, activePane: "" });
    act(() => useEditorStatus.setState({ status: caret(3, 4) }));
    const scans = vi.mocked(symbolChain);
    try {
      // The status-bar navigation bar is hidden while the bar sits on top, and the
      // bottom code breadcrumbs are hidden while the user placed breadcrumbs on top.
      useProject.setState({
        project: null,
        settings: {
          appearance: { navigationBar: "top" },
          editor: { breadcrumbs: { show: true, placement: "top", disabledLanguages: [] } },
        } as unknown as Settings,
      });
      const misplaced = render(
        <>
          <Breadcrumbs inStatusBar />
          <CodeBreadcrumbs path={PATH} tabId="t1" position="bottom" />
        </>,
      );
      expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();
      expect(screen.queryByRole("navigation", { name: "Code breadcrumbs" })).toBeNull();
      scans.mockClear();
      act(() => useEditorStatus.setState({ status: caret(14, 0) }));
      expect(scans).not.toHaveBeenCalled();
      misplaced.unmount();

      // Navigation bar hidden, code breadcrumbs switched off.
      useProject.setState({
        settings: {
          appearance: { navigationBar: "hidden" },
          editor: { breadcrumbs: { show: false, placement: "bottom", disabledLanguages: [] } },
        } as unknown as Settings,
      });
      const off = render(
        <>
          <Breadcrumbs />
          <CodeBreadcrumbs path={PATH} tabId="t1" position="bottom" />
        </>,
      );
      expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();
      expect(screen.queryByRole("navigation", { name: "Code breadcrumbs" })).toBeNull();
      scans.mockClear();
      act(() => useEditorStatus.setState({ status: caret(4, 4) }));
      expect(scans).not.toHaveBeenCalled();
      off.unmount();

      // Visible strips still scan the outline and follow the caret into the next symbol.
      useProject.setState({
        settings: {
          appearance: { navigationBar: "top" },
          editor: { breadcrumbs: { show: true, placement: "bottom", disabledLanguages: [] } },
        } as unknown as Settings,
      });
      act(() => useEditorStatus.setState({ status: caret(3, 4) }));
      const visible = render(
        <>
          <Breadcrumbs />
          <CodeBreadcrumbs path={PATH} tabId="t1" position="bottom" />
        </>,
      );
      expect(screen.getAllByText("place")).toHaveLength(2);
      scans.mockClear();
      act(() => useEditorStatus.setState({ status: caret(14, 0) }));
      expect(scans).toHaveBeenCalled();
      expect(screen.getAllByText("cancel")).toHaveLength(2);
      expect(screen.queryByText("place")).toBeNull();
      visible.unmount();
    } finally {
      useOutline.setState({}, true);
      useEditorStatus.setState({ status: null });
      useTabs.setState({ panes: {}, activePane: "" });
      useProject.setState({ project: null, settings: null });
    }
  });
});

it("shows the active editor's navigation path unless the Project view takes precedence", () => {
  const run = vi.fn();
  const input = { kind: "db-table", key: "db-table:pg:public.orders" };
  useTabs.setState({
    activePane: "p",
    panes: { p: { id: "p", active: "t", mru: ["t"], tabs: [{ id: "t", input, preview: false, pinned: false }] } },
  });
  useProject.setState({ settings: null });
  useEditorNavigation.setState({
    trail: { inputKey: input.key, segments: [{ label: "orders", icon: "db-table", run }] },
  });
  const view = render(<Breadcrumbs inStatusBar />);
  try {
    fireEvent.click(screen.getByRole("button", { name: "orders" }));
    expect(run).toHaveBeenCalledOnce();
    act(() => setProjectViewLead({ path: "/p/file.ts", dir: false }));
    expect(screen.queryByText("orders")).toBeNull();
    expect(screen.getByText("file.ts")).toBeVisible();
  } finally {
    view.unmount();
    clearProjectViewLead();
    useTabs.setState({ panes: {}, activePane: "" });
    useEditorNavigation.setState({ trail: null });
  }
});

it("shows the member and its directories in workspace breadcrumbs", async () => {
  // No `navigationBar` key: the status bar is the default placement.
  useProject.setState({
    project: {
      root: "/workspace",
      name: "Workspace",
      settings: {},
      trusted: true,
      isGit: false,
      workspace: { version: 1, name: "Workspace", projects: ["/a", "/b"] },
    },
    settings: {} as unknown as Settings,
  });
  useEditorStatus.setState({ status: { ...caret(0, 0), path: "/b/src/file.ts" } });
  const view = render(<Breadcrumbs inStatusBar />);
  expect(screen.getByRole("navigation", { name: "Breadcrumbs" }).textContent).toBe("bsrcfile.ts");
  view.unmount();
  useProject.setState({ project: null });
});

it("keeps the top bar on the project node when no editor is active", async () => {
  useProject.setState({
    project: {
      root: "/workspace",
      name: "Workspace",
      settings: { appearance: { navigationBar: "top" } },
      trusted: true,
      isGit: false,
      workspace: { version: 1, name: "Workspace", projects: ["/a", "/b"] },
    },
    settings: { appearance: { navigationBar: "top" } } as unknown as Settings,
  });
  // Switching tabs clears the active editor's status for a frame.
  useEditorStatus.setState({ status: null });
  const view = render(<Breadcrumbs className="nav" />);
  expect(screen.getByRole("navigation", { name: "Breadcrumbs" }).textContent).toBe("Workspace");
  view.unmount();
  // The footer instance stays empty: the status bar itself reserves the row.
  useProject.setState({ settings: {} as unknown as Settings });
  const footer = render(<Breadcrumbs inStatusBar />);
  expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();
  footer.unmount();
  useProject.setState({ project: null, settings: null });
});

it("shows the incoming tab's path while a tab switch is still loading", async () => {
  useProject.setState({
    project: {
      root: "/workspace",
      name: "Workspace",
      settings: { appearance: { navigationBar: "top" } },
      trusted: true,
      isGit: false,
      workspace: { version: 1, name: "Workspace", projects: ["/a", "/b"] },
    },
    settings: { appearance: { navigationBar: "top" } } as unknown as Settings,
  });
  // The tab is active, but its editor slot has not reported a status yet.
  useEditorStatus.setState({ status: { ...caret(0, 0), path: "/a/old.ts" } });
  useTabs.setState({
    activePane: "p1",
    panes: {
      p1: {
        id: "p1",
        tabs: [
          {
            id: "t1",
            input: { kind: "file", key: "file:/b/src/file.ts", path: "/b/src/file.ts" },
            preview: false,
            pinned: false,
          },
        ],
        active: "t1",
        mru: ["t1"],
      },
    },
  });
  const view = render(<Breadcrumbs className="nav" />);
  expect(screen.getByRole("navigation", { name: "Breadcrumbs" }).textContent).toBe("bsrcfile.ts");
  const buttons = screen.getByRole("navigation", { name: "Breadcrumbs" }).querySelectorAll("button");
  buttons[0]!.focus();
  fireEvent.keyDown(buttons[0]!, { key: "ArrowRight" });
  expect(document.activeElement).toBe(buttons[1]);
  fireEvent.keyDown(buttons[1]!, { key: "End" });
  expect(document.activeElement).toBe(buttons[2]);
  view.unmount();
  useTabs.setState({ panes: {}, activePane: "" });
  useProject.setState({ project: null, settings: null });
});

it.each([
  ["pluginEditor", "paper.pdf"],
  ["notebook", "analysis.ipynb"],
  ["file-loading", "readme.md"],
])("shows clickable file breadcrumbs for a %s tab without text editor status", async (kind, file) => {
  const path = `/p/docs/${file}`;
  useProject.setState({
    project: { root: "/p", name: "project", settings: {}, trusted: true, isGit: false },
    settings: {} as Settings,
  });
  useEditorStatus.setState({ status: null });
  useTabs.setState({
    activePane: "p1",
    panes: {
      p1: {
        id: "p1",
        tabs: [{ id: "t1", input: { kind, key: `${kind}:${path}`, path }, preview: false, pinned: false }],
        active: "t1",
        mru: ["t1"],
      },
    },
  });
  try {
    render(<Breadcrumbs inStatusBar />);
    const bar = screen.getByRole("navigation", { name: "Breadcrumbs" });
    const buttons = [...bar.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual(["project", "docs", file]);
    expect(buttons.map((button) => button.getAttribute("aria-haspopup"))).toEqual(["listbox", "listbox", "listbox"]);
    fireEvent.click(buttons[1]!);
    expect(await screen.findByRole("listbox", { name: "docs" })).toBeInTheDocument();
  } finally {
    useTabs.setState({ panes: {}, activePane: "" });
    useProject.setState({ project: null, settings: null });
  }
});

it("follows the project view's folder until the editor takes over", async () => {
  useProject.setState({
    project: {
      root: "/workspace",
      name: "Workspace",
      settings: { appearance: { navigationBar: "top" } },
      trusted: true,
      isGit: false,
      workspace: { version: 1, name: "Workspace", projects: ["/a", "/b"] },
    },
    settings: { appearance: { navigationBar: "top" } } as unknown as Settings,
  });
  useEditorStatus.setState({ status: { ...caret(0, 0), path: "/b/src/file.ts" } });
  // The Project view holds the context: the bar shows its folder, not the editor's file.
  setProjectViewLead({ path: "/b/src/lib", dir: true });
  const view = render(<Breadcrumbs className="nav" />);
  expect(screen.getByRole("navigation", { name: "Breadcrumbs" }).textContent).toBe("bsrclib");
  act(() => setProjectViewLead({ path: "/external/lib", dir: true }));
  expect(screen.getByRole("navigation", { name: "Breadcrumbs" }).textContent).toBe("lib");
  view.unmount();
  // Focusing the editor or switching tabs hands the context back.
  clearProjectViewLead();
  const back = render(<Breadcrumbs className="nav" />);
  expect(screen.getByRole("navigation", { name: "Breadcrumbs" }).textContent).toBe("bsrcfile.ts");
  back.unmount();
  useProject.setState({ project: null, settings: null });
});

it("opens the hidden navigation bar on the project when no editor is active", () => {
  useEditorStatus.setState({ status: null });
  clearProjectViewLead();
  useProject.setState({
    project: { root: "/p", name: "Project", settings: {}, trusted: true, isGit: false, workspace: null },
    settings: { appearance: { navigationBar: "hidden" } } as unknown as Settings,
  });
  openNavBarPopup();
  const view = render(<NavBarPopup />);
  expect(screen.getByRole("toolbar", { name: "Navigation bar" }).textContent).toBe("Project");
  expect(screen.getByRole("button", { name: "Project" }).getAttribute("aria-current")).toBe("location");
  view.unmount();
  useNavBarPopup.setState({ open: false });
  useProject.setState({ project: null, settings: null });
});

it("shows the project › dirs › file path above the editor", async () => {
  useProject.setState({
    project: {
      root: "/workspace",
      name: "Workspace",
      settings: { appearance: { navigationBar: "top" } },
      trusted: true,
      isGit: false,
      workspace: { version: 1, name: "Workspace", projects: ["/a", "/b"] },
    },
    settings: { appearance: { navigationBar: "top" } } as unknown as Settings,
  });
  useEditorStatus.setState({ status: { ...caret(0, 0), path: "/b/src/file.ts" } });
  const view = render(<Breadcrumbs className="nav" />);
  const bar = screen.getByRole("navigation", { name: "Breadcrumbs" });
  expect(bar.textContent).toBe("bsrcfile.ts");
  expect(bar.className).toBe("nav");
  view.unmount();
  // View › Appearance › Navigation Bar hides it.
  useProject.setState({
    settings: { appearance: { navigationBar: "hidden" } } as unknown as Settings,
  });
  const hidden = render(<Breadcrumbs className="nav" />);
  expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();
  hidden.unmount();
  useProject.setState({ project: null, settings: null });
});

it("shows only the name of a new-file buffer", () => {
  useProject.setState({
    project: { root: "/workspace", name: "Workspace", settings: {}, trusted: true, isGit: false },
    settings: { appearance: { navigationBar: "top" } } as unknown as Settings,
  });
  useEditorStatus.setState({ status: { ...caret(0, 0), path: "untitled:Untitled-1" } });
  const view = render(<Breadcrumbs className="nav" />);
  expect(screen.getByRole("navigation", { name: "Breadcrumbs" }).textContent).toBe("Untitled-1");
  view.unmount();
});

it("shows the revision and the file's folders for a file at a Git revision", () => {
  useProject.setState({
    project: { root: "/repo", name: "repo", settings: {}, trusted: true, isGit: true },
    settings: { appearance: { navigationBar: "top" } } as unknown as Settings,
  });
  const target = JSON.stringify({
    repo: "/repo",
    revision: "617f744a0123456789abcdef0123456789abcdef",
    path: "web/src/app.ts",
  });
  const hex = Array.from(new TextEncoder().encode(target), (b) => b.toString(16).padStart(2, "0")).join("");
  useEditorStatus.setState({ status: { ...caret(0, 0), path: `git-revision:${hex}/app.ts` } });
  const view = render(<Breadcrumbs className="nav" />);
  const crumbs = screen.getByRole("navigation", { name: "Breadcrumbs" });
  expect(crumbs.textContent).toBe("617f744awebsrcapp.ts");
  view.unmount();
  useProject.setState({ project: null, settings: null });
});

it("shows the file's code element icon once its JVM presentation resolves", async () => {
  useProject.setState({
    project: { root: "/p", name: "app", settings: {}, trusted: true, isGit: false },
    settings: { appearance: { navigationBar: "top" } } as unknown as Settings,
  });
  useEditorStatus.setState({ status: { ...caret(0, 0), path: "/p/Orders.java" } });
  const view = render(<Breadcrumbs className="nav" />);
  const bar = screen.getByRole("navigation", { name: "Breadcrumbs" });
  const fileCrumb = () => [...bar.querySelectorAll("button")].at(-1);
  // Before the presentation arrives: the plain Java file icon.
  expect(fileCrumb()?.getAttribute("data-crumb-icon")).toBe("file-java");
  await act(async () => {
    KINDS["/p/Orders.java"] = { kind: "class" };
    useOutline.setState({ ["/p/Orders.java"]: [] });
  });
  expect(fileCrumb()?.getAttribute("data-crumb-icon")).toBe("class");
  view.unmount();
  delete KINDS["/p/Orders.java"];
  useProject.setState({ project: null, settings: null });
});

it("shows every folder of a deep path, also when names repeat", () => {
  useProject.setState({
    project: { root: "/p", name: "app", settings: {}, trusted: true, isGit: false },
    settings: { appearance: { navigationBar: "top" } } as unknown as Settings,
  });
  useEditorStatus.setState({ status: { ...caret(0, 0), path: "/p/src/main/java/com/example/main/Rule.java" } });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const view = render(<Breadcrumbs className="nav" />);
  expect(screen.getByRole("navigation", { name: "Breadcrumbs" }).textContent).toBe(
    "appsrcmainjavacomexamplemainRule.java",
  );
  expect(error).not.toHaveBeenCalled();
  error.mockRestore();
  view.unmount();
  useProject.setState({ project: null, settings: null });
});

describe("code breadcrumb symbol chooser", () => {
  beforeEach(() => {
    openFile.mockClear();
    useProject.setState({
      settings: {
        editor: { breadcrumbs: { show: true, placement: "bottom", disabledLanguages: [] } },
      } as unknown as Settings,
    });
    useEditorStatus.setState({ status: caret(3, 4) });
  });

  it("navigates to the crumb's symbol on plain click, as the IDE does", async () => {
    // Orders class with place/cancel methods; caret sits inside `place`.
    useOutline.setState({ [PATH]: [item("Orders", 0, 40, [item("place", 2, 10), item("cancel", 12, 20)])] });
    const view = render(<CodeBreadcrumbs path={PATH} tabId="t1" position="bottom" />);
    const crumbs = screen.getAllByRole("button");
    // The last crumb is the innermost symbol (place).
    const place = crumbs[crumbs.length - 1]!;
    expect(place.getAttribute("aria-haspopup")).toBeNull();
    fireEvent.click(place);
    await waitFor(() => expect(openFile).toHaveBeenCalledWith(PATH, { selection: { line: 2, col: 0 } }));
    // No chooser opened with the click: that belongs to the context menu / Alt+Down.
    expect(screen.queryByRole("listbox")).toBeNull();
    view.unmount();
  });

  it("opens the sibling chooser and breadcrumb placement from the crumb's context menu", async () => {
    useOutline.setState({ [PATH]: [item("Orders", 0, 40, [item("place", 2, 10), item("cancel", 12, 20)])] });
    const view = render(<CodeBreadcrumbs path={PATH} tabId="t1" position="bottom" />);
    const crumbs = screen.getAllByRole("button");
    fireEvent.contextMenu(crumbs[crumbs.length - 1]!);
    const items = useContextMenuStore.getState().menu?.items ?? [];
    const menuItem = items.find((i) => "label" in i && i.label === "Choose Symbol…") as
      | { run?: () => void }
      | undefined;
    const breadcrumbs = items.find((i) => "label" in i && i.label === "Breadcrumbs") as
      | { submenu?: { label?: string; checked?: boolean }[] }
      | undefined;
    expect(breadcrumbs?.submenu?.map((i) => i.label)).toEqual(["Top", "Bottom", "Don't Show"]);
    expect(breadcrumbs?.submenu?.[1]?.checked).toBe(true);
    expect(menuItem?.run).toBeTruthy();
    act(() => menuItem!.run!());
    const list = await screen.findByRole("listbox", { name: "Orders" });
    expect(list.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
    // Selecting a sibling navigates.
    fireEvent.click(screen.getByRole("option", { name: "cancel" }));
    await waitFor(() =>
      expect(openFile).toHaveBeenCalledWith(PATH, {
        selection: { line: 12, col: 0 },
        focus: true,
      }),
    );
    view.unmount();
  });

  it("opens breadcrumb placement from the empty bar and saves Top / Bottom / Don't Show", async () => {
    useOutline.setState({ [PATH]: [item("Orders", 0, 40, [item("place", 2, 10)])] });
    useBreadcrumbOverrides.setState({ t1: true });
    const view = render(<CodeBreadcrumbs path={PATH} tabId="t1" position="bottom" />);
    fireEvent.contextMenu(screen.getByRole("navigation", { name: "Code breadcrumbs" }));
    const items = useContextMenuStore.getState().menu?.items ?? [];
    const breadcrumbs = items.find((i) => "label" in i && i.label === "Breadcrumbs") as
      | { submenu?: { label?: string; run?: () => void }[] }
      | undefined;
    expect(breadcrumbs?.submenu?.map((i) => i.label)).toEqual(["Top", "Bottom", "Don't Show"]);
    ipc.settingsSet.mockClear();
    act(() => breadcrumbs!.submenu!.find((i) => i.label === "Top")!.run!());
    await waitFor(() =>
      expect(ipc.settingsSet).toHaveBeenNthCalledWith(1, "global", "editor.breadcrumbs.placement", '"top"'),
    );
    expect(ipc.settingsSet).not.toHaveBeenCalledWith("global", "editor.breadcrumbs.show", "true");
    expect(useBreadcrumbOverrides.getState().t1).toBeUndefined();
    view.unmount();

    useProject.setState({
      settings: { editor: { breadcrumbs: { show: false, placement: "bottom", disabledLanguages: [] } } } as never,
    });
    useBreadcrumbOverrides.setState({ t1: true });
    ipc.settingsSet.mockClear();
    const hidden = render(<CodeBreadcrumbs path={PATH} tabId="t1" position="bottom" />);
    fireEvent.contextMenu(screen.getByRole("navigation", { name: "Code breadcrumbs" }));
    const bottomBreadcrumbs = useContextMenuStore
      .getState()
      .menu?.items.find((i) => "label" in i && i.label === "Breadcrumbs") as
      | { submenu?: { label?: string; run?: () => void }[] }
      | undefined;
    const bottom = bottomBreadcrumbs?.submenu?.find((i) => i.label === "Bottom");
    expect(bottom?.run).toBeTruthy();
    act(() => bottom!.run!());
    await waitFor(() =>
      expect(ipc.settingsSet).toHaveBeenNthCalledWith(2, "global", "editor.breadcrumbs.show", "true"),
    );
    expect(ipc.settingsSet).toHaveBeenNthCalledWith(1, "global", "editor.breadcrumbs.placement", '"bottom"');
    hidden.unmount();

    useProject.setState({
      settings: { editor: { breadcrumbs: { show: true, placement: "bottom", disabledLanguages: [] } } } as never,
    });
    useBreadcrumbOverrides.setState({ t1: true });
    ipc.settingsSet.mockClear();
    const off = render(<CodeBreadcrumbs path={PATH} tabId="t1" position="bottom" />);
    fireEvent.contextMenu(screen.getByRole("navigation", { name: "Code breadcrumbs" }));
    const hideBreadcrumbs = useContextMenuStore
      .getState()
      .menu?.items.find((i) => "label" in i && i.label === "Breadcrumbs") as
      | { submenu?: { label?: string; run?: () => void }[] }
      | undefined;
    const hide = hideBreadcrumbs?.submenu?.find((i) => i.label === "Don't Show");
    expect(hide?.run).toBeTruthy();
    act(() => hide!.run!());
    await waitFor(() => expect(ipc.settingsSet).toHaveBeenCalledWith("global", "editor.breadcrumbs.show", "false"));
    off.unmount();
  });

  it("opens the sibling chooser with Alt+Down while the strip has focus", async () => {
    useOutline.setState({ [PATH]: [item("Orders", 0, 40, [item("place", 2, 10), item("cancel", 12, 20)])] });
    const view = render(<CodeBreadcrumbs path={PATH} tabId="t1" position="bottom" />);
    const crumbs = screen.getAllByRole("button");
    const place = crumbs[crumbs.length - 1]!;
    place.focus();
    fireEvent.keyDown(place, { key: "ArrowDown", altKey: true });
    await screen.findByRole("listbox", { name: "Orders" });
    fireEvent.click(screen.getByRole("option", { name: "cancel" }));
    await waitFor(() =>
      expect(openFile).toHaveBeenCalledWith(PATH, {
        selection: { line: 12, col: 0 },
        focus: true,
      }),
    );
    view.unmount();
  });

  it("hides the bar when there is no outline chain", () => {
    useOutline.setState({ [PATH]: [] });
    const view = render(<CodeBreadcrumbs path={PATH} tabId="t1" position="bottom" />);
    expect(screen.queryByRole("navigation", { name: "Code breadcrumbs" })).toBeNull();
    view.unmount();
  });
});

describe("CaretStatus", () => {
  afterEach(() => {
    useEditorStatus.setState({ status: null });
  });

  it("updates the caret text without re-rendering on caret moves", () => {
    useEditorStatus.setState({ status: caret(1, 2) });
    const commits = vi.fn();
    render(
      <Profiler id="caret" onRender={commits}>
        <CaretStatus />
      </Profiler>,
    );
    const button = screen.getByRole("button", { name: "2:3" });
    const initialCommits = commits.mock.calls.length;

    act(() => useEditorStatus.setState({ status: caret(4, 7) }));
    expect(screen.getByRole("button", { name: "5:8" })).toBe(button);
    expect(commits.mock.calls.length).toBe(initialCommits);

    act(() => useEditorStatus.setState({ status: { ...caret(4, 7), selectedChars: 5, selectedLines: 2, carets: 1 } }));
    expect(button.textContent).toBe("5:8 (5 chars, 2 line breaks)");
    expect(commits.mock.calls.length).toBe(initialCommits);

    act(() => useEditorStatus.setState({ status: { ...caret(0, 0), carets: 2 } }));
    expect(button.textContent).toBe("2 carets");

    act(() => useEditorStatus.setState({ status: null }));
    expect(screen.queryByRole("button", { name: /carets|:/ })).toBeNull();
  });
});

it.each([
  ["/repo/core-1.jar", "/repo/core-1-sources.jar", "org/demo/Core.java", "core-1.jar"],
  ["/jdk/lib/modules", "/jdk/lib/src.zip", "java.base/java/util/Core.java", "java.base"],
])("prefixes library breadcrumbs for %s", async (binaryArchive, archive, entry, label) => {
  const { useLibrarySourceOrigins, resetLibrarySourceOrigins } = await import("@/platform/libraryOrigin");
  const path = `/cache/java-analyzer/sources/src/1234567890abcdef/${entry}`;
  const previous = useEditorStatus.getState().status;
  useEditorStatus.setState({ status: { ...caret(0, 0), path } });
  useLibrarySourceOrigins.setState({ byPath: { [path]: { archive, entry, binaryArchive, decompiled: false } } });
  const view = render(<Breadcrumbs inStatusBar />);
  try {
    expect(screen.getAllByRole("button")[0]).toHaveTextContent(label);
    expect(screen.getByText("Core.java")).toBeVisible();
  } finally {
    view.unmount();
    resetLibrarySourceOrigins();
    useEditorStatus.setState({ status: previous });
  }
});
