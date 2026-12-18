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
  provideEditorService,
  provideNotificationService,
  registerMenuGroup,
  type EditorService,
} from "@/workbench/contributions";
import { registerProjectActions, selectInTargets } from "./actions";
import { revealLabel } from "./contextMenu";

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

const disposers: Array<() => void> = [];
afterEach(() => {
  disposers.splice(0).forEach((d) => d());
  useContextMenuStore.setState({ menu: null });
  useRemote.setState({ session: null });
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
});
