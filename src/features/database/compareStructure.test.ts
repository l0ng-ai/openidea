import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { getContext, setContext } from "@/platform/context";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import type { DbNode } from "./nodes";
import { useDatabase } from "./store";
import { registerDatabaseTreeActions } from "./treeActions";

const sources = [
  { id: "dev", name: "Shop dev", driver: "postgres" as const },
  { id: "prod", name: "Shop prod", driver: "postgres" as const },
  { id: "bridge", name: "Bridge", driver: "jdbc" as const },
];
const source = (i: number): DbNode => ({ kind: "source", key: sources[i]!.id, source: sources[i]! });
const schema = (id: string, name: string): DbNode => ({ kind: "schema", key: `${id}/${name}`, id, schema: name });

/** Selects `nodes` (in tree order) with `lead` as the row selected last. */
const select = (nodes: DbNode[], lead: DbNode) =>
  useDatabase.setState({ selectedNodes: nodes, selectedNode: lead, dialog: null });
const enabled = (id: string) => isActionEnabled(getAction(id)!, getContext());

let dispose: () => void;
beforeEach(() => {
  setContext("projectOpen", true);
  useProject.setState({ project: { name: "p", root: "/p", trusted: true } as never });
  useDatabase.setState({ loaded: true, sources });
  vi.spyOn(commands, "dbConnected").mockResolvedValue({ status: "ok", data: [] });
  dispose = registerDatabaseTreeActions();
});
afterEach(() => {
  dispose();
  useDatabase.setState({ sources: [], selectedNodes: [], selectedNode: null, dialog: null });
  vi.restoreAllMocks();
});

describe("Compare Structure", () => {
  it("compares two selected schemas, with the one selected last as the target", () => {
    const [dev, prod] = [schema("dev", "public"), schema("prod", "public")];
    select([dev, prod], dev);
    executeAction("db.compareSchemas");
    expect(useDatabase.getState().dialog).toEqual({
      kind: "compareSchemas",
      source: { id: "prod", schema: "public" },
      target: { id: "dev", schema: "public" },
    });
  });

  it("keeps the direction when the row selected first is right-clicked", () => {
    const [dev, prod] = [schema("dev", "public"), schema("prod", "public")];
    select([dev, prod], dev);
    executeAction("db.compareSchemas", prod);
    expect(useDatabase.getState().dialog).toMatchObject({ source: { id: "prod" }, target: { id: "dev" } });
  });

  it("leaves out a row that was just deselected, which stays the lead", () => {
    const [a, b, c] = [schema("dev", "a"), schema("dev", "b"), schema("dev", "c")];
    select([a, b], c);
    executeAction("db.compareSchemas");
    expect(useDatabase.getState().dialog).toMatchObject({ source: { schema: "a" }, target: { schema: "b" } });
    select([a], b);
    executeAction("db.compareSchemas");
    expect(useDatabase.getState().dialog).toMatchObject({ source: { schema: "a" }, target: null });
  });

  it("starts with one schema as the source, also from two rows of the same schema", () => {
    const table = (name: string): DbNode => ({
      kind: "table",
      key: `dev/public/tables/${name}`,
      id: "dev",
      schema: "public",
      table: { name, kind: "table" },
    });
    for (const nodes of [[schema("dev", "public")], [table("orders"), table("users")]]) {
      select(nodes, nodes.at(-1)!);
      executeAction("db.compareSchemas");
      expect(useDatabase.getState().dialog).toEqual({
        kind: "compareSchemas",
        source: { id: "dev", schema: "public" },
        target: null,
      });
    }
  });

  it("is off when either side is a JDBC data source", () => {
    select([source(0), source(2)], source(0));
    expect(enabled("db.compareSchemas")).toBe(false);
    select([source(0), source(1)], source(0));
    expect(enabled("db.compareSchemas")).toBe(true);
  });

  it("shares its shortcut with Duplicate, which has it for one data source and where nothing can be compared", () => {
    const duplicates = (nodes: DbNode[]) => {
      select(nodes, nodes[0]!);
      return enabled("db.duplicateSource");
    };
    expect([
      duplicates([source(0)]),
      duplicates([source(0), source(1)]),
      duplicates([schema("dev", "public")]),
      duplicates([schema("bridge", "public")]),
    ]).toEqual([true, false, false, true]);
  });
});
