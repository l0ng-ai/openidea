import { afterEach, expect, it, vi } from "vitest";
import { registerAction } from "@/platform/actions";
import { setInvokeRoute } from "@/platform/tauriCore";
import { reloadDdl, useDatabase } from "./store";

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
