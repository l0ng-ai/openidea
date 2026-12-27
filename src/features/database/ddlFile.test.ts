import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAction, registerAction } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import type { RemoteSession } from "@/bindings";
import { useRemote } from "@/platform/remote";
import { setInvokeRoute, setMachineRoute } from "@/platform/tauriCore";
import { provideEditorService } from "@/workbench/contributions";
import { detailsKey, disconnect, openDdl, prefetchDdl, reloadDdl, useDatabase } from "./store";
import { tableInput } from "./tableInput";
import { registerDatabaseTreeActions } from "./treeActions";
import type { DbNode } from "./nodes";

afterEach(() => setInvokeRoute(null));

it("reloads the DDL into the open editor of its generated file", async () => {
  const path = "/data/consoles/db/s1/main.goods.sql";
  const written: [string, string][] = [];
  setInvokeRoute((cmd, args) => {
    const a = args as Record<string, string>;
    if (cmd === "db_ddl") return Promise.resolve("CREATE TABLE goods (id INTEGER, note TEXT);");
    if (cmd === "db_export_file") written.push([a.path!, a.text!]);
    return Promise.resolve(null);
  });
  const reloaded = vi.fn();
  const unregister = registerAction({
    id: "file.reloadFromDisk",
    title: "Reload from Disk",
    run: ({ arg }) => reloaded(arg),
  });
  useDatabase.setState({ ddlFiles: { [path]: { id: "s1", schema: "main", table: "goods" } } });
  try {
    await reloadDdl(path);
  } finally {
    unregister();
  }
  expect(written.map(([p]) => p)).toEqual([path]);
  expect(written[0]![1]).toContain("note");
  expect(reloaded).toHaveBeenCalledWith([path]);
});

describe("DDL prefetch cache", () => {
  const key = detailsKey("s1", "main", "goods");
  const file = "/data/consoles/db/s1/main.goods.sql";
  let ddlCalls = 0;
  let written: [string, string][] = [];
  let opened: string[] = [];
  let unregister: () => void;

  beforeEach(() => {
    ddlCalls = 0;
    written = [];
    opened = [];
    useDatabase.setState({ ddl: {}, ddlFiles: {}, consoles: {} });
    setInvokeRoute((cmd, args) => {
      const a = args as Record<string, string>;
      if (cmd === "db_ddl") {
        ddlCalls += 1;
        return Promise.resolve("CREATE TABLE goods (id INTEGER, note TEXT);");
      }
      if (cmd === "db_console_path") return Promise.resolve("/data/consoles/db/s1/console.sql");
      if (cmd === "db_export_file") {
        written.push([a.path!, a.text!]);
        return Promise.resolve(null);
      }
      return Promise.resolve(null);
    });
    provideEditorService({
      openFile: async (p) => void opened.push(p),
      openInput: async () => {},
      activePath: () => null,
      activeCursor: () => null,
      saveAll: async () => {},
    });
    unregister = registerAction({ id: "file.reloadFromDisk", title: "Reload from Disk", run: () => {} });
  });

  afterEach(() => {
    unregister();
    provideEditorService(undefined);
  });

  it("previews the definition on the phone without writing a desktop file", async () => {
    setMachineRoute(() => null);
    try {
      await openDdl("s1", "main", "goods");
      expect(useDatabase.getState().dialog).toMatchObject({
        kind: "ddlPreview",
        text: expect.stringContaining("goods"),
      });
      expect(written).toEqual([]);
      expect(opened).toEqual([]);
    } finally {
      setMachineRoute(null);
      useDatabase.setState({ dialog: null });
    }
  });

  it("writes the generated file on the project host in a remote window", async () => {
    const onHost: [string, string][] = [];
    setInvokeRoute((cmd, args) => {
      const a = args as Record<string, string>;
      if (cmd === "db_ddl") return Promise.resolve("CREATE TABLE goods (id INTEGER, note TEXT);");
      if (cmd === "db_console_path") return Promise.resolve("/data/consoles/db/s1/console.sql");
      if (cmd === "db_export_file") {
        written.push([a.path!, a.text!]);
        return Promise.resolve(null);
      }
      if (cmd === "vcs_write_patch") {
        onHost.push([a.path!, a.patch!]);
        return Promise.resolve(null);
      }
      return Promise.resolve(null);
    });
    useRemote.setState({ session: { id: "r1" } as unknown as RemoteSession });
    try {
      await openDdl("s1", "main", "goods");
      expect(onHost).toEqual([[file, expect.stringContaining("CREATE TABLE goods")]]);
      expect(written).toEqual([]);
      expect(opened).toEqual([file]);
    } finally {
      useRemote.setState({ session: null });
      useDatabase.setState({ dialog: null });
    }
  });

  it("keeps the generated file on the project host when replacing it fails", async () => {
    const host = new Map([[file, "OLD DDL"]]);
    setInvokeRoute((cmd, args) => {
      if (cmd === "db_ddl") return Promise.resolve("CREATE TABLE goods (id INTEGER, note TEXT);");
      if (cmd === "db_console_path") return Promise.resolve("/data/consoles/db/s1/console.sql");
      if (cmd === "fs_delete") host.delete((args as { path: string }).path);
      // The connection drops before the new text is written.
      if (cmd === "fs_create_file_bytes" || cmd === "vcs_write_patch")
        return Promise.reject({ kind: "unavailable", message: "disconnected" });
      return Promise.resolve(null);
    });
    useRemote.setState({ session: { id: "r1" } as unknown as RemoteSession });
    try {
      await openDdl("s1", "main", "goods");
      expect(host.get(file)).toBe("OLD DDL");
      expect(opened).toEqual([]);
    } finally {
      useRemote.setState({ session: null });
    }
  });

  it("opens a prefetched DDL without querying the database again", async () => {
    useDatabase.setState({ ddl: { [key]: "CACHED DDL" } });
    await openDdl("s1", "main", "goods");
    expect(ddlCalls).toBe(0);
    expect(written[0]![1]).toContain("CACHED DDL");
    expect(opened).toEqual([file]);
  });

  it("fetches once on a miss and serves the next open from cache", async () => {
    await openDdl("s1", "main", "goods");
    expect(ddlCalls).toBe(1);
    expect(useDatabase.getState().ddl[key]).toContain("CREATE TABLE");
    await openDdl("s1", "main", "goods");
    expect(ddlCalls).toBe(1);
  });

  it("prefetch caches the DDL without opening a file, and does not refetch", async () => {
    prefetchDdl("s1", "main", "goods");
    await vi.waitFor(() => expect(useDatabase.getState().ddl[key]).toContain("CREATE TABLE"));
    expect(written).toEqual([]);
    expect(opened).toEqual([]);
    prefetchDdl("s1", "main", "goods");
    await Promise.resolve();
    expect(ddlCalls).toBe(1);
  });

  it("drops the cached DDL when the data source disconnects", async () => {
    useDatabase.setState({ ddl: { [key]: "CACHED DDL" } });
    await disconnect("s1");
    expect(useDatabase.getState().ddl[key]).toBeUndefined();
  });
});

describe("Edit Data from a generated table DDL editor (F4)", () => {
  const path = "/data/consoles/db/s1/other.public.users.sql";
  const table: DbNode = {
    kind: "table",
    key: "s1/public/tables/orders",
    id: "s1",
    schema: "public",
    table: { name: "orders", kind: "table" },
  };
  let openInput: ReturnType<typeof vi.fn>;
  let disposeActions: () => void;
  let disposeKeys: () => void;
  let disposeFallback: (() => void) | undefined;
  let originalKeymap: ReturnType<typeof useKeymap.getState>;

  const pressF4 = (target: EventTarget = window) => {
    const event = new KeyboardEvent("keydown", { key: "F4", code: "F4", bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  };

  beforeEach(() => {
    originalKeymap = useKeymap.getState();
    useKeymap.setState({ preset: "intellij-macos", overrides: {} });
    openInput = vi.fn(async () => {});
    provideEditorService({ openInput } as never);
    useDatabase.setState({
      ddlFiles: { [path]: { id: "s1", catalog: "other", schema: "public", table: "users" } },
      selectedNode: table,
      selectedNodes: [table],
    });
    setContext("projectOpen", true);
    disposeActions = registerDatabaseTreeActions();
    disposeKeys = installKeyboardDispatcher();
  });

  afterEach(() => {
    disposeFallback?.();
    disposeFallback = undefined;
    disposeKeys();
    disposeActions();
    provideEditorService(undefined);
    clearContext("projectOpen");
    clearContext("editorTextFocus");
    clearContext("editorPath");
    clearContext("databaseViewFocus");
    clearContext("diffEditorFocus");
    clearContext("dbCellGridFocus");
    clearContext("popupOpen");
    useDatabase.setState({ ddlFiles: {}, selectedNode: null, selectedNodes: [] });
    useKeymap.setState(originalKeymap);
  });

  it("runs Edit Data on the DDL table when F4 is pressed in its editor", () => {
    setContext("editorTextFocus", true);
    setContext("editorPath", path);
    pressF4();
    expect(openInput).toHaveBeenCalledExactlyOnceWith(tableInput("s1", "public", "users", "other"), { focus: true });
  });

  it("uses the DDL table for Edit Data even when the tree lead is another table", async () => {
    setContext("editorTextFocus", true);
    setContext("editorPath", path);
    await executeAction("db.editData");
    expect(openInput).toHaveBeenCalledExactlyOnceWith(tableInput("s1", "public", "users", "other"), { focus: true });
  });

  it("keeps F4 in the Database tree opening the selected table", () => {
    setContext("databaseViewFocus", true);
    setContext("editorTextFocus", false);
    pressF4();
    expect(openInput).toHaveBeenCalledExactlyOnceWith(tableInput("s1", "public", "orders"), { focus: true });
  });

  it("does not open a table for F4 in another editor, a table grid, or an input field", () => {
    setContext("editorTextFocus", true);
    setContext("editorPath", "/work/query.sql");
    pressF4();
    clearContext("editorTextFocus");
    setContext("editorPath", path);
    setContext("dbCellGridFocus", true);
    pressF4();
    clearContext("dbCellGridFocus");

    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    try {
      pressF4(input);
    } finally {
      input.remove();
    }
    expect(openInput).not.toHaveBeenCalled();
  });

  it("leaves an existing F4 action working in another editor", () => {
    const fallback = vi.fn();
    disposeFallback = registerAction({
      id: "diff.jumpToSource",
      title: "Jump to Source",
      when: "diffEditorFocus",
      run: fallback,
    });
    setContext("editorTextFocus", true);
    setContext("editorPath", "/work/query.sql");
    setContext("diffEditorFocus", true);
    pressF4();
    expect(fallback).toHaveBeenCalledOnce();
    expect(openInput).not.toHaveBeenCalled();
  });

  it.each(["input", "textarea"] as const)(
    "does not steal F4 from a focused %s while the DDL editor context is stale",
    (tag) => {
      setContext("editorTextFocus", true);
      setContext("editorPath", path);
      const field = document.createElement(tag);
      document.body.append(field);
      field.focus();
      try {
        const event = pressF4(field);
        expect(event.defaultPrevented).toBe(false);
        expect(openInput).not.toHaveBeenCalled();
      } finally {
        field.remove();
      }
    },
  );

  it("does not steal F4 while a popup is open over the DDL editor, and leaves its own F4 binding", () => {
    setContext("editorTextFocus", true);
    setContext("editorPath", path);
    setContext("popupOpen", true);
    const fallback = vi.fn();
    disposeFallback = registerAction({
      id: "project.open",
      title: "Jump to Source",
      when: "popupOpen",
      run: fallback,
    });
    const popup = document.createElement("div");
    popup.tabIndex = 0;
    document.body.append(popup);
    popup.focus();
    try {
      const event = pressF4(popup);
      expect(fallback).toHaveBeenCalledOnce();
      expect(event.defaultPrevented).toBe(true);
      expect(openInput).not.toHaveBeenCalled();
    } finally {
      popup.remove();
    }
  });

  it("does not steal F4 from a popup's CodeMirror preview while the DDL editor context is stale", () => {
    setContext("editorTextFocus", true);
    setContext("editorPath", path);
    setContext("popupOpen", true);
    const preview = document.createElement("div");
    preview.className = "cm-editor";
    const content = document.createElement("div");
    content.className = "cm-content";
    content.tabIndex = 0;
    preview.append(content);
    document.body.append(preview);
    content.focus();
    try {
      const event = pressF4(content);
      expect(event.defaultPrevented).toBe(false);
      expect(openInput).not.toHaveBeenCalled();
    } finally {
      preview.remove();
    }
  });

  it("keeps explicit node arguments and the direct action entry working", async () => {
    setContext("editorTextFocus", true);
    setContext("editorPath", path);
    setContext("popupOpen", true);
    await executeAction("db.editData", table);
    expect(openInput).toHaveBeenLastCalledWith(tableInput("s1", "public", "orders"), { focus: true });
    openInput.mockClear();

    clearContext("popupOpen");
    clearContext("editorTextFocus");
    clearContext("editorPath");
    await executeAction("db.editData");
    expect(openInput).toHaveBeenCalledExactlyOnceWith(tableInput("s1", "public", "orders"), { focus: true });
  });
});
