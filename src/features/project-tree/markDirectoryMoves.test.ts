import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reversedMoves } from "@/editor/fileMoves";
import { validateProjectStructure } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import { moveMarkedFolders, moveMarks } from "./markDirectory";

const memberSet = vi.fn();
const settingsSet = vi.fn();
const settingsGet = vi.fn();

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      projectWorkspaceMemberSet: (...a: unknown[]) => memberSet(...a),
      settingsSet: (...a: unknown[]) => settingsSet(...a),
      settingsGet: (...a: unknown[]) => settingsGet(...a),
    },
  };
});

const ROOT = "/w/app";
const LIB = "/w/lib";

const openProject = (projectStructure: object) =>
  useProject.setState({
    project: {
      name: "app",
      root: ROOT,
      trusted: true,
      isGit: false,
      settings: {},
      workspace: { version: 1, name: "app", projects: [ROOT, LIB] },
    } as never,
    settings: { projectStructure } as never,
  });

beforeEach(() => {
  memberSet.mockReset().mockResolvedValue({ status: "ok", data: null });
  settingsSet.mockReset().mockResolvedValue({ status: "ok", data: {} });
  settingsGet.mockReset().mockResolvedValue({ status: "ok", data: {} });
  openProject({
    sourceRoots: ["core/src"],
    testRoots: ["core/test"],
    resourceRoots: ["资源"],
    excluded: ["gen", "corelib", "notes/draft.md"],
    unmarked: ["core/target"],
  });
  useProjectRoots.setState({
    root: ROOT,
    detected: [],
    attached: [{ root: LIB, structure: validateProjectStructure({ excluded: ["out"] }), detected: [] }],
  });
});

afterEach(() => {
  useProject.setState({ project: null, settings: null });
  useProjectRoots.setState({ root: null, detected: [], attached: [] });
});

describe("marks follow Rename/Move", () => {
  it("keeps a renamed folder's own mark", async () => {
    await moveMarkedFolders([{ from: `${ROOT}/gen`, to: `${ROOT}/generated` }]);
    expect(settingsSet.mock.calls).toEqual([
      ["project", "projectStructure.excluded", '["generated","corelib","notes/draft.md"]'],
    ]);
    expect(memberSet).not.toHaveBeenCalled();
    // The settings are reloaded, so the Project view and the index see the new path.
    expect(settingsGet).toHaveBeenCalled();
  });

  it("moves the marks below a renamed folder, not those of a folder sharing its prefix", async () => {
    await moveMarkedFolders([{ from: `${ROOT}/core`, to: `${ROOT}/kernel` }]);
    // `unmarked` cancels a root detected from a build file: its path is the build file's, not the folder's.
    expect(settingsSet.mock.calls).toEqual([
      ["project", "projectStructure.sourceRoots", '["kernel/src"]'],
      ["project", "projectStructure.testRoots", '["kernel/test"]'],
    ]);
  });

  it("moves an excluded file and a non-ASCII folder", async () => {
    await moveMarkedFolders([
      { from: `${ROOT}/notes/draft.md`, to: `${ROOT}/archive/draft.md` },
      { from: `${ROOT}/资源`, to: `${ROOT}/assets/资源` },
    ]);
    expect(settingsSet.mock.calls).toEqual([
      ["project", "projectStructure.resourceRoots", '["assets/资源"]'],
      ["project", "projectStructure.excluded", '["gen","corelib","archive/draft.md"]'],
    ]);
  });

  it("restores the marks on Undo", async () => {
    const moves = [{ from: `${ROOT}/core`, to: `${ROOT}/kernel` }];
    const moved = moveMarks(validateProjectStructure(useProject.getState().settings?.projectStructure), ROOT, moves);
    openProject(moved);
    settingsSet.mockClear();
    await moveMarkedFolders(reversedMoves(moves));
    expect(settingsSet.mock.calls).toEqual([
      ["project", "projectStructure.sourceRoots", '["core/src"]'],
      ["project", "projectStructure.testRoots", '["core/test"]'],
    ]);
  });

  it("writes an attached project's marks to its own settings", async () => {
    await moveMarkedFolders([{ from: `${LIB}/out`, to: `${LIB}/build` }]);
    expect(memberSet.mock.calls).toEqual([[LIB, "projectStructure.excluded", '["build"]']]);
    expect(settingsSet).not.toHaveBeenCalled();
    expect(settingsGet).not.toHaveBeenCalled();
  });

  it("writes nothing for moves that don't touch a mark or leave the project", async () => {
    await moveMarkedFolders([
      { from: `${ROOT}/src/a.ts`, to: `${ROOT}/src/b.ts` },
      { from: `${ROOT}/gen`, to: "/elsewhere/gen" },
      { from: `${ROOT}/core/src`, to: `${LIB}/src` },
    ]);
    expect(settingsSet).not.toHaveBeenCalled();
    expect(memberSet).not.toHaveBeenCalled();
    expect(settingsGet).not.toHaveBeenCalled();
  });

  it("keeps a mark on the content root itself", () => {
    const ps = validateProjectStructure({ sourceRoots: ["."] });
    expect(moveMarks(ps, ROOT, [{ from: ROOT, to: "/w/renamed" }]).sourceRoots).toEqual(["."]);
  });
});
