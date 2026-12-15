import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAction } from "@/platform/actions";
import { setInvokeRoute, setMachineRoute } from "@/platform/tauriCore";
import { provideEditorService } from "@/workbench/contributions";
import { detailsKey, disconnect, openDdl, prefetchDdl, reloadDdl, useDatabase } from "./store";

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
