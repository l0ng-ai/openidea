import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAction } from "@/platform/actions";
import type { DataSource } from "@/platform/ipc";
import type { DbNode } from "./nodes";
import { useDatabase } from "./store";
import { registerDatabaseTreeActions } from "./treeActions";
import { nodeMenu } from "./treeMenu";

const database = (name: string, id = "fixture") => ({
  kind: "database" as const,
  id: `${id}:${name}`,
  key: `${id}/@${name}`,
  name,
  current: false,
});
const first = database("first");
const second = database("second");
const schema: DbNode = { kind: "schema", id: first.id, schema: "sample", key: "schema" };
const root: DbNode = { kind: "source", key: "fixture", source: { id: "fixture", driver: "postgres" } };
const drop = (arg?: unknown) => getAction("db.drop")!.run({ arg } as never);
const menuDrop = (node: DbNode, selection: DbNode[]) =>
  nodeMenu(node, selection).find((item) => "action" in item && item.action === "db.drop") as
    | { disabled?: boolean; arg: unknown }
    | undefined;
let dispose: () => void;
beforeEach(() => {
  dispose = registerDatabaseTreeActions();
  useDatabase.setState({
    sources: [root.source, { id: "other", driver: "postgres" }],
    selectedNode: first,
    selectedNodes: [first],
    dialog: null,
  });
});
afterEach(() => dispose());

describe("Drop database selection", () => {
  it("uses the context menu's visible selection even if the tree selection changes before dispatch", async () => {
    const item = menuDrop(first, [first, second])!;
    await drop(item.arg);
    expect(useDatabase.getState().dialog).toEqual({
      kind: "dropDatabase",
      id: "fixture",
      databases: ["first", "second"],
    });
  });

  it("keyboard Drop uses the selection, not the deselected lead", async () => {
    useDatabase.setState({ selectedNode: second, selectedNodes: [first] });
    await drop();
    expect(useDatabase.getState().dialog).toEqual({ kind: "dropDatabase", id: "fixture", databases: ["first"] });
    useDatabase.setState({ dialog: null, selectedNodes: [] });
    await drop();
    expect(useDatabase.getState().dialog).toBeNull();
  });

  it.each<DbNode>([
    database("first", "other"),
    schema,
    root,
    { ...second, current: true },
    { ...second, catalog: "attached" },
  ])("rejects mixed or protected targets ($key) from either selected row", async (other) => {
    const selectedNodes = [first, other];
    useDatabase.setState({ selectedNodes });
    for (const node of selectedNodes) expect(menuDrop(node, selectedNodes)?.disabled ?? true).toBe(true);
    await drop(first);
    expect(useDatabase.getState().dialog).toBeNull();
    await drop(other);
    expect(useDatabase.getState().dialog).toBeNull();
  });

  it.each<Partial<DataSource>>([{ readOnly: true }, { driver: "snowflake" }, { options: { singleDatabase: true } }])(
    "does not offer Drop for an ineligible source %j",
    async (overrides) => {
      useDatabase.setState({ sources: [{ ...root.source, ...overrides }] });
      expect(menuDrop(first, [first])?.disabled ?? true).toBe(true);
      await drop(first);
      expect(useDatabase.getState().dialog).toBeNull();
    },
  );
});
