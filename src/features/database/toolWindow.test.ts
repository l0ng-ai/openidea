import { afterEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import { getFileDecoration, useContributions, useProjectViewRoots } from "@/workbench/contributions";
import { useProject } from "@/platform/project";
import type { DataSource } from "@/platform/ipc";

const mocks = vi.hoisted(() => ({ sources: vi.fn(async (): Promise<unknown> => []) }));

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: { ...actual.commands, dbSources: () => "dbSources", dbConsolesDir: () => "dbConsolesDir" },
    call: (request: unknown) =>
      request === "dbSources"
        ? mocks.sources()
        : request === "dbConsolesDir"
          ? Promise.resolve("/data/consoles/db")
          : Promise.reject(new Error("unmocked")),
  };
});

import { activate } from "./index";
import { DB_CONSOLES_ROOT } from "./sqlLanguage";
import { DB_TOOL_WINDOW, useDatabase } from "./store";

const stripe = () => useContributions.getState().toolWindows.get(DB_TOOL_WINDOW)?.stripe;

describe("Database tool window", () => {
  let dispose = () => {};
  afterEach(() => {
    dispose();
    dispose = () => {};
    useProject.setState({ project: null });
    useDatabase.setState({ sources: [], loaded: false });
  });

  it("is on the stripe by default only while there are data sources", () => {
    dispose = activate();
    expect(stripe()).toBe("onUse");
    useDatabase.setState({ sources: [{ id: "pg" } as DataSource], loaded: true });
    expect(stripe()).toBeUndefined();
    useDatabase.setState({ sources: [] });
    expect(stripe()).toBe("onUse");
    dispose();
    dispose = () => {};
    expect(useContributions.getState().toolWindows.has(DB_TOOL_WINDOW)).toBe(false);
  });

  it("forgets what it read of the data sources when another project opens", () => {
    dispose = activate();
    const loading = { status: "loading" as const };
    useDatabase.setState({ serverObjects: { pg: loading }, elements: { pg: loading } });
    useProject.setState({ project: { root: "/app" } as never });
    expect(useDatabase.getState().serverObjects).toEqual({});
    expect(useDatabase.getState().elements).toEqual({});
  });

  it("asks for the sources quietly when a project opens, before the window loads them", async () => {
    dispose = activate();
    mocks.sources.mockResolvedValueOnce([{ id: "pg", name: "Orders", driver: "postgres" }]);
    useProject.setState({ project: { root: "/app" } as never });
    await waitFor(() => expect(stripe()).toBeUndefined());
    await waitFor(() => {
      const root = useProjectViewRoots.getState().roots.get(DB_CONSOLES_ROOT);
      expect(root?.includeNames).toEqual(["pg"]);
      expect(root?.includePrefixes).toEqual(["pg."]);
    });
    expect(getFileDecoration("/data/consoles/db/pg")).toMatchObject({ label: "Orders", icon: "db-postgres" });

    mocks.sources.mockRejectedValueOnce(new Error("no backend"));
    useProject.setState({ project: { root: "/other" } as never });
    await waitFor(() => expect(mocks.sources).toHaveBeenCalledTimes(2));
    expect(stripe()).toBe("onUse");
    expect(useDatabase.getState().loaded).toBe(false);
    expect(useProjectViewRoots.getState().roots.get(DB_CONSOLES_ROOT)?.includeNames).toEqual([]);
  });
});
