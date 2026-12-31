import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { useLspPopup } from "@/editor/lsp/popupStore";
import { executeAction, getAction, registerActions } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import type { RemoteSession } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { useRemote } from "@/platform/remote";
import { resolveMenuItems, useContextMenuStore, type MenuItem } from "@/ui";
import {
  clearProjectViewLead,
  provideEditorService,
  provideNotificationService,
  registerMenuGroup,
  registerProjectViewRoot,
  setProjectViewLead,
  useProjectViewLead,
  type EditorService,
} from "@/workbench/contributions";
import { registerProjectActions, selectInTargets } from "./actions";
import { revealLabel } from "./contextMenu";
import { MEMBER_PREFIX } from "./model";
import { leadSelection, setSelection, useProjectTree } from "./store";

vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

const labels = (items: MenuItem[]) => resolveMenuItems(items).map((r) => (r.kind === "separator" ? "-" : r.label));
const SSH: RemoteSession = {
  target: { kind: "ssh", config: "box" },
  root: "/p",
  host: "box",
  os: "linux",
  commands: [],
};

const entry = (path: string, kind: "dir" | "file") => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  path,
  kind,
  size: 0,
  mtimeMs: 0,
  hidden: false,
  ignored: false,
  excluded: false,
});

const disposers: Array<() => void> = [];
afterEach(() => {
  disposers.splice(0).forEach((d) => d());
  useContextMenuStore.setState({ menu: null });
  useRemote.setState({ session: null });
  clearProjectViewLead();
  setContext("projectViewFocus", false);
  setContext("editorFocus", false);
  setContext("toolWindowFocus", false);
  setContext("activeToolWindow", undefined);
  vi.mocked(revealItemInDir).mockClear();
});

describe("Reveal in Finder from a remote window", () => {
  it("warns instead of asking this desktop's file manager for the server's path", async () => {
    const notify = vi.fn();
    provideNotificationService({ notify });
    disposers.push(registerProjectActions(), () => setContext("projectOpen", false));
    setContext("projectOpen", true);
    useRemote.setState({ session: SSH });
    await executeAction("project.revealInFinder", "/p/src/a.ts");
    expect(revealItemInDir).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ level: "warning" }));

    notify.mockClear();
    useLspPopup.setState({ popup: null });
    await executeAction("navigate.showFilePath", "/p/src/a.ts");
    expect(useLspPopup.getState().popup).toBeNull();
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ level: "warning" }));

    useRemote.setState({ session: null });
    await executeAction("project.revealInFinder", "/p/src/a.ts");
    expect(revealItemInDir).toHaveBeenCalledExactlyOnceWith("/p/src/a.ts");
  });
});

describe("Reveal in Finder for external libraries", () => {
  beforeEach(() => {
    disposers.push(registerProjectActions(), () => setContext("projectOpen", false));
    setContext("projectOpen", true);
  });

  it("reveals the archive itself for a library class", async () => {
    await executeAction("project.revealInFinder", "/m2/lib.jar!/p/C.class");
    expect(revealItemInDir).toHaveBeenCalledExactlyOnceWith("/m2/lib.jar");
  });

  it("splits a mixed selection into real paths and archive containers", async () => {
    await executeAction("project.revealInFinder", [
      "/p/src/Main.java",
      "/m2/lib.jar!/p/A.class",
      "/m2/lib.jar!/p/B.class",
      "/other/tools.jar!/q/T.class",
    ]);
    expect(revealItemInDir).toHaveBeenCalledTimes(2);
    expect(revealItemInDir).toHaveBeenNthCalledWith(1, "/p/src/Main.java");
    expect(revealItemInDir).toHaveBeenNthCalledWith(2, ["/m2/lib.jar", "/other/tools.jar"]);
  });
});

describe("Open in Terminal", () => {
  it("opens the edited file's folder unless the Project view has focus", async () => {
    const opened: unknown[] = [];
    disposers.push(
      registerProjectActions(),
      registerActions([{ id: "terminal.openAt", title: "Open Terminal At", run: ({ arg }) => void opened.push(arg) }]),
      () => setContext("projectOpen", false),
      () => setContext("projectViewFocus", false),
    );
    setContext("projectOpen", true);
    provideEditorService({ activePath: () => "/p/src/a.ts" } as unknown as EditorService);
    await executeAction("project.openInTerminal");
    expect(opened).toEqual(["/p/src"]);
    await executeAction("project.openInTerminal", "/p/docs/readme.md");
    expect(opened.at(-1)).toBe("/p/docs");
  });
});

describe("Select In (⌥F1)", () => {
  it.each([
    ["macos", "Finder", "Reveal in Finder"],
    ["windows", "Explorer", "Show in Explorer"],
    ["linux", "Files", "Show in Files"],
  ])("uses the platform store for %s menus and action titles", (os, name, title) => {
    const previous = usePlatform.getState().os;
    try {
      usePlatform.setState({ os });
      disposers.push(registerProjectActions());
      expect(revealLabel()).toBe(name);
      expect(labels(selectInTargets("/p/a.ts"))).toContain(name);
      expect(getAction("project.revealInFinder")?.title).toBe(title);
    } finally {
      usePlatform.setState({ os: previous });
    }
  });

  it("retranslates the file manager action after registering in Chinese", async () => {
    const previous = usePlatform.getState().os;
    try {
      usePlatform.setState({ os: "windows" });
      await setLocale("zh");
      disposers.push(registerProjectActions());
      expect(getAction("project.revealInFinder")?.title).toBe("在资源管理器中显示");
      await setLocale("en");
      expect(getAction("project.revealInFinder")?.title).toBe("Show in Explorer");
    } finally {
      usePlatform.setState({ os: previous });
      _resetI18nForTests();
    }
  });

  it("lists the project view, contributed targets, Finder and the terminal", () => {
    disposers.push(
      registerMenuGroup({
        id: "test.selectIn",
        menus: ["selectIn"],
        items: () => [{ label: "Structure", run: () => {} }],
      }),
      registerActions([{ id: "terminal.openAt", title: "Open Terminal At", run: () => {} }]),
    );
    expect(labels(selectInTargets("/p/src/a.ts"))).toEqual([
      "Select In",
      "Project View",
      "Structure",
      "-",
      revealLabel(),
      "Terminal",
    ]);
  });

  it("keeps the file manager and associated app text-only in Select In and shared Open In actions", () => {
    disposers.push(registerProjectActions());
    const finder = resolveMenuItems(selectInTargets("/p/a.ts")).find((item) => item.label === revealLabel());
    expect(finder!.icon).toBeUndefined();
    expect(getAction("project.revealInFinder")!.icon).toBeUndefined();
    expect(getAction("project.openWithAssociatedApp")!.icon).toBeUndefined();
    expect(getAction("project.openInTerminal")!.icon).toBe("terminal");
  });

  it("leaves out the OS file manager in an SSH window", () => {
    useRemote.setState({ session: SSH });
    expect(labels(selectInTargets("/p/src/a.ts"))).not.toContain(revealLabel());
  });

  it("without a path shows the chooser for the active file; with one selects it in the project view", async () => {
    disposers.push(registerProjectActions(), () => setContext("projectOpen", false));
    setContext("projectOpen", true);
    provideEditorService({ activePath: () => "/p/src/a.ts" } as unknown as EditorService);
    expect(getAction("navigate.selectInProjectView")?.title).toBe("Select in Project View");
    await executeAction("navigate.selectIn");
    expect(useContextMenuStore.getState().menu?.items[1]).toMatchObject({ label: "Project View" });
    // IDEA numbers the Select In rows so a digit picks the target.
    expect(useContextMenuStore.getState().menu?.numbers).toBe(true);
    useContextMenuStore.setState({ menu: null });
    await executeAction("navigate.selectIn", { path: "/p/src/a.ts" });
    expect(useContextMenuStore.getState().menu).toBeNull();
  });

  it("Select In offers the active tab's own spelling of its file's path (a symlink)", async () => {
    const paths: string[][] = [];
    disposers.push(
      registerProjectActions(),
      () => setContext("projectOpen", false),
      registerMenuGroup({
        id: "test.selectIn",
        menus: ["selectIn"],
        items: (_menu, ctx) => {
          paths.push([...(ctx.paths ?? [])]);
          return [];
        },
      }),
      registerActions([{ id: "navigate.navigationBar", title: "Navigation Bar", run: () => {} }]),
    );
    setContext("projectOpen", true);
    provideEditorService({
      activePath: () => "/p/lib/a.ts",
      activeInput: () => ({ path: "/p/app/a.ts" }),
    } as unknown as EditorService);
    await executeAction("navigate.selectIn");
    expect(paths.at(-1)).toEqual(["/p/app/a.ts"]);
    expect(labels(useContextMenuStore.getState().menu!.items)).toContain("Navigation Bar");
  });

  it("Select Opened File is a Project View action of its own, as in IDEA's keymap", async () => {
    const { IDEA_ACTIONS } = await import("@/platform/ideaActions");
    disposers.push(registerProjectActions(), () => setContext("projectOpen", false));
    setContext("projectOpen", true);
    expect(getAction("project.selectOpenedFile")).toMatchObject({
      title: "Select Opened File",
      category: "Project View",
    });
    expect(IDEA_ACTIONS.SelectOpenedFileInProjectView).toBe("project.selectOpenedFile");
    expect(IDEA_ACTIONS.SelectInProjectView).toBe("navigate.selectInProjectView");
  });

  it("expands an in-project folder when expand is true and reveals out-of-project folders in the file manager", async () => {
    const { useProjectTree } = await import("./store");
    const prev = useProjectTree.getState();
    disposers.push(
      registerProjectActions(),
      () => setContext("projectOpen", false),
      () => useProjectTree.setState(prev),
    );
    setContext("projectOpen", true);
    useProjectTree.setState({ root: "/p", expanded: new Set(["/p"]) });

    await executeAction("navigate.selectIn", { path: "/p/src/features", expand: true, revealOutside: true });
    expect(useProjectTree.getState().expanded.has("/p/src")).toBe(true);
    expect(useProjectTree.getState().expanded.has("/p/src/features")).toBe(true);
    expect(useProjectTree.getState().revealRequest).toMatchObject({ path: "/p/src/features", focus: true });
    expect(revealItemInDir).not.toHaveBeenCalled();

    await executeAction("navigate.selectIn", { path: "/tmp/outside-dir", expand: true, revealOutside: true });
    expect(revealItemInDir).toHaveBeenCalledExactlyOnceWith("/tmp/outside-dir");
  });

  it("targets the selected Project view directory (and opens Terminal in it) instead of the open editor file", async () => {
    const prev = useProjectTree.getState();
    const terminalOpened: unknown[] = [];
    const listings = new Map([
      ["/p", [entry("/p/build", "dir"), entry("/p/src", "dir"), entry("/p/README.md", "file")]],
      ["/p/src", [entry("/p/src/a.ts", "file")]],
    ]);
    disposers.push(
      registerProjectActions(),
      registerActions([
        { id: "terminal.openAt", title: "Open Terminal At", run: ({ arg }) => void terminalOpened.push(arg) },
        { id: "navigate.navigationBar", title: "Navigation Bar", run: () => {} },
      ]),
      () => setContext("projectOpen", false),
      () => useProjectTree.setState(prev),
    );
    setContext("projectOpen", true);
    provideEditorService({ activePath: () => "/p/src/a.ts" } as unknown as EditorService);
    useProjectTree.setState({ root: "/p", listings, expanded: new Set(["/p"]) });

    // Unexpanded directory `/p/build` selected while Project view has focus.
    setSelection(new Set(["/p/build"]), "/p/build");
    setProjectViewLead({ path: "/p/build", dir: true });
    setContext("projectViewFocus", true);
    await executeAction("navigate.selectIn");

    const items = resolveMenuItems(useContextMenuStore.getState().menu!.items);
    expect(items.map((i) => i.label)).toContain("Navigation Bar");
    items.find((i) => i.label === revealLabel())!.run!();
    await vi.waitFor(() => expect(revealItemInDir).toHaveBeenCalledExactlyOnceWith("/p/build"));
    items.find((i) => i.label === "Terminal")!.run!();
    expect(terminalOpened).toEqual(["/p/build"]);

    // Clicking a different file in Project view targets that file and opens Terminal in its parent folder.
    vi.mocked(revealItemInDir).mockClear();
    terminalOpened.length = 0;
    useContextMenuStore.setState({ menu: null });
    setSelection(new Set(["/p/README.md"]), "/p/README.md");
    setProjectViewLead({ path: "/p/README.md", dir: false });
    await executeAction("navigate.selectIn");
    const fileItems = resolveMenuItems(useContextMenuStore.getState().menu!.items);
    fileItems.find((i) => i.label === revealLabel())!.run!();
    await vi.waitFor(() => expect(revealItemInDir).toHaveBeenCalledExactlyOnceWith("/p/README.md"));
    fileItems.find((i) => i.label === "Terminal")!.run!();
    expect(terminalOpened).toEqual(["/p"]);

    // Menu-bar invocation (tree blurred, editor unfocused) still honors projectViewContextLead.
    vi.mocked(revealItemInDir).mockClear();
    terminalOpened.length = 0;
    useContextMenuStore.setState({ menu: null });
    setSelection(new Set(["/p/build"]), "/p/build");
    setProjectViewLead({ path: "/p/build", dir: true });
    setContext("projectViewFocus", false);
    setContext("editorFocus", false);
    await executeAction("navigate.selectIn");
    const menuBarItems = resolveMenuItems(useContextMenuStore.getState().menu!.items);
    menuBarItems.find((i) => i.label === revealLabel())!.run!();
    await vi.waitFor(() => expect(revealItemInDir).toHaveBeenCalledExactlyOnceWith("/p/build"));
    menuBarItems.find((i) => i.label === "Terminal")!.run!();
    expect(terminalOpened).toEqual(["/p/build"]);

    // Focusing back in the editor hands Select In back to the active editor file.
    vi.mocked(revealItemInDir).mockClear();
    terminalOpened.length = 0;
    useContextMenuStore.setState({ menu: null });
    setContext("editorFocus", true);
    await executeAction("navigate.selectIn");
    const editorItems = resolveMenuItems(useContextMenuStore.getState().menu!.items);
    editorItems.find((i) => i.label === revealLabel())!.run!();
    await vi.waitFor(() => expect(revealItemInDir).toHaveBeenCalledExactlyOnceWith("/p/src/a.ts"));
    editorItems.find((i) => i.label === "Terminal")!.run!();
    expect(terminalOpened).toEqual(["/p/src"]);

    // `project.openInTerminal` with an unexpanded directory path also opens that directory directly.
    terminalOpened.length = 0;
    await executeAction("project.openInTerminal", "/p/build");
    expect(terminalOpened).toEqual(["/p/build"]);
  });

  it("targets the clicked segment of a compacted folder chain and skips bare group nodes", async () => {
    const prev = useProjectTree.getState();
    const terminalOpened: unknown[] = [];
    const listings = new Map([
      ["/p", [entry("/p/com", "dir")]],
      ["/p/com", [entry("/p/com/acme", "dir")]],
      ["/p/com/acme", [entry("/p/com/acme/orders", "dir")]],
    ]);
    disposers.push(
      registerProjectActions(),
      registerActions([
        { id: "terminal.openAt", title: "Open Terminal At", run: ({ arg }) => void terminalOpened.push(arg) },
      ]),
      () => setContext("projectOpen", false),
      () => useProjectTree.setState(prev),
    );
    setContext("projectOpen", true);
    provideEditorService({ activePath: () => "/p/other.ts" } as unknown as EditorService);
    useProjectTree.setState({ root: "/p", listings, expanded: new Set(["/p"]) });

    // Middle segment `/p/com/acme` inside compacted `com/acme/orders`.
    setSelection(new Set(["/p/com"]), "/p/com", "/p/com/acme");
    setContext("projectViewFocus", true);
    await executeAction("navigate.selectIn");
    const items = resolveMenuItems(useContextMenuStore.getState().menu!.items);
    items.find((i) => i.label === revealLabel())!.run!();
    await vi.waitFor(() => expect(revealItemInDir).toHaveBeenCalledExactlyOnceWith("/p/com/acme"));
    items.find((i) => i.label === "Terminal")!.run!();
    expect(terminalOpened).toEqual(["/p/com/acme"]);

    // Selecting a bare group node (no filesystem path) while Project view has focus does not fall back to an unrelated editor file.
    useContextMenuStore.setState({ menu: null });
    disposers.push(
      registerProjectViewRoot({ id: "ext-libs", label: "External Libraries", icon: "library", children: [] }),
    );
    useProjectTree.setState({ listings: new Map(listings) });
    setSelection(new Set(["\u0000group:ext-libs"]), "\u0000group:ext-libs");
    setContext("projectViewFocus", true);
    await executeAction("navigate.selectIn");
    expect(useContextMenuStore.getState().menu).toBeNull();
  });

  it("ignores stale Project view lead when another tool window has focus and respects deselected leads", async () => {
    const prev = useProjectTree.getState();
    const listings = new Map([
      ["/p", [entry("/p/build", "dir"), entry("/p/src", "dir")]],
      ["/p/src", [entry("/p/src/a.ts", "file")]],
    ]);
    disposers.push(
      registerProjectActions(),
      () => setContext("projectOpen", false),
      () => useProjectTree.setState(prev),
    );
    setContext("projectOpen", true);
    provideEditorService({ activePath: () => "/p/src/a.ts" } as unknown as EditorService);
    useProjectTree.setState({ root: "/p", listings, expanded: new Set(["/p"]) });

    // Stale lead from an earlier Project view click must not hijack Alt+F1 when Terminal is focused.
    setSelection(new Set(["/p/build"]), "/p/build");
    setProjectViewLead({ path: "/p/build", dir: true });
    setContext("projectViewFocus", false);
    setContext("editorFocus", false);
    setContext("toolWindowFocus", true);
    setContext("activeToolWindow", "terminal");
    await executeAction("navigate.selectIn");
    resolveMenuItems(useContextMenuStore.getState().menu!.items).find((i) => i.label === revealLabel())!.run!();
    await vi.waitFor(() => expect(revealItemInDir).toHaveBeenCalledExactlyOnceWith("/p/src/a.ts"));

    // Deselected lead (Ctrl/Cmd+Click toggle-off leaves `selected` empty with stale `lead`) falls back to active editor.
    vi.mocked(revealItemInDir).mockClear();
    useContextMenuStore.setState({ menu: null });
    setSelection(new Set(), "/p/build");
    expect(leadSelection()).toBeNull();
    clearProjectViewLead();
    setContext("toolWindowFocus", false);
    setContext("projectViewFocus", true);
    await executeAction("navigate.selectIn");
    resolveMenuItems(useContextMenuStore.getState().menu!.items).find((i) => i.label === revealLabel())!.run!();
    await vi.waitFor(() => expect(revealItemInDir).toHaveBeenCalledExactlyOnceWith("/p/src/a.ts"));
  });

  it("omits Terminal for archive, virtual, and unavailable targets; resolves member rows and Solution .csproj aliases", async () => {
    const prev = useProjectTree.getState();
    const terminalOpened: unknown[] = [];
    const listings = new Map([
      ["/p", [entry("/p/Api", "dir"), entry("/p/App.kt", "file")]],
      ["/p/Api", [entry("/p/Api/Api.csproj", "file")]],
    ]);
    disposers.push(
      registerProjectActions(),
      registerActions([
        { id: "terminal.openAt", title: "Open Terminal At", run: ({ arg }) => void terminalOpened.push(arg) },
      ]),
      () => setContext("projectOpen", false),
      () => useProjectTree.setState(prev),
    );
    setContext("projectOpen", true);
    provideEditorService({ activePath: () => "/p/other.ts" } as unknown as EditorService);
    useProjectTree.setState({
      root: "/p",
      members: ["/p", "/q"],
      unavailableRoots: new Set(["/offline"]),
      listings,
      expanded: new Set(["/p", "/p/Api"]),
    });

    // Archive, virtual, and unavailable targets omit Terminal instead of spawning an invalid cwd.
    expect(labels(selectInTargets("/m2/lib.jar!/p/C.class", false))).not.toContain("Terminal");
    expect(labels(selectInTargets("untitled:Untitled-1", false))).not.toContain("Terminal");
    expect(labels(selectInTargets("/offline/a.ts", false))).not.toContain("Terminal");
    // Secondary workspace member root is treated as a directory even without an entry in `listings`.
    resolveMenuItems(selectInTargets("/q")).find((i) => i.label === "Terminal")!.run!();
    expect(terminalOpened).toEqual(["/q"]);

    // Member row (`\0sym:<file>\0...`) resolves to its owning file instead of an unrelated open tab.
    const memberKey = `${MEMBER_PREFIX}/p/App.kt\u0000method:run`;
    setSelection(new Set([memberKey]), memberKey);
    setContext("projectViewFocus", true);
    await executeAction("navigate.selectIn");
    resolveMenuItems(useContextMenuStore.getState().menu!.items).find((i) => i.label === revealLabel())!.run!();
    await vi.waitFor(() => expect(revealItemInDir).toHaveBeenCalledExactlyOnceWith("/p/App.kt"));

    // Solution view maps `.csproj` menuPath onto the non-group project folder node:
    // `nodesFrom` must not resolve `/p/Api/Api.csproj` to directory `/p/Api`.
    vi.mocked(revealItemInDir).mockClear();
    terminalOpened.length = 0;
    useContextMenuStore.setState({ menu: null });
    disposers.push(
      registerProjectViewRoot({
        id: "dotnet-api",
        label: "Api",
        icon: "folder",
        view: "solution",
        path: "/p/Api",
        menuPath: "/p/Api/Api.csproj",
        beforeProject: true,
        children: [],
      }),
    );
    // Keep `/p/Api` unlisted so `keyOfPath` maps `/p/Api/Api.csproj` directly to the folder node.
    useProjectTree.setState({
      mode: "solution",
      listings: new Map([["/p", [entry("/p/App.kt", "file")]]]),
    });
    const csprojItems = resolveMenuItems(selectInTargets("/p/Api/Api.csproj", false));
    csprojItems.find((i) => i.label === revealLabel())!.run!();
    await vi.waitFor(() => expect(revealItemInDir).toHaveBeenCalledExactlyOnceWith("/p/Api/Api.csproj"));
    csprojItems.find((i) => i.label === "Terminal")!.run!();
    expect(terminalOpened).toEqual(["/p/Api"]);
  });

  it("re-publishes lead on compacted segment click and focus return, while ignoring passive reveals", async () => {
    const { activate } = await import("./index");
    const prev = useProjectTree.getState();
    const listings = new Map([
      ["/p", [entry("/p/com", "dir")]],
      ["/p/com", [entry("/p/com/acme", "dir")]],
    ]);
    const dispose = activate();
    disposers.push(dispose, () => useProjectTree.setState(prev));
    useProjectTree.setState({ root: "/p", listings, expanded: new Set(["/p"]) });

    // Segment change within the same compacted row updates useProjectViewLead.
    setSelection(new Set(["/p/com"]), "/p/com", "/p/com");
    expect(useProjectViewLead.getState().lead).toEqual({ path: "/p/com", dir: true });
    setSelection(new Set(["/p/com"]), "/p/com", "/p/com/acme");
    expect(useProjectViewLead.getState().lead).toEqual({ path: "/p/com/acme", dir: true });

    // Editor focus clears lead; passive reveal (autoscrollFromSource) must not steal it back.
    clearProjectViewLead();
    setSelection(new Set(["/p/com"]), "/p/com", "/p/com", { passive: true });
    expect(useProjectViewLead.getState().lead).toBeNull();

    // Returning focus to the Project view (e.g. ⌘1 / Alt+1) republishes the active lead.
    setContext("projectViewFocus", true);
    expect(useProjectViewLead.getState().lead).toEqual({ path: "/p/com", dir: true });

    // When a tree lead is already active, a passive reveal updates it instead of leaving a stale path behind.
    setSelection(new Set(["/p/com"]), "/p/com", "/p/com/acme", { passive: true });
    expect(useProjectViewLead.getState().lead).toEqual({ path: "/p/com/acme", dir: true });
  });
});
