import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadSideMode, readDiffSide, sideKey, type DiffSide } from "../diffInput";
import { gitlinkDiffSides } from "../gitDiffEntries";
import { readImageSide } from "../imageDiffInput";

const mocks = vi.hoisted(() => {
  const ok = <T>(data: T) => Promise.resolve({ status: "ok", data });
  return {
    comparisonFile: vi.fn((_: string, _path: string, _rev: string, kind: string) => ok(kind)),
    file: vi.fn(() => ok("unscoped file")),
    image: vi.fn(() => ok("unscoped image")),
    mode: vi.fn(() => ok("unscoped mode")),
    entries: vi.fn(() => ok([null, null])),
  };
});
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsComparisonFileAt: mocks.comparisonFile,
      vcsDiffEntries: mocks.entries,
      vcsFileAt: mocks.file,
      vcsImageAt: mocks.image,
      vcsFileMode: mocks.mode,
    },
  };
});

const repo = "/project/outer";
const path = "/project/outer/nested/new.png";
const old = "/project/outer/nested/old.png";
const left = { type: "rev", rev: "1".repeat(40), repo, path: old } as const satisfies DiffSide;
const right = { type: "rev", rev: "2".repeat(40), repo } as const satisfies DiffSide;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("repository-scoped revision previews", () => {
  it.each([
    ["text", readDiffSide],
    ["mode", loadSideMode],
    ["image", readImageSide],
  ] as const)("reads %s for both paths in the selected outer repository", async (kind, read) => {
    expect(await read(path, left)).toBe(kind);
    expect(await read(path, right)).toBe(kind);
    expect(mocks.comparisonFile.mock.calls).toEqual([
      [repo, old, left.rev, kind],
      [repo, path, right.rev, kind],
    ]);
  });

  it("queries Git entry metadata in the selected outer repository", async () => {
    await gitlinkDiffSides({ path, left, right });
    expect(mocks.entries).toHaveBeenCalledExactlyOnceWith([
      { repo, path: old, rev: left.rev },
      { repo, path, rev: right.rev },
    ]);
  });

  it("keys comparisons of the same path and hash by repository", () => {
    expect(sideKey(left)).not.toBe(sideKey({ ...left, repo: "/project/outer/nested" }));
    expect(sideKey(left)).not.toBe(sideKey({ ...left, repo: undefined }));
    expect(sideKey({ ...left, repo: undefined })).toBe(`rev:${left.rev}:${old}`);
  });

  it("keeps unscoped revision and metadata reads path-based", async () => {
    const unscopedLeft = { ...left, repo: undefined };
    const unscopedRight = { ...right, repo: undefined };
    expect(await readDiffSide(path, unscopedLeft)).toBe("unscoped file");
    expect(await loadSideMode(path, unscopedLeft)).toBe("unscoped mode");
    expect(await readImageSide(path, unscopedLeft)).toBe("unscoped image");
    await gitlinkDiffSides({ path, left: unscopedLeft, right: unscopedRight });
    expect(mocks.comparisonFile).not.toHaveBeenCalled();
    expect(mocks.entries).toHaveBeenCalledExactlyOnceWith([
      { path: old, rev: left.rev },
      { path, rev: right.rev },
    ]);
  });
});
