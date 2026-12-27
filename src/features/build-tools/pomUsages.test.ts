import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  tauri: true,
  mavenPropertyUsages: vi.fn(),
}));

vi.mock("@/platform/ipc", () => ({
  isTauri: () => ipc.tauri,
  call: async (p: Promise<{ status: string; data?: unknown; error?: unknown }>) => {
    const r = await p;
    if (r.status !== "ok") throw r.error;
    return r.data;
  },
  commands: { mavenPropertyUsages: ipc.mavenPropertyUsages },
}));

vi.mock("./pomDuplicateDependencies", () => ({
  isPomTarget: (path: string) => /(?:^|[\\/])pom\.xml$/i.test(path),
}));

import { contributedUsages } from "@/editor/api";
import { registerPomUsages } from "./pomUsages";

let off: () => void;

beforeEach(() => {
  ipc.tauri = true;
  ipc.mavenPropertyUsages.mockReset();
  off = registerPomUsages();
});

afterEach(() => off());

describe("registerPomUsages", () => {
  it("queries Maven property usages for POM paths and returns the locations", async () => {
    const locations = [
      { path: "/p/pom.xml", range: { start: { line: 2, col: 4 }, end: { line: 2, col: 18 } } },
      { path: "/p/app/pom.xml", range: { start: { line: 5, col: 16 }, end: { line: 5, col: 30 } } },
    ];
    ipc.mavenPropertyUsages.mockResolvedValue({ status: "ok", data: locations });
    const query = { doc: 3, path: "/p/app/pom.xml", pos: { line: 5, col: 20 } };
    expect(await contributedUsages(query, 7)).toEqual(locations);
    expect(ipc.mavenPropertyUsages).toHaveBeenCalledWith("/p/app/pom.xml", query.pos, 7);
  });

  it("passes through null and empty results without claiming non-POM files", async () => {
    ipc.mavenPropertyUsages.mockResolvedValue({ status: "ok", data: null });
    expect(await contributedUsages({ doc: 1, path: "/p/app/pom.xml", pos: { line: 0, col: 0 } }, 8)).toBeNull();
    ipc.mavenPropertyUsages.mockResolvedValue({ status: "ok", data: [] });
    expect(await contributedUsages({ doc: 1, path: "/p/app/pom.xml", pos: { line: 0, col: 0 } }, 9)).toEqual([]);
    expect(await contributedUsages({ doc: 1, path: "/p/Main.java", pos: { line: 0, col: 0 } }, 10)).toBeNull();
    expect(ipc.mavenPropertyUsages).toHaveBeenCalledTimes(2);
  });
});
