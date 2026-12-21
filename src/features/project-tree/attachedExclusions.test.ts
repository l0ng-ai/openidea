import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateProjectStructure } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import { resolveMenuItems } from "@/ui";
import { contextMenuItems } from "./contextMenu";
import { directoryRole, markDirectories } from "./markDirectory";
import type { ProjectNode } from "./model";
import { useProjectTree } from "./store";

const memberSet = vi.fn();
const settingsSet = vi.fn();

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      projectWorkspaceMemberSet: (...a: unknown[]) => memberSet(...a),
      settingsSet: (...a: unknown[]) => settingsSet(...a),
      settingsGet: async () => ({ status: "ok", data: {} }),
    },
  };
});

const ROOT = "/w/app";
const LIB = "/w/lib";

const folder = (path: string): ProjectNode => ({
  key: path,
  path,
  chain: [path],
  label: path.slice(path.lastIndexOf("/") + 1),
  dir: true,
  root: false,
  entry: null,
  ignored: false,
  excluded: false,
  symlink: false,
});

const markItems = (...paths: string[]) => {
  const menu = resolveMenuItems(contextMenuItems(paths.map(folder))).find((item) => item.label === "Mark Directory as");
  return menu?.submenu && resolveMenuItems(menu.submenu);
};
const markAs = (...paths: string[]) => markItems(...paths)?.map((item) => item.label);

beforeEach(() => {
  memberSet.mockReset().mockResolvedValue({ status: "ok", data: null });
  settingsSet.mockReset().mockResolvedValue({ status: "ok", data: {} });
  useProjectTree.setState({ root: ROOT });
  useProject.setState({
    project: {
      name: "app",
      root: ROOT,
      trusted: true,
      isGit: false,
      settings: {},
      workspace: { version: 1, name: "app", projects: [ROOT, LIB] },
    } as never,
    settings: { projectStructure: { excluded: ["gen"] } } as never,
  });
  // `lib` excludes its `notes` and has a `target` detected from its build file.
  useProjectRoots.setState({
    root: ROOT,
    detected: [],
    attached: [
      {
        root: LIB,
        structure: validateProjectStructure({ excluded: ["notes"] }),
        detected: [{ path: "target", kind: "excluded", detectedFrom: "pom.xml" }],
      },
    ],
  });
});

afterEach(() => {
  useProject.setState({ project: null, settings: null });
  useProjectTree.setState({ root: null });
  useProjectRoots.setState({ root: null, detected: [], attached: [] });
});

describe("Mark Directory as in an attached project", () => {
  it("reads each project's own exclusions", () => {
    expect(directoryRole(`${ROOT}/gen`)).toBe("excluded");
    expect(directoryRole(`${LIB}/gen`)).toBeNull();
    expect(directoryRole(`${LIB}/notes`)).toBe("excluded");
    expect(directoryRole(`${LIB}/target`)).toBe("excluded");
  });

  it("names the detecting file only for folders of one project", () => {
    useProjectRoots.setState({ detected: [{ path: "target", kind: "excluded", detectedFrom: "pom.xml" }] });
    expect(markAs(`${LIB}/target`)).toContain("Excluded by pom.xml");
    expect(markAs(`${ROOT}/target`, `${LIB}/target`)).toEqual(["Cancel Exclusion"]);
  });

  it("offers Excluded or Cancel Exclusion only", () => {
    expect(markAs(`${LIB}/gen`)).toEqual(["Excluded"]);
    expect(markAs(`${LIB}/notes`)).toEqual(["Cancel Exclusion"]);
    expect(markAs(`${ROOT}/src`)).toContain("Sources Root");
    expect(markAs("/elsewhere/gen")).toBeUndefined();
  });

  it("applies the common exclusion to all and only the selected folders in each project", async () => {
    const options = markItems(`${ROOT}/cache`, `${LIB}/gen`, `${LIB}/logs`);
    expect(options?.map((item) => item.label)).toEqual(["Excluded"]);
    options![0]!.run?.();
    await vi.waitFor(() => {
      expect(settingsSet.mock.calls).toEqual([["project", "projectStructure.excluded", '["cache","gen"]']]);
      expect(memberSet.mock.calls).toEqual([[LIB, "projectStructure.excluded", '["gen","logs","notes"]']]);
    });
    // No action is common to an excluded and an unmarked member folder.
    expect(markAs(`${LIB}/target`, `${LIB}/gen`)).toBeUndefined();
  });

  it("cancels both explicit and detected exclusions without unmarking other folders", async () => {
    const options = markItems(`${LIB}/notes`, `${LIB}/target`);
    expect(options?.map((item) => item.label)).toEqual(["Cancel Exclusion"]);
    options![0]!.run?.();
    await vi.waitFor(() =>
      expect(memberSet.mock.calls).toEqual([
        [LIB, "projectStructure.excluded", "[]"],
        [LIB, "projectStructure.unmarked", '["target"]'],
      ]),
    );
    expect(settingsSet).not.toHaveBeenCalled();
  });

  it("writes to the attached project's settings, not the open project's", async () => {
    await markDirectories([`${LIB}/gen`], "excluded");
    expect(memberSet).toHaveBeenCalledWith(LIB, "projectStructure.excluded", '["gen","notes"]');
    await markDirectories([`${LIB}/notes`], null);
    expect(memberSet).toHaveBeenCalledWith(LIB, "projectStructure.excluded", "[]");
    // A detected exclusion is cancelled by unmarking it, as in the open project.
    await markDirectories([`${LIB}/target`], null);
    expect(memberSet).toHaveBeenCalledWith(LIB, "projectStructure.unmarked", '["target"]');
    expect(settingsSet).not.toHaveBeenCalled();
  });
});
