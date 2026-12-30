import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEMBER_PREFIX, type ProjectNode } from "./model";
import {
  canPaste,
  checkEditingName,
  copySelection,
  importExternal,
  openCopyDialog,
  paste,
  refreshOsClipboard,
  revealablePath,
  revealTargets,
  selectionAfterDelete,
  transfer,
  topLevelPaths,
} from "./operations";
import { IpcError } from "@/platform/ipc";
import { closeFileRefactorDialog, pendingFileRefactorDialog } from "./fileRefactorState";
import { useRemote } from "@/platform/remote";
import { usePlatform } from "@/platform/platformInfo";
import { provideEditorService, provideNotificationService, type EditorService } from "@/workbench/contributions";
import { getAction } from "@/platform/actions";
import { getContext, setContext } from "@/platform/context";
import { useEditorRegistry } from "@/editor/api";
import { registerProjectActions } from "./actions";
import { MemoryFs, setProjectFsForTests } from "./fs";
import { initProjectTree, loadDir, setClipboard, setSelection, useProjectTree } from "./store";
import { cocos } from "@/test/cocos";
import { setOsClipboardForTests } from "./clipboard";

const askMock = vi.hoisted(() => vi.fn());
const confirmMock = vi.hoisted(() => vi.fn());
vi.mock("@/workbench/messages", async (original) => ({
  ...(await original<typeof import("@/workbench/messages")>()),
  ask: askMock,
  confirm: confirmMock,
}));
const clipboardText = vi.hoisted(() => vi.fn(async () => ""));
const written = vi.hoisted(() => [] as string[]);
vi.mock("@/platform/clipboard", async (original) => {
  const real = await original<typeof import("@/platform/clipboard")>();
  return {
    ...real,
    readClipboardPlainText: clipboardText,
    writeClipboardText: (text: string) => {
      written.push(text);
      return real.writeClipboardText(text);
    },
  };
});
const roots = vi.hoisted(() => vi.fn((): unknown[] => []));
vi.mock("@/platform/projectRoots", async (original) => ({
  ...(await original<typeof import("@/platform/projectRoots")>()),
  currentRoots: roots,
}));

let fs: MemoryFs;
const notify = vi.fn();

describe("file names follow the execution host", () => {
  const platform = usePlatform.getState();
  afterEach(() => {
    usePlatform.setState(platform);
    useRemote.setState({ session: null });
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  it.each(["linux", "windows", "macos"])("validates names on a %s host from a Windows desktop", async (os) => {
    usePlatform.setState({ os: "windows" });
    useRemote.setState({
      session: { target: { kind: "ssh", config: "host" }, root: "/p", host: "host", os, commands: [] },
    });
    fs = new MemoryFs({ "/p/readme.txt": "" }, "/p");
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "p");
    await loadDir("/p");
    useProjectTree.setState({ editing: { kind: "new", parent: "/p", nodeKind: "file" } });
    expect(checkEditingName("con").error !== null).toBe(os === "windows");
    expect(checkEditingName("README.txt").error !== null).toBe(os !== "linux");
  });
});

const node = (path: string, dir = false): ProjectNode => ({
  key: path,
  path,
  chain: [path],
  label: path.slice(path.lastIndexOf("/") + 1),
  dir,
  root: path === "/p",
  entry: null,
  ignored: false,
  excluded: false,
  symlink: false,
});

describe("selectionAfterDelete", () => {
  const rows = [node("/p", true), node("/p/a", true), node("/p/a/x.ts"), node("/p/b", true), node("/p/c.md")];

  it("selects the next surviving row, skipping the deleted folder's children", () => {
    expect(selectionAfterDelete(rows, ["/p/a"])).toBe("/p/b");
  });

  it("falls back to the previous row at the end of the list", () => {
    expect(selectionAfterDelete(rows, ["/p/c.md"])).toBe("/p/b");
    expect(selectionAfterDelete(rows, ["/p/b", "/p/c.md"])).toBe("/p/a/x.ts");
  });

  it("returns null when nothing visible was deleted", () => {
    expect(selectionAfterDelete(rows, ["/elsewhere"])).toBeNull();
  });
});

it("treats Cocos sidecars as part of the asset only below the configured asset root", () => {
  initProjectTree("/p", "Game", null, null, null, cocos);
  try {
    const source = "/p/assets/Actor.ts";
    const other = "/p/extensions/Actor.ts";
    expect(topLevelPaths([node(source), node(source + ".meta"), node(other), node(other + ".meta")])).toEqual([
      source,
      other,
      other + ".meta",
    ]);
    expect(topLevelPaths([node(source + ".meta")])).toEqual([source + ".meta"]);
  } finally {
    initProjectTree(null);
  }
});

describe("Unity asset selections", () => {
  beforeEach(async () => {
    fs = new MemoryFs(
      {
        "/p/Assets/Player.cs": "code",
        "/p/Assets/Player.cs.meta": "metadata",
        "/p/Assets/Player copy.cs.meta": "orphan",
      },
      "/p",
    );
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "Game", null, {
      editorVersion: "6000.0.1f1",
      projects: [],
      solutions: [],
      package: "installed",
    });
    provideNotificationService({ notify });
    notify.mockClear();
    await loadDir("/p/Assets");
  });

  afterEach(() => {
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  it("treats an asset and its selected metadata as one operation", () => {
    expect(topLevelPaths([node("/p/Assets/Player.cs"), node("/p/Assets/Player.cs.meta")])).toEqual([
      "/p/Assets/Player.cs",
    ]);
    expect(
      topLevelPaths([
        node("/p/Assets/Group", true),
        node("/p/Assets/Group.meta"),
        node("/p/Assets/Group/Inner.cs.meta"),
      ]),
    ).toEqual(["/p/Assets/Group"]);
    expect(topLevelPaths([node("/p/Assets/Player.cs.meta")])).toEqual(["/p/Assets/Player.cs.meta"]);
  });

  it("skips orphan metadata names when choosing a duplicate asset name", async () => {
    const copy = vi.spyOn(fs, "copy");
    await transfer(["/p/Assets/Player.cs", "/p/Assets/Player.cs.meta"], "/p/Assets", "copy");
    expect(copy).toHaveBeenCalledTimes(1);
    expect(copy).toHaveBeenCalledWith("/p/Assets/Player.cs", "/p/Assets/Player copy 2.cs");
  });
});

// Local OS paths and remote project paths may be identical strings.
describe("OS file imports", () => {
  beforeEach(async () => {
    fs = new MemoryFs({ "/p/target": null, "/p/local.txt": "client" }, "/p");
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "p");
    await loadDir("/p");
    useRemote.setState({
      session: { target: { kind: "ssh", config: "ssh" }, root: "/p", host: "host", os: "linux", commands: ["fs_copy"] },
    });
    provideNotificationService({ notify });
    notify.mockClear();
    askMock.mockReset();
    askMock.mockResolvedValue({ button: "copy", checked: false });
  });

  afterEach(() => {
    useRemote.setState({ session: null });
    setProjectFsForTests(null);
    setOsClipboardForTests(null);
  });

  it("does not paste into the project root when a member row is selected", async () => {
    const files = vi.fn(async () => ["/outside/local.txt"]);
    setOsClipboardForTests({ files, hasFiles: async () => true, setFiles: async () => false });
    const imported = vi.spyOn(fs, "importLocal");
    const key = `${MEMBER_PREFIX}/p/local.txt\0function:main`;
    setSelection(new Set([key]), key);
    await paste();
    expect(files).not.toHaveBeenCalled();
    expect(imported).not.toHaveBeenCalled();
    expect(pendingFileRefactorDialog()).toBeNull();
  });

  it.each(["paste", "drop"])(
    "%s imports a client path under the remote root and keeps conflict names",
    async (entry) => {
      setOsClipboardForTests({
        files: async () => ["/p/local.txt"],
        hasFiles: async () => true,
        setFiles: async () => false,
      });
      const imported = vi.spyOn(fs, "importLocal");
      for (let i = 0; i < 2; i++) {
        // oxlint-disable-next-line no-await-in-loop -- the second attempt must see the conflict state left by the first
        await (entry === "paste" ? paste("/p/target") : importExternal(["/p/local.txt"], "/p/target"));
      }
      expect(imported.mock.calls).toEqual([
        ["/p/local.txt", "/p/target/local.txt", expect.anything()],
        ["/p/local.txt", "/p/target/local copy.txt", expect.anything()],
      ]);
      expect(notify).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["overwrite", "/p/target/local.txt", 1],
    ["skip", "/p/target/local.txt", 0],
    ["copy", "/p/target/local copy.txt", 1],
  ])("asks before importing over an existing file: %s", async (button, to, imports) => {
    await fs.createFileBytes("/p/target/local.txt", new Uint8Array(3));
    await loadDir("/p/target");
    const imported = vi.spyOn(fs, "importLocal");
    const deleted = vi.spyOn(fs, "delete");
    askMock.mockResolvedValueOnce({ button, checked: false });
    await importExternal(["/p/local.txt"], "/p/target");
    expect(askMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: "File Already Exists", checkbox: undefined }),
    );
    expect(imported.mock.calls).toEqual(imports ? [["/p/local.txt", to, expect.anything()]] : []);
    expect(deleted).toHaveBeenCalledTimes(button === "overwrite" ? 1 : 0);
    expect(fs.nodes.get("/p/target/local.txt")).toEqual({ kind: "file", size: button === "overwrite" ? 6 : 3 });
  });

  it("applies one answer to the remaining conflicts and never overwrites a folder", async () => {
    await fs.createFileBytes("/p/target/local.txt", new Uint8Array(3));
    await fs.createDir("/p/target/dir");
    await fs.createDir("/p/dir");
    await loadDir("/p/target");
    const imported = vi.spyOn(fs, "importLocal");
    askMock.mockResolvedValueOnce({ button: "overwrite", checked: true });
    await importExternal(["/p/local.txt", "/p/dir"], "/p/target");
    expect(askMock).toHaveBeenCalledTimes(1);
    expect(askMock).toHaveBeenCalledWith(expect.objectContaining({ checkbox: "Do this for the other conflicts" }));
    expect(imported.mock.calls.map((c) => c[1])).toEqual(["/p/target/local.txt", "/p/target/dir copy"]);
  });

  it("stops the import when the conflict question is cancelled", async () => {
    await fs.createFileBytes("/p/target/local.txt", new Uint8Array(3));
    await loadDir("/p/target");
    const imported = vi.spyOn(fs, "importLocal");
    askMock.mockResolvedValueOnce({ button: "cancel", checked: false });
    await importExternal(["/p/local.txt"], "/p/target");
    expect(imported).not.toHaveBeenCalled();
    expect(fs.nodes.get("/p/target/local.txt")).toEqual({ kind: "file", size: 3 });
  });

  it("reports upload failure and continues with the next file", async () => {
    const imported = vi.spyOn(fs, "importLocal").mockRejectedValueOnce(new Error("SSH disconnected"));
    await importExternal(["/missing.txt", "/p/local.txt"], "/p/target");
    expect(imported).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Some items could not be copied", body: "missing.txt: SSH disconnected" }),
    );
    expect(fs.nodes.has("/p/target/local.txt")).toBe(true);
  });

  it("saves a pasted image as img.png, then img_1.png, and selects it", async () => {
    const png = new Uint8Array([137, 80, 78, 71]);
    setOsClipboardForTests({ hasImage: async () => true, image: async () => png });
    await refreshOsClipboard();
    expect(canPaste()).toBe(true);
    await paste("/p/target");
    await paste("/p/target");
    expect(fs.nodes.get("/p/target/img.png")).toEqual({ kind: "file", size: 4 });
    expect(fs.nodes.has("/p/target/img_1.png")).toBe(true);
    expect(useProjectTree.getState().revealRequest?.path).toBe("/p/target/img_1.png");
    expect(notify).not.toHaveBeenCalled();
  });

  it("turns pasted Java code into <Class>.java declaring the folder's package, asking before replacing", async () => {
    roots.mockReturnValue([{ path: "target", kind: "source", detectedFrom: "pom.xml" }]);
    fs = new MemoryFs({ "/p/target/com/acme": null }, "/p");
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "p");
    await loadDir("/p");
    setOsClipboardForTests({});
    const written: string[] = [];
    const create = fs.createFileBytes.bind(fs);
    vi.spyOn(fs, "createFileBytes").mockImplementation(async (path, data) => {
      written.push(`${path}: ${new TextDecoder().decode(data)}`);
      await create(path, data);
    });
    clipboardText.mockResolvedValue("package old;\r\n\r\npublic class Greeter {}\r\n");
    await paste("/p/target/com/acme");
    expect(written).toEqual(["/p/target/com/acme/Greeter.java: package com.acme;\n\npublic class Greeter {}\n"]);
    expect(useProjectTree.getState().revealRequest?.path).toBe("/p/target/com/acme/Greeter.java");

    // The file exists: kept when the user declines, replaced when they agree.
    confirmMock.mockResolvedValueOnce(false);
    await paste("/p/target/com/acme");
    expect(written).toHaveLength(1);
    confirmMock.mockResolvedValueOnce(true);
    await paste("/p/target/com/acme");
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: "File 'Greeter.java' already exists. Do you want to overwrite it?" }),
    );
    expect(written).toHaveLength(2);

    // Outside a source root the code keeps its own package; text without a type is not pasted.
    clipboardText.mockResolvedValue("package demo;\nclass Note {}");
    await paste("/p");
    expect(written.at(-1)).toBe("/p/Note.java: package demo;\nclass Note {}");
    clipboardText.mockResolvedValue("System.out.println(1);");
    await paste("/p");
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "No files on the clipboard" }));
    expect(written).toHaveLength(3);
    clipboardText.mockResolvedValue("");
    roots.mockReturnValue([]);
  });

  it("skips Java parsing for a clipboard larger than one million characters", async () => {
    setOsClipboardForTests({});
    clipboardText.mockResolvedValueOnce("class Huge {}" + " ".repeat(1_000_000));
    await paste("/p/target");
    expect(fs.nodes.has("/p/target/Huge.java")).toBe(false);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "No files on the clipboard" }));
  });

  it("says the clipboard is empty when it holds neither files nor an image", async () => {
    setOsClipboardForTests({});
    await paste("/p/target");
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "No files on the clipboard" }));
    expect([...fs.nodes.keys()].filter((p) => p.startsWith("/p/target/"))).toEqual([]);
  });

  it("reports a clipboard read failure", async () => {
    setOsClipboardForTests({
      files: async () => {
        throw new Error("clipboard unavailable");
      },
      hasFiles: async () => true,
      setFiles: async () => false,
    });
    await paste("/p/target");
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Cannot access the clipboard", body: "clipboard unavailable" }),
    );
  });

  it.each([false, true])("falls back to internal clipboard (cut=%s) when another app holds it", async (cut) => {
    setOsClipboardForTests({
      files: async () => {
        throw new Error("busy");
      },
      hasFiles: async () => false,
      setFiles: async () => false,
    });
    setClipboard({ paths: ["/p/local.txt"], cut });
    await paste("/p/target");
    expect(pendingFileRefactorDialog()).toEqual(
      expect.objectContaining({ kind: cut ? "move" : "copy", paths: ["/p/local.txt"] }),
    );
    expect(notify).not.toHaveBeenCalled();
  });

  it("stops a multi-path import quietly on cancellation", async () => {
    const imported = vi
      .spyOn(fs, "importLocal")
      .mockRejectedValueOnce(new IpcError({ kind: "cancelled", message: "Cancelled" }));
    await importExternal(["/p/local.txt", "/p/another.txt"], "/p/target");
    expect(imported).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it("names a file dropped from Windows by its file name, not its whole path", async () => {
    const imported = vi.spyOn(fs, "importLocal").mockResolvedValueOnce([]);
    await importExternal(["E:\\Users\\me\\Downloads\\gdb-18.1.tar.gz"], "/p/target");
    expect(imported).toHaveBeenCalledWith(
      "E:/Users/me/Downloads/gdb-18.1.tar.gz",
      "/p/target/gdb-18.1.tar.gz",
      expect.anything(),
    );
  });

  it("reports skipped entries while keeping the imported folder", async () => {
    vi.spyOn(fs, "importLocal").mockResolvedValueOnce(["bundle/pipe: skipped special file"]);
    expect(await transfer(["/bundle"], "/p/target", "copy", undefined, "local")).toBe("/p/target/bundle");
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ body: "bundle/pipe: skipped special file" }));
  });

  it("keeps internal remote copies on the project filesystem", async () => {
    const imported = vi.spyOn(fs, "importLocal");
    const copied = vi.spyOn(fs, "copy");
    await transfer(["/p/local.txt"], "/p/target", "copy");
    expect(copied).toHaveBeenCalledWith("/p/local.txt", "/p/target/local.txt");
    expect(imported).not.toHaveBeenCalled();
  });
});

describe("copies within the project", () => {
  afterEach(() => {
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  it("copies the selection in one request and names what failed", async () => {
    fs = new MemoryFs({ "/p/a/A.java": "", "/p/b.txt": "", "/p/c.txt": "", "/p/target/c.txt": "" }, "/p");
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "p");
    await loadDir("/p");
    provideNotificationService({ notify });
    notify.mockClear();
    askMock.mockResolvedValue({ button: "copy", checked: false });
    const copyAll = vi
      .spyOn(fs, "copyAll")
      .mockResolvedValue([{ kind: "permissionDenied", message: "denied" }, null, null]);
    expect(await transfer(["/p/a", "/p/b.txt", "/p/c.txt"], "/p/target", "copy")).toBe("/p/target/b.txt");
    expect(copyAll.mock.calls.map(([copies]) => copies)).toEqual([
      [
        { from: "/p/a", to: "/p/target/a" },
        { from: "/p/b.txt", to: "/p/target/b.txt" },
        { from: "/p/c.txt", to: "/p/target/c copy.txt" },
      ],
    ]);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: "a: denied" }));
  });
});

describe("project clipboard ownership", () => {
  beforeEach(async () => {
    fs = new MemoryFs({ "/p/target": null, "/p/source.txt": "source", "/other.txt": "other" }, "/p");
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "p");
    await loadDir("/p");
    setSelection(new Set(["/p/source.txt"]), "/p/source.txt");
    closeFileRefactorDialog();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useRemote.setState({ session: null });
    setProjectFsForTests(null);
    setOsClipboardForTests(null);
    closeFileRefactorDialog();
  });

  it.each(["text", "files", "image", "empty"])("probes only clipboard types on focus (%s)", async (type) => {
    const invoke = vi.fn(async (command: string) =>
      command === "clipboard_file_list" ? [] : command === `clipboard_has_${type}`,
    );
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    clipboardText.mockClear();
    await refreshOsClipboard();
    expect(clipboardText).not.toHaveBeenCalled();
    expect(invoke.mock.calls.map(([command]) => command).sort()).toEqual([
      "clipboard_has_files",
      "clipboard_has_image",
      "clipboard_has_text",
    ]);
    expect(canPaste()).toBe(type !== "empty");
  });

  const cases = [false, true].flatMap((handedOff) =>
    ["same", "other", "empty", "error"].flatMap((osList) =>
      [false, true].flatMap((cut) => ["focus", "paste"].map((entry) => ({ handedOff, osList, cut, entry }))),
    ),
  );

  it.each(cases)("hand-off=$handedOff OS=$osList cut=$cut on $entry", async ({ handedOff, osList, cut, entry }) => {
    const files = vi.fn(async () => {
      if (osList === "error") throw new Error("busy");
      return osList === "same" ? ["/p/source.txt"] : osList === "other" ? ["/other.txt"] : [];
    });
    const setFiles = vi.fn(async () => handedOff);
    setOsClipboardForTests({ files, hasFiles: async () => osList === "same" || osList === "other", setFiles });
    copySelection(cut);
    const clipboard = useProjectTree.getState().clipboard;
    expect(clipboard).toEqual(expect.objectContaining({ paths: ["/p/source.txt"], cut }));
    expect(setFiles).toHaveBeenCalledWith(["/p/source.txt"]);
    const stale = handedOff && (osList === "other" || osList === "empty");
    if (entry === "focus") await refreshOsClipboard();
    else await paste("/p/target");
    expect(useProjectTree.getState().clipboard).toBe(stale ? null : clipboard);
    expect(canPaste()).toBe(!(handedOff && osList === "empty"));
    // canPaste only consults cached state, even when called repeatedly by menus.
    canPaste();
    expect(files).toHaveBeenCalledTimes(entry === "paste" || handedOff ? 1 : 0);
    if (entry === "paste") {
      if (osList === "other") {
        expect(fs.nodes.has("/p/target/other.txt")).toBe(true);
        expect(fs.nodes.has("/p/target/source.txt")).toBe(false);
        expect(pendingFileRefactorDialog()).toBeNull();
      } else if (stale) {
        expect(pendingFileRefactorDialog()).toBeNull();
        expect(fs.nodes.has("/p/target/source.txt")).toBe(false);
      } else {
        expect(pendingFileRefactorDialog()).toEqual(
          expect.objectContaining({ kind: cut ? "move" : "copy", paths: ["/p/source.txt"] }),
        );
      }
    }
  });

  it.each([false, true])("keeps the internal clipboard after a rejected hand-off (cut=%s)", async (cut) => {
    setOsClipboardForTests({
      files: async () => [],
      hasFiles: async () => false,
      setFiles: async () => {
        throw new Error("unavailable");
      },
    });
    copySelection(cut);
    await refreshOsClipboard();
    await paste("/p/target");
    expect(pendingFileRefactorDialog()?.kind).toBe(cut ? "move" : "copy");
  });

  const remoteCases = [false, true].flatMap((handedOff) =>
    ["same", "other", "empty", "error"].flatMap((osList) =>
      [false, true].flatMap((cut) => ["focus", "paste"].map((entry) => ({ handedOff, osList, cut, entry }))),
    ),
  );

  it.each(remoteCases)(
    "remote hand-off=$handedOff OS=$osList cut=$cut on $entry",
    async ({ handedOff, osList, cut, entry }) => {
      useRemote.setState({
        session: {
          target: { kind: "ssh", config: "ssh" },
          root: "/p",
          host: "host",
          os: "linux",
          commands: ["fs_copy"],
        },
      });
      const writeText = vi.fn(async () => {
        if (!handedOff) throw new Error("unavailable");
      });
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      const setFiles = vi.fn(async () => true);
      const files = vi.fn(async () => {
        if (osList === "error") throw new Error("busy");
        return osList === "same" ? ["/p/source.txt"] : osList === "other" ? ["/other.txt"] : [];
      });
      setOsClipboardForTests({ files, hasFiles: async () => false, setFiles });
      copySelection(cut);
      const clipboard = useProjectTree.getState().clipboard;
      const stale = handedOff && (osList === "same" || osList === "other");
      const copied = vi.spyOn(fs, "copy");
      const imported = vi.spyOn(fs, "importLocal").mockResolvedValue([]);
      if (entry === "focus") await refreshOsClipboard();
      else await paste("/p/target");
      expect(writeText).toHaveBeenCalledWith("/p/source.txt");
      expect(setFiles).not.toHaveBeenCalled();
      expect(files).toHaveBeenCalledTimes(entry === "paste" || handedOff ? 1 : 0);
      expect(useProjectTree.getState().clipboard).toBe(stale ? null : clipboard);
      expect(canPaste()).toBe(true);
      if (entry === "paste") {
        if (stale) {
          expect(imported).toHaveBeenCalledWith(
            osList === "same" ? "/p/source.txt" : "/other.txt",
            osList === "same" ? "/p/target/source.txt" : "/p/target/other.txt",
            expect.anything(),
          );
          expect(pendingFileRefactorDialog()).toBeNull();
          expect(copied).not.toHaveBeenCalled();
        } else {
          const dialog = pendingFileRefactorDialog()!;
          expect(dialog).toEqual(expect.objectContaining({ kind: cut ? "move" : "copy", paths: ["/p/source.txt"] }));
          if (dialog.kind === "copy") {
            await dialog.copy("/p/target", null, false);
            expect(copied).toHaveBeenCalledWith("/p/source.txt", "/p/target/source.txt");
          }
          expect(imported).not.toHaveBeenCalled();
        }
      }
    },
  );

  it("writes multiple remote paths as newline-joined text", async () => {
    useRemote.setState({
      session: { target: { kind: "ssh", config: "ssh" }, root: "/p", host: "host", os: "linux", commands: ["fs_copy"] },
    });
    await fs.createFile("/p/second.txt");
    await loadDir("/p", true);
    setSelection(new Set(["/p/source.txt", "/p/second.txt"]), "/p/source.txt");
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    copySelection(false);
    expect(await useProjectTree.getState().clipboard?.osWrite).toBe(true);
    expect(writeText).toHaveBeenCalledWith("/p/source.txt\n/p/second.txt");
  });

  it("waits for a pending remote text write before reading file URLs", async () => {
    useRemote.setState({
      session: { target: { kind: "ssh", config: "ssh" }, root: "/p", host: "host", os: "linux", commands: ["fs_copy"] },
    });
    let finish!: () => void;
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      },
    });
    const files = vi.fn(async () => []);
    setOsClipboardForTests({ files, hasFiles: async () => false, setFiles: async () => true });
    copySelection(false);
    const refreshing = refreshOsClipboard();
    await Promise.resolve();
    expect(files).not.toHaveBeenCalled();
    finish();
    await refreshing;
    expect(useProjectTree.getState().clipboard?.remote).toBe(true);
  });

  it("joins a refresh that is still reading instead of reading again", async () => {
    let finish!: (available: boolean) => void;
    const hasFiles = vi.fn(
      () =>
        new Promise<boolean>((r) => {
          finish = r;
        }),
    );
    setOsClipboardForTests({ hasFiles });
    const first = refreshOsClipboard();
    const second = refreshOsClipboard();
    expect(second).toBe(first);
    await vi.waitFor(() => expect(hasFiles).toHaveBeenCalledTimes(1));
    finish(false);
    await first;
    // Settled: the next focus reads again.
    void refreshOsClipboard();
    await vi.waitFor(() => expect(hasFiles).toHaveBeenCalledTimes(2));
    finish(false);
  });

  it("waits for the hand-off before reading the OS clipboard", async () => {
    let finish!: (written: boolean) => void;
    const files = vi.fn(async () => ["/p/source.txt"]);
    setOsClipboardForTests({
      files,
      hasFiles: async () => false,
      setFiles: () =>
        new Promise((r) => {
          finish = r;
        }),
    });
    copySelection(true);
    const refreshing = refreshOsClipboard();
    await Promise.resolve();
    expect(files).not.toHaveBeenCalled();
    finish(true);
    await refreshing;
    expect(useProjectTree.getState().clipboard?.cut).toBe(true);
  });

  it("ignores a stale read that completes after a newer Copy", async () => {
    let finish!: (paths: string[]) => void;
    setOsClipboardForTests({
      files: () =>
        new Promise((r) => {
          finish = r;
        }),
      hasFiles: async () => true,
      setFiles: async () => true,
    });
    copySelection(true);
    const refreshing = refreshOsClipboard();
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    copySelection(false);
    const newer = useProjectTree.getState().clipboard;
    finish([]);
    await refreshing;
    expect(useProjectTree.getState().clipboard).toBe(newer);
    expect(canPaste()).toBe(true);
  });
});

describe("Copy dialog buffer copies and Save As", () => {
  let disposeActions: () => void;
  let copyAs: ReturnType<typeof vi.fn>;
  let openFile: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    fs = new MemoryFs({ "/p/source.txt": "saved\n", "/p/other.txt": "other\n", "/p/target": null }, "/p");
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "p");
    await loadDir("/p");
    provideNotificationService({ notify });
    notify.mockClear();
    copyAs = vi.fn(async () => true);
    openFile = vi.fn(async () => {});
    provideEditorService({ copyAs, openFile, activePath: () => "/p/source.txt" } as unknown as EditorService);
    disposeActions = registerProjectActions();
  });

  afterEach(() => {
    disposeActions();
    closeFileRefactorDialog();
    provideEditorService(undefined as unknown as EditorService);
    useEditorRegistry.setState({ active: null });
    setProjectFsForTests(null);
    initProjectTree(null);
    vi.restoreAllMocks();
  });

  it("copies one open file through its document buffer and opens the copy on request", async () => {
    const filesystemCopy = vi.spyOn(fs, "copy");
    openCopyDialog([node("/p/source.txt")]);
    const request = pendingFileRefactorDialog();
    expect(request).toMatchObject({ kind: "copy", paths: ["/p/source.txt"], target: "/p" });
    if (request?.kind !== "copy") throw new Error("no copy dialog");

    expect(await request.copy("/p/target", "source copy.txt", true)).toBe(true);
    expect(copyAs).toHaveBeenCalledExactlyOnceWith("/p/source.txt", "/p/target/source copy.txt");
    expect(filesystemCopy).not.toHaveBeenCalled();
    expect(openFile).toHaveBeenCalledExactlyOnceWith("/p/target/source copy.txt", { focus: true });
  });

  it("keeps the filesystem copy path when the source is not open", async () => {
    copyAs.mockResolvedValue(null);
    const filesystemCopy = vi.spyOn(fs, "copy");
    openCopyDialog([node("/p/source.txt")]);
    const request = pendingFileRefactorDialog();
    if (request?.kind !== "copy") throw new Error("no copy dialog");

    expect(await request.copy("/p/target", "source copy.txt", false)).toBe(true);
    expect(copyAs).toHaveBeenCalledExactlyOnceWith("/p/source.txt", "/p/target/source copy.txt");
    expect(filesystemCopy).toHaveBeenCalledExactlyOnceWith("/p/source.txt", "/p/target/source copy.txt");
    expect(openFile).not.toHaveBeenCalled();
  });

  it("reports a buffer copy failure without falling back to stale disk contents", async () => {
    copyAs.mockRejectedValue(new Error("disk full"));
    const filesystemCopy = vi.spyOn(fs, "copy");
    openCopyDialog([node("/p/source.txt")]);
    const request = pendingFileRefactorDialog();
    if (request?.kind !== "copy") throw new Error("no copy dialog");

    expect(await request.copy("/p/target", "source copy.txt", false)).toBe(false);
    expect(filesystemCopy).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Some items could not be copied", body: "disk full" }),
    );
  });

  it("copies the open file's path outside the Project view, and the selection's in it", async () => {
    setSelection(new Set(["/p/other.txt"]), "/p/other.txt");
    const copy = async (focused: boolean) => {
      setContext("projectViewFocus", focused);
      setContext("toolWindowFocus", focused);
      setContext("activeToolWindow", focused ? "project" : null);
      await getAction("project.copyAbsolutePath")!.run({ ctx: getContext() });
      return written.at(-1);
    };
    expect(await copy(true)).toBe("/p/other.txt");
    expect(await copy(false)).toBe("/p/source.txt");
    setContext("projectViewFocus", false);
  });

  it("opens the same Copy dialog for Save As and F5 using the active editor's file", async () => {
    setSelection(new Set(["/p/other.txt"]), "/p/other.txt");
    useEditorRegistry.setState({ active: { ctx: { path: "/p/source.txt" } } as never });

    await getAction("file.saveAs")!.run({ ctx: getContext() });
    expect(pendingFileRefactorDialog()).toMatchObject({
      kind: "copy",
      paths: ["/p/source.txt"],
      target: "/p",
      forceOpenInEditor: true,
    });
    closeFileRefactorDialog();

    await getAction("project.copyElement")!.run({ ctx: { ...getContext(), projectViewFocus: false } });
    expect(pendingFileRefactorDialog()).toMatchObject({
      kind: "copy",
      paths: ["/p/source.txt"],
      target: "/p",
      forceOpenInEditor: false,
    });
  });
});

describe("revealablePath", () => {
  const platform = usePlatform.getState();
  afterEach(() => {
    usePlatform.setState(platform);
    useRemote.setState({ session: null });
  });

  it("translates distro paths to the \\\\wsl.localhost share for a WSL session on Windows", () => {
    usePlatform.setState({ os: "windows" });
    useRemote.setState({
      session: {
        target: { kind: "wsl", distro: "Ubuntu-24.04" },
        root: "/p",
        host: "Ubuntu",
        os: "linux",
        commands: [],
      },
    });
    expect(revealablePath("/home/me/app/src/main.rs")).toBe(
      "\\\\wsl.localhost\\Ubuntu-24.04\\home\\me\\app\\src\\main.rs",
    );
    expect(revealablePath("/")).toBe("\\\\wsl.localhost\\Ubuntu-24.04\\");
  });

  it("leaves paths alone for local projects, SSH sessions and non-Windows desktops", () => {
    usePlatform.setState({ os: "windows" });
    useRemote.setState({
      session: { target: { kind: "ssh", config: "host" }, root: "/p", host: "host", os: "linux", commands: [] },
    });
    expect(revealablePath("/home/me/app")).toBe("/home/me/app");
    useRemote.setState({ session: null });
    expect(revealablePath("C:\\work\\app")).toBe("C:\\work\\app");
    usePlatform.setState({ os: "macos" });
    useRemote.setState({
      session: { target: { kind: "wsl", distro: "Ubuntu" }, root: "/p", host: "Ubuntu", os: "linux", commands: [] },
    });
    expect(revealablePath("/home/me/app")).toBe("/home/me/app");
  });

  it("replaces a library entry with its archive before translating the path", () => {
    usePlatform.setState({ os: "macos" });
    expect(revealablePath("/m2/lib.jar!/p/C.class")).toBe("/m2/lib.jar");
  });
});

describe("revealTargets", () => {
  const project = node("/p/src/Main.java");
  const classes = [node("/m2/lib.jar!/p/A.class"), node("/m2/lib.jar!/p/B.class")];

  it("keeps a real-only selection in one group", () => {
    expect(revealTargets([project, node("/p/docs/README.md")])).toEqual([["/p/src/Main.java", "/p/docs/README.md"]]);
  });

  it("deduplicates entries of the same archive", () => {
    expect(revealTargets(classes)).toEqual([["/m2/lib.jar"]]);
  });

  it("splits a mixed selection into real paths and archive containers", () => {
    expect(revealTargets([project, ...classes, node("/other/tools.jar!/q/T.class")])).toEqual([
      ["/p/src/Main.java"],
      ["/m2/lib.jar", "/other/tools.jar"],
    ]);
  });

  it("counts a path selected both as a jar and as an entry once, in the library group", () => {
    expect(revealTargets([node("/m2/lib.jar"), ...classes])).toEqual([["/m2/lib.jar"]]);
  });
});
