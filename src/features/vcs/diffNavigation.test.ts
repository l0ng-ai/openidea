import { beforeEach, describe, expect, it, vi } from "vitest";
import type { commands } from "@/platform/ipc";
import type { DiffData, DiffSide } from "./diffInput";
import type { IgnorePolicy } from "./diffOptions";

const fsProbe = vi.hoisted(() => vi.fn<typeof commands.fsProbe>());
const loadSide = vi.hoisted(() => vi.fn<(path: string, side: DiffSide) => Promise<string>>());

vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, fsProbe } };
});

vi.mock("./diffInput", async (orig) => {
  const real = await orig<typeof import("./diffInput")>();
  return { ...real, loadSide };
});

vi.mock("./gitDiffEntries", async (orig) => {
  const real = await orig<typeof import("./gitDiffEntries")>();
  return {
    ...real,
    gitlinkDiffSides: async (data: DiffData) => [data.left, data.right] as [DiffSide, DiffSide],
  };
});

const { navigableChainNeighbour } = await import("./diffNavigation");

const side = (path: string, label?: string): DiffSide => ({ type: "file", path, label });
const file = (path: string): DiffData => ({ path, left: side(path), right: side(path) });

const chain = (...files: DiffData[]): DiffData[] => {
  for (const f of files) f.chain = files;
  return files;
};

const ignore: IgnorePolicy = "none";

beforeEach(() => {
  fsProbe.mockReset();
  loadSide.mockReset();
  fsProbe.mockImplementation(async () => ({ status: "ok", data: { size: 1, binary: false, tooLarge: false } }));
});

describe("navigableChainNeighbour", () => {
  it("moves to a reverted neighbour whose combined diff is empty instead of staying put (#12263)", async () => {
    // checker.rs changed, rules.rs was modified and reverted by another commit:
    // the tree lists it, its combined diff is empty.
    const [checker] = chain(file("/w/checker.rs"), file("/w/rules.rs"));
    loadSide.mockImplementation(async (path, s) => {
      if (path.endsWith("rules.rs")) return "same\n";
      return s.label === "HEAD" ? "old\n" : "new\n";
    });
    const neighbour = await navigableChainNeighbour(checker!, 1, ignore);
    expect(neighbour?.path).toBe("/w/rules.rs");
  });

  it("keeps skipping unchanged files while a changed neighbour remains ahead", async () => {
    const [checker, , utils] = chain(file("/w/checker.rs"), file("/w/rules.rs"), file("/w/utils.rs"));
    utils!.left = side("/w/utils.rs", "HEAD");
    loadSide.mockImplementation(async (path, s) => {
      if (path.endsWith("rules.rs")) return "same\n";
      return s.label === "HEAD" ? "old\n" : "new\n";
    });
    const neighbour = await navigableChainNeighbour(checker!, 1, ignore);
    expect(neighbour?.path).toBe("/w/utils.rs");
  });

  it("returns null at the chain end in both directions", async () => {
    const [checker, rules] = chain(file("/w/checker.rs"), file("/w/rules.rs"));
    loadSide.mockImplementation(async () => "same\n");
    expect(await navigableChainNeighbour(rules!, 1, ignore)).toBeNull();
    expect(await navigableChainNeighbour(checker!, -1, ignore)).toBeNull();
  });
});
