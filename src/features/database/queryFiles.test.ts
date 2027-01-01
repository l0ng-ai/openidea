import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commands, emitLocalIdeEvent, type FileEntry } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { loadQueryFiles, openQueryFiles, useQueryFiles, watchQueryFiles } from "./queryFiles";
import { bindConsole, useDatabase } from "./store";

const CONSOLES = "/data/consoles/db";
const ok = <T>(data: T) => ({ status: "ok" as const, data });
const entry = (dir: string, name: string, kind: "file" | "dir" = "file") =>
  ({ name, path: `${dir}/${name}`, kind }) as FileEntry;

let folders: Record<string, FileEntry[]>;
let missing: string[];
let stop: () => void;

const files = (id = "shop") => useQueryFiles.getState().files[id];

beforeEach(() => {
  folders = {
    [CONSOLES]: [
      entry(CONSOLES, "shop", "dir"),
      entry(CONSOLES, "shop.reporting", "dir"),
      entry(CONSOLES, "shop2", "dir"),
    ],
    [`${CONSOLES}/shop`]: ["console_10.sql", "console_2.sql", "console.sql", "public.orders.sql", "notes.txt"].map(
      (name) => entry(`${CONSOLES}/shop`, name),
    ),
    [`${CONSOLES}/shop.reporting`]: [entry(`${CONSOLES}/shop.reporting`, "console.sql")],
    [`${CONSOLES}/shop2`]: [entry(`${CONSOLES}/shop2`, "console.sql")],
  };
  missing = [];
  vi.spyOn(commands, "dbConsolesDir").mockResolvedValue(ok(CONSOLES));
  vi.spyOn(commands, "fsReadDir").mockImplementation(async (path) => ok(folders[path] ?? []));
  vi.spyOn(commands, "fsProbe").mockImplementation(async (path) =>
    missing.includes(path)
      ? { status: "error", error: { kind: "notFound", message: "no such file", data: null } }
      : ok({} as never),
  );
  useProject.setState({ project: { root: "/work/shop", name: "shop" } as never });
  useDatabase.setState({
    sources: [
      { id: "shop", name: "Shop", driver: "postgres" },
      { id: "shop2", name: "Archive", driver: "sqlite" },
    ],
    consoles: {},
  });
  stop = watchQueryFiles();
});
afterEach(() => {
  stop();
  vi.restoreAllMocks();
  useProject.setState({ project: null });
  useDatabase.setState({ sources: [], consoles: {} });
});

it("lists the consoles of the source and its databases, then the project's files bound to it", async () => {
  useDatabase.setState({
    consoles: {
      "/work/shop/db/monthly.sql": "shop:reporting",
      "/work/shop/db/gone.sql": "shop",
      "/work/shop/db/archive.sql": "shop2",
      "/work/other/report.sql": "shop",
      [`${CONSOLES}/shop/public.orders.sql`]: "shop",
    },
  });
  missing = ["/work/shop/db/gone.sql"];
  await loadQueryFiles("shop");
  expect(files()).toEqual([
    `${CONSOLES}/shop/console.sql`,
    `${CONSOLES}/shop/console_2.sql`,
    `${CONSOLES}/shop/console_10.sql`,
    `${CONSOLES}/shop.reporting/console.sql`,
    "/work/shop/db/monthly.sql",
  ]);
  // The files of other sources and projects are not looked for.
  expect(vi.mocked(commands.fsProbe).mock.calls).toEqual([["/work/shop/db/gone.sql"], ["/work/shop/db/monthly.sql"]]);
});

it("lists a console under the source it was switched to", async () => {
  await Promise.all([loadQueryFiles("shop"), loadQueryFiles("shop2")]);
  bindConsole(`${CONSOLES}/shop2/console.sql`, "shop");
  await vi.waitFor(() => expect(files("shop2")).toEqual([]));
  expect(files()).toContain(`${CONSOLES}/shop2/console.sql`);
});

it("reads a source once, and again when SQL files come and go", async () => {
  openQueryFiles("shop2");
  openQueryFiles("shop2");
  await vi.waitFor(() => expect(files("shop2")).toEqual([`${CONSOLES}/shop2/console.sql`]));
  expect(commands.dbConsolesDir).toHaveBeenCalledTimes(1);

  folders[`${CONSOLES}/shop2`] = [];
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: ["/work/shop/readme.md"] });
  expect(commands.dbConsolesDir).toHaveBeenCalledTimes(1);
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [`${CONSOLES}/shop2/console.sql`] });
  await vi.waitFor(() => expect(files("shop2")).toEqual([]));
});

it("is empty when the consoles cannot be read", async () => {
  vi.mocked(commands.dbConsolesDir).mockResolvedValue({
    status: "error",
    error: { kind: "internal", message: "no folder", data: null },
  });
  await loadQueryFiles("shop");
  expect(files()).toEqual([]);
});

it("forgets the files of the project that was open before", async () => {
  await loadQueryFiles("shop");
  useProject.setState({ project: { root: "/work/other", name: "other" } as never });
  expect(files()).toBeUndefined();
});
