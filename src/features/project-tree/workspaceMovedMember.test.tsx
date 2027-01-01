/**
 * Issue #7433: a workspace member whose folder is gone (its checkout moved up a level, from
 * `sapp/sapp` to `sapp`) shows as unavailable. It can be removed from the workspace like an
 * available member, and the folder it moved to, named the same, shows as a member of its own.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { ProjectInfo } from "@/bindings";
import { IpcError } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { contextMenuItems } from "./contextMenu";
import { MemoryFs, setProjectFsForTests, type ProjectFs } from "./fs";
import { ProjectView } from "./ProjectView";
import { initProjectTree, reloadAll, selectModel, useProjectTree } from "./store";

const PRIMARY = "/w/primary";
const MOVED_TO = "/w/sapp";
const GONE = "/w/sapp/sapp";

function fs(): ProjectFs {
  const mem = new MemoryFs({ [`${PRIMARY}/README.md`]: "# primary", [`${MOVED_TO}/pom.xml`]: "<project/>" }, PRIMARY);
  const gone = (path: string) => path === GONE || path.startsWith(`${GONE}/`);
  return {
    readDir: (path) =>
      gone(path) ? Promise.reject(new IpcError({ kind: "notFound", message: `missing: ${path}` })) : mem.readDir(path),
    createFile: (p) => mem.createFile(p),
    createFileBytes: (p, d) => mem.createFileBytes(p, d),
    createDir: (p) => mem.createDir(p),
    rename: (a, b) => mem.rename(a, b),
    delete: (p) => mem.delete(p),
    copy: (a, b) => mem.copy(a, b),
    copyAll: (copies) => mem.copyAll(copies),
    sameFile: (a, b) => mem.sameFile(a, b),
    importLocal: (a, b) => mem.importLocal(a, b),
    refresh: (paths) => mem.refresh(paths),
  };
}

/** A primary project with folders attached, or (`root` given) a workspace folder of its own. */
function openWorkspace(members: string[], root = PRIMARY) {
  useProject.setState({
    project: { root, name: "primary", workspace: { name: "primary", projects: members } } as unknown as ProjectInfo,
  });
  initProjectTree(root, "primary", members);
}

const menuActions = (path: string) => {
  const node = [...selectModel(useProjectTree.getState()).byKey.values()].find((n) => n.path === path && n.root);
  if (!node) throw new Error(`no root row for ${path}`);
  return contextMenuItems([node]).flatMap((item) => ("action" in item && item.action ? [item.action] : []));
};

beforeEach(() => {
  localStorage.clear();
  setProjectFsForTests(fs(), PRIMARY);
});

afterEach(() => {
  cleanup();
  setProjectFsForTests(null);
  initProjectTree(null);
  useProject.setState({ project: null });
});

describe("a workspace member whose folder is gone", () => {
  it("offers Remove from Workspace, as an available member does", async () => {
    openWorkspace([PRIMARY, GONE]);
    render(<ProjectView />);
    await reloadAll();
    expect(useProjectTree.getState().unavailableRoots.has(GONE)).toBe(true);
    // Detach Project: the workspace was made by attaching folders to the primary project.
    expect(menuActions(GONE)).toContain("project.detach");
  });

  it("offers Remove from Workspace in a workspace folder of its own", async () => {
    openWorkspace([PRIMARY, GONE], "/w/workspace");
    render(<ProjectView />);
    await reloadAll();
    expect(menuActions(GONE)).toContain("workspace.removeProject");
  });

  it("leaves the folder it moved to, named the same, a member of its own", async () => {
    openWorkspace([PRIMARY, GONE, MOVED_TO]);
    const { container } = render(<ProjectView />);
    await reloadAll();
    const row = (path: string) => container.querySelector(`[data-project-path="${path}"]`);
    expect(row(GONE)?.getAttribute("data-unavailable")).toBe("true");
    expect(row(MOVED_TO)?.getAttribute("data-unavailable")).toBeNull();
    expect(menuActions(MOVED_TO)).toContain("project.detach");
  });
});
