import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commands, type DataSource_Serialize, type DbSkippedSource, type ProjectInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import { loadSources, useDatabase } from "./store";
import { VENDORS, vendorOf } from "./vendors";

const ok = <T>(data: T) => ({ status: "ok" as const, data });
const orders = { id: "pg", name: "Orders", driver: "postgres" } as DataSource_Serialize;
const notices: Array<{ level?: string; title: string; body?: string }> = [];
let skipped: DbSkippedSource[] = [];

beforeEach(() => {
  notices.length = 0;
  provideNotificationService({ notify: (n: (typeof notices)[number]) => void notices.push(n) } as never);
  useProject.setState({ project: { root: "/skipped" } as ProjectInfo });
  vi.spyOn(commands, "dbSources").mockResolvedValue(ok([orders]));
  vi.spyOn(commands, "dbConnected").mockResolvedValue(ok([]));
  vi.spyOn(commands, "dbSkippedSources").mockImplementation(async () => ok(skipped));
});

afterEach(() => {
  vi.restoreAllMocks();
  useProject.setState({ project: null });
});

const flush = () => new Promise((resolve) => setTimeout(resolve));

it("names the data sources a newer version wrote once, and lists the others", async () => {
  skipped = [{ id: "n", name: "Events", driver: "futuredb" }];
  await loadSources();
  await flush();
  await loadSources();
  await flush();
  expect(useDatabase.getState().sources.map((s) => s.id)).toEqual(["pg"]);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({ level: "warning", title: "Some data sources were skipped" });
  expect(notices[0]!.body).toContain("Events (futuredb)");

  // Gone, then back: said again.
  skipped = [];
  await loadSources();
  await flush();
  skipped = [{ id: "n", name: "Events", driver: "futuredb" }];
  await loadSources();
  await flush();
  expect(notices).toHaveLength(2);
});

it("shows a MongoDB source without offering the type", () => {
  expect(vendorOf({ driver: "mongodb", vendor: "" }).label).toBe("MongoDB");
  expect(VENDORS.some((v) => v.driver === "mongodb")).toBe(false);
});
