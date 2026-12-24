import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { FileEntry } from "@/bindings";
import { IpcError } from "@/platform/ipc";
import { contextMenuItems } from "./contextMenu";
import { MemoryFs, setProjectFsForTests, type ProjectFs } from "./fs";
import { ProjectView } from "./ProjectView";
import {
  applyFsChange,
  initProjectTree,
  isReadOnlyPath,
  loadDir,
  reloadAll,
  reloadUnavailableRoots,
  setExpanded,
  useProjectTree,
} from "./store";

const ROOT = "/vol/demo-repo";

function wrapFs(base: MemoryFs, isMissing: () => boolean): ProjectFs {
  return {
    readDir: (path) => {
      if (isMissing()) return Promise.reject(new IpcError({ kind: "notFound", message: `missing: ${path}` }));
      return base.readDir(path);
    },
    createFile: (p) => base.createFile(p),
    createFileBytes: (p, d) => base.createFileBytes(p, d),
    createDir: (p) => base.createDir(p),
    rename: (a, b) => base.rename(a, b),
    delete: (p) => base.delete(p),
    copy: (a, b) => base.copy(a, b),
    copyAll: (copies) => base.copyAll(copies),
    sameFile: (a, b) => base.sameFile(a, b),
    importLocal: (a, b) => base.importLocal(a, b),
    refresh: (paths) => base.refresh(paths),
  };
}

let mem: MemoryFs;
let missing = false;

beforeEach(() => {
  localStorage.clear();
  missing = false;
  mem = new MemoryFs(
    {
      [`${ROOT}/src/main.ts`]: "export const a = 1;",
      [`${ROOT}/docs/guide.md`]: "# guide",
      [`${ROOT}/README.md`]: "# demo",
    },
    ROOT,
  );
  setProjectFsForTests(
    wrapFs(mem, () => missing),
    ROOT,
  );
  initProjectTree(ROOT, "demo-repo");
});

afterEach(() => {
  cleanup();
  setProjectFsForTests(null);
  initProjectTree(null);
});

describe("unavailable project roots", () => {
  it("keeps cached listings and expanded folders when readDir(root) fails with notFound, then recovers", async () => {
    await loadDir(ROOT);
    await loadDir(`${ROOT}/src`);
    setExpanded(new Set([ROOT, `${ROOT}/src`]));
    expect(useProjectTree.getState().listings.has(`${ROOT}/src`)).toBe(true);

    missing = true;
    await reloadAll();

    const state = useProjectTree.getState();
    expect(state.unavailableRoots.has(ROOT)).toBe(true);
    expect(state.listings.get(ROOT)?.map((e) => e.name)).toEqual(["docs", "src", "README.md"]);
    expect(state.listings.get(`${ROOT}/src`)?.map((e) => e.name)).toEqual(["main.ts"]);
    expect(state.expanded.has(`${ROOT}/src`)).toBe(true);
    expect(isReadOnlyPath(`${ROOT}/src/main.ts`)).toBe(true);

    missing = false;
    mem.nodes.set(`${ROOT}/src/added.ts`, { kind: "file", size: 5 });
    await reloadUnavailableRoots();

    await vi.waitFor(() => {
      const recovered = useProjectTree.getState();
      expect(recovered.unavailableRoots.size).toBe(0);
      expect(recovered.listings.get(`${ROOT}/src`)?.map((e) => e.name)).toEqual(["added.ts", "main.ts"]);
    });
    expect(isReadOnlyPath(`${ROOT}/src/main.ts`)).toBe(false);
  });

  it("preserves cached listings on fsChanged root removal or child removals preceding root failure", async () => {
    await loadDir(ROOT);
    await loadDir(`${ROOT}/src`);
    await loadDir(`${ROOT}/docs`);

    // Case 1: fsChanged directly removes the root.
    missing = true;
    await applyFsChange({ created: [], modified: [], removed: [ROOT] });
    expect(useProjectTree.getState().unavailableRoots.has(ROOT)).toBe(true);
    expect(useProjectTree.getState().listings.has(`${ROOT}/src`)).toBe(true);

    // Recover and reload.
    missing = false;
    await reloadUnavailableRoots();
    expect(useProjectTree.getState().unavailableRoots.size).toBe(0);

    // Case 2: child folder removal arrives in the same batch that causes root reload to fail.
    missing = true;
    await applyFsChange({ created: [], modified: [], removed: [`${ROOT}/src`] });
    expect(useProjectTree.getState().unavailableRoots.has(ROOT)).toBe(true);
    expect(useProjectTree.getState().listings.has(`${ROOT}/src`)).toBe(true);

    // Case 3: normal subfolder deletion under a healthy root still drops that subfolder.
    missing = false;
    await reloadUnavailableRoots();
    mem.nodes.delete(`${ROOT}/docs/guide.md`);
    mem.nodes.delete(`${ROOT}/docs`);
    await applyFsChange({ created: [], modified: [], removed: [`${ROOT}/docs`] });
    expect(useProjectTree.getState().unavailableRoots.size).toBe(0);
    expect(useProjectTree.getState().listings.has(`${ROOT}/docs`)).toBe(false);
  });

  it("renders cached root and children greyed out in ProjectView while unavailable, and clears on recovery", async () => {
    const entries: FileEntry[] = [
      {
        name: "src",
        path: `${ROOT}/src`,
        kind: "dir",
        size: 0,
        mtimeMs: 0,
        hidden: false,
        ignored: false,
        excluded: false,
      },
      {
        name: "README.md",
        path: `${ROOT}/README.md`,
        kind: "file",
        size: 6,
        mtimeMs: 0,
        hidden: false,
        ignored: false,
        excluded: false,
      },
    ];
    useProjectTree.setState({
      listings: new Map<string, readonly FileEntry[]>([
        [ROOT, entries],
        [
          `${ROOT}/src`,
          [
            {
              name: "main.ts",
              path: `${ROOT}/src/main.ts`,
              kind: "file",
              size: 1,
              mtimeMs: 0,
              hidden: false,
              ignored: false,
              excluded: false,
            },
          ],
        ],
      ]),
      expanded: new Set([ROOT, `${ROOT}/src`]),
    });

    const { container } = render(<ProjectView />);
    await screen.findByText("README.md");

    act(() => {
      useProjectTree.setState({ unavailableRoots: new Set([ROOT]) });
    });

    const rootRow = container.querySelector(`[data-project-path="${ROOT}"]`);
    const fileRow = container.querySelector(`[data-project-path="${ROOT}/README.md"]`);
    const childRow = container.querySelector(`[data-project-path="${ROOT}/src/main.ts"]`);
    expect(rootRow?.getAttribute("data-unavailable")).toBe("true");
    expect(fileRow?.getAttribute("data-unavailable")).toBe("true");
    expect(childRow?.getAttribute("data-unavailable")).toBe("true");
    expect(rootRow?.textContent).toContain("unavailable");

    act(() => {
      useProjectTree.setState({ unavailableRoots: new Set() });
    });
    expect(rootRow?.getAttribute("data-unavailable")).toBeNull();
    expect(fileRow?.getAttribute("data-unavailable")).toBeNull();
  });

  it("loads project roots before children in reloadAll so delayed root failure preserves cached children", async () => {
    await loadDir(ROOT);
    await loadDir(`${ROOT}/src`);
    setExpanded(new Set([ROOT, `${ROOT}/src`]));

    const readOrder: string[] = [];
    setProjectFsForTests(
      {
        ...wrapFs(mem, () => missing),
        readDir: async (path) => {
          readOrder.push(path);
          if (path === ROOT) await new Promise((r) => setTimeout(r, 15));
          if (missing) throw new IpcError({ kind: "notFound", message: `missing: ${path}` });
          return mem.readDir(path);
        },
      },
      ROOT,
    );

    missing = true;
    await reloadAll();

    expect(readOrder).toEqual([ROOT]);
    expect(useProjectTree.getState().unavailableRoots.has(ROOT)).toBe(true);
    expect(useProjectTree.getState().listings.has(`${ROOT}/src`)).toBe(true);
    expect(useProjectTree.getState().expanded.has(`${ROOT}/src`)).toBe(true);
  });

  it("recovers unavailable root and reloads cached subdirectories when fsChanged reports created or modified", async () => {
    await loadDir(ROOT);
    await loadDir(`${ROOT}/src`);
    missing = true;
    await reloadAll();
    expect(useProjectTree.getState().unavailableRoots.has(ROOT)).toBe(true);

    missing = false;
    mem.nodes.set(`${ROOT}/src/recovered.ts`, { kind: "file", size: 8 });
    await applyFsChange({ created: [`${ROOT}/src/recovered.ts`], modified: [], removed: [] });

    await vi.waitFor(() => {
      const state = useProjectTree.getState();
      expect(state.unavailableRoots.size).toBe(0);
      expect(state.listings.get(`${ROOT}/src`)?.map((e) => e.name)).toEqual(["main.ts", "recovered.ts"]);
    });
  });

  it("restricts context menu to Copy Path/Reference and Reload from Disk for unavailable nodes", () => {
    useProjectTree.setState({ unavailableRoots: new Set([ROOT]) });
    const items = contextMenuItems([
      {
        key: `${ROOT}/README.md`,
        path: `${ROOT}/README.md`,
        chain: [`${ROOT}/README.md`],
        label: "README.md",
        dir: false,
        root: false,
        entry: null,
        ignored: false,
        excluded: false,
        symlink: false,
      },
    ]);
    expect(items.map((item) => ("id" in item ? item.id : item.kind))).toEqual(["copyPath", "separator", "reload"]);
  });
});
