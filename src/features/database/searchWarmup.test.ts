import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  loadCompletion: vi.fn(async () => null),
}));

import { warmSearchIndex, watchConnectionsForSearch } from "./searchWarmup";
import * as databaseStore from "./store";
import { useDatabase } from "./store";

const loadCompletion = vi.mocked(databaseStore.loadCompletion);
const loaded = () => loadCompletion.mock.calls.map(([id]) => id);

beforeEach(() => {
  loadCompletion.mockClear();
  useDatabase.setState({
    connected: new Set(),
    pausedConsoleMetadata: new Set(),
    sources: [
      { id: "my", name: "MySQL", driver: "mysql" },
      { id: "pg", name: "Postgres", driver: "postgres" },
      { id: "sf", name: "Snowflake", driver: "snowflake" },
    ],
  });
});

describe("warmSearchIndex", () => {
  it("loads connected sources only", () => {
    useDatabase.setState({ connected: new Set(["my"]) });
    warmSearchIndex();
    expect(loaded()).toEqual(["my"]);
  });

  it("leaves Snowflake and paused sources alone", () => {
    useDatabase.setState({ connected: new Set(["my", "pg", "sf"]), pausedConsoleMetadata: new Set(["pg"]) });
    warmSearchIndex();
    expect(loaded()).toEqual(["my"]);
  });
});

describe("watchConnectionsForSearch", () => {
  it("loads a source when it gets connected, and stops after dispose", () => {
    const stop = watchConnectionsForSearch();
    useDatabase.setState({ connected: new Set(["my"]) });
    expect(loaded()).toEqual(["my"]);
    stop();
    useDatabase.setState({ connected: new Set(["my", "pg"]) });
    expect(loaded()).toEqual(["my"]);
  });
});
