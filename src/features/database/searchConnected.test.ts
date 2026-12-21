import { afterEach, expect, it, vi } from "vitest";
import { commands } from "@/platform/ipc";
import { databaseSearchIndex } from "./search";
import { useDatabase } from "./store";

const initial = useDatabase.getState();

afterEach(() => {
  vi.restoreAllMocks();
  useDatabase.setState(initial, true);
});

it("lists the tables of a connected source that has no console opened", async () => {
  vi.spyOn(commands, "dbCompletion").mockResolvedValue({
    status: "ok",
    data: {
      defaultSchema: "shop",
      tables: [{ schema: "shop", name: "orders", kind: "table", columns: [] }],
      foreignKeys: [],
    },
  });
  useDatabase.setState({
    loaded: true,
    sources: [{ id: "s", name: "sample", driver: "mysql" }],
    connected: new Set(["s"]),
  });
  await vi.waitFor(async () => {
    const index = await databaseSearchIndex();
    expect(index?.objects.map((o) => o.name)).toContain("orders");
  });
});
