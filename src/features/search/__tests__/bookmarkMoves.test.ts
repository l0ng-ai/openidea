import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdeError } from "@/platform/ipc";

const disk = vi.hoisted(() => ({
  gone: new Set<string>(),
  dirs: new Set<string>(),
  asked: [] as string[],
  errors: new Map<string, IdeError["kind"]>(),
  replies: new Map<string, Promise<void>>(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  const fsEntryKind = async (path: string) => {
    disk.asked.push(path);
    await disk.replies.get(path);
    const kind = disk.errors.get(path) ?? (disk.gone.has(path) ? "notFound" : null);
    return kind
      ? { status: "error" as const, error: { kind, message: path } as IdeError }
      : { status: "ok" as const, data: disk.dirs.has(path) ? ("dir" as const) : ("file" as const) };
  };
  return { ...real, commands: { ...real.commands, fsEntryKind }, isTauri: () => true };
});

import { _provideOpenEditorPaths } from "@/editor/api";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { notifyFileOperation, notifyFilesMoved, trackFileMove } from "@/platform/fileOps";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { isSameOrInside } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { activate } from "../index";
import {
  checkBookmarkFiles,
  loadBookmarks,
  openBookmark,
  updateBookmarkData,
  useBookmarks,
  type BookmarkData,
} from "../bookmarks/store";

const root = "C:/project";
const bookmark = {
  path: `${root}/docs/nested/notes.txt`,
  line: 2,
  text: "review this line",
  mnemonic: "7",
  description: "Review",
  list: "work",
  created: 3,
};
const folder = { path: `${root}/docs`, dir: true, list: "work", created: 1 };
const file = { path: bookmark.path, dir: false, list: "work", created: 2 };
const neighbor = { path: `${root}/docs-other`, dir: true, list: "work", created: 4 };
const initial: BookmarkData = {
  items: [bookmark],
  paths: [folder, file, neighbor],
  lists: [{ id: "work", name: "Work" }],
  defaultList: "work",
};

disk.dirs.add(folder.path).add(neighbor.path).add(`${root}/archive`).add(`${root}/attic`);

function removePaths(...removed: string[]) {
  for (const path of removed) disk.gone.add(path);
  emitLocalIdeEvent({ type: "fsChanged", removed, created: [], modified: [] });
}

function createPaths(...created: string[]) {
  for (const path of disk.gone) if (created.some((dir) => isSameOrInside(path, dir))) disk.gone.delete(path);
  emitLocalIdeEvent({ type: "fsChanged", removed: [], created, modified: [] });
}

/** Lets the disk checks finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
let stored: BookmarkData;
/** What a restart would read. */
const loadStored = () => {
  const read = (key: string) => JSON.parse(localStorage.getItem(`openidea.${key}.v1:${root}`)!);
  stored = { ...read("bookmarkLists"), items: read("bookmarks") };
};
const missing = () => [...useBookmarks.getState().missing].sort();

describe("bookmarks during file refactoring", () => {
  let dispose: (() => void) | void;

  beforeEach(() => {
    localStorage.clear();
    disk.gone.clear();
    disk.replies.clear();
    disk.errors.clear();
    useProject.setState({ project: { root } as never });
    dispose = activate();
    updateBookmarkData(() => initial);
  });

  afterEach(() => {
    dispose?.();
    useProject.setState({ project: null });
    loadBookmarks(null);
  });

  it("retargets a file bookmark and its mnemonic line bookmark", async () => {
    const to = `${root}/docs/nested/renamed.txt`;
    await notifyFilesMoved([{ from: file.path, to }]);
    removePaths(file.path);
    expect(useBookmarks.getState().items).toEqual([{ ...bookmark, path: to }]);
    expect(useBookmarks.getState().paths).toContainEqual({ ...file, path: to });
  });

  it("retargets a folder and its descendants and keeps the mapping through undo", async () => {
    const to = `${root}/archive`;
    const movedFile = `${to}/nested/notes.txt`;
    await notifyFilesMoved([{ from: folder.path, to }]);
    removePaths(folder.path, file.path);
    loadBookmarks(root);
    expect(useBookmarks.getState().items).toEqual([{ ...bookmark, path: movedFile }]);
    expect(useBookmarks.getState().paths).toEqual([{ ...folder, path: to }, { ...file, path: movedFile }, neighbor]);

    await notifyFilesMoved([{ from: to, to: folder.path }]);
    removePaths(to);
    expect(useBookmarks.getState().items).toEqual(initial.items);
    expect(useBookmarks.getState().paths).toEqual(expect.arrayContaining(initial.paths));
  });

  it("moves the bookmarks when the watcher reports the removal before the move's result", async () => {
    const to = `${root}/docs/nested/renamed.txt`;
    await trackFileMove(root, async () => {
      removePaths(file.path);
      await settle();
      await notifyFilesMoved([{ from: file.path, to }]);
    });
    await settle();
    expect(useBookmarks.getState().items).toEqual([{ ...bookmark, path: to }]);
    expect(useBookmarks.getState().paths).toEqual([folder, neighbor, { ...file, path: to }]);
    expect(missing()).toEqual([]);
  });

  it("moves the bookmarks when a lookup from before the move is answered during it", async () => {
    const to = `${root}/docs/nested/renamed.txt`;
    const reply = deferred<void>();
    disk.replies.set(file.path, reply.promise);
    void checkBookmarkFiles();
    await trackFileMove(root, async () => {
      disk.gone.add(file.path);
      reply.resolve();
      await settle();
      await notifyFilesMoved([{ from: file.path, to }]);
    });
    await settle();
    expect(useBookmarks.getState().items).toEqual([{ ...bookmark, path: to }]);
    expect(missing()).toEqual([]);
  });

  it("follows two folder renames in a row while the disk does not answer", async () => {
    disk.replies.set(`${root}/archive/nested/notes.txt`, new Promise(() => {}));
    void notifyFilesMoved([{ from: folder.path, to: `${root}/archive` }]);
    await notifyFilesMoved([{ from: `${root}/archive`, to: `${root}/attic` }]);
    await settle();
    expect(useBookmarks.getState().items[0]!.path).toBe(`${root}/attic/nested/notes.txt`);
    expect(missing()).toEqual([]);
  });

  it("leaves the bookmarks of a missing file at its path when its folder is renamed", async () => {
    removePaths(file.path);
    await settle();
    const to = `${root}/archive`;
    await notifyFilesMoved([{ from: folder.path, to }]);
    await settle();
    expect(useBookmarks.getState().items).toEqual([bookmark]);
    expect(useBookmarks.getState().paths).toEqual([{ ...folder, path: to }, neighbor, file]);
    expect(missing()).toEqual([file.path]);
    await notifyFilesMoved([{ from: to, to: folder.path }]);
    expect(useBookmarks.getState()).toMatchObject({ items: [bookmark], paths: [folder, neighbor, file] });
  });

  it.each([[["attic", "archive"]], [["archive"]]])(
    "loses no bookmark where a rename puts two at one place, nor on Undo (missing in %j)",
    async (gone) => {
      const marks = ["attic", "archive"].map((dir, i) => {
        const path = `${root}/${dir}/a.ts`;
        return { line: { ...bookmark, path, mnemonic: String(i), created: i }, file: { ...file, path, created: i } };
      });
      const all = {
        items: expect.arrayContaining(marks.map((m) => m.line)),
        paths: expect.arrayContaining(marks.map((m) => m.file)),
      };
      updateBookmarkData((d) => ({ ...d, items: marks.map((m) => m.line), paths: marks.map((m) => m.file) }));
      removePaths(...gone.map((dir) => `${root}/${dir}/a.ts`));
      await settle();
      await notifyFilesMoved([{ from: `${root}/attic`, to: `${root}/archive` }]);
      if (!gone.includes("attic")) createPaths(`${root}/archive`);
      await settle();
      loadStored();
      expect(stored.items.map((b) => b.mnemonic).sort()).toEqual(["0", "1"]);
      expect(stored.paths).toHaveLength(2);
      await notifyFilesMoved([{ from: `${root}/archive`, to: `${root}/attic` }]);
      loadStored();
      expect(stored).toMatchObject(all);
    },
  );

  it("keeps both bookmarks where the target path still has one", async () => {
    const from = `${root}/docs/nested/other.txt`;
    const other = { ...bookmark, path: from, mnemonic: "8", created: 5 };
    const kept = { ...bookmark, line: 9, mnemonic: "9", created: 6 };
    const moved = { ...file, path: from, created: 7 };
    updateBookmarkData((d) => ({ ...d, items: [bookmark, kept, other], paths: [file, moved] }));
    await notifyFilesMoved([{ from, to: file.path }]);
    expect(useBookmarks.getState().items).toEqual([bookmark, { ...other, path: file.path }, kept]);
    expect(useBookmarks.getState().paths).toEqual([file, { ...moved, path: file.path }]);
  });
});

describe("bookmarks of files that are not on disk", () => {
  const openFile = vi.fn(async () => {});
  const here = { ...bookmark, path: `${root}/z.txt`, mnemonic: "8", created: 9 };
  let dispose: (() => void) | void;

  beforeEach(() => {
    localStorage.clear();
    disk.gone.clear();
    disk.replies.clear();
    disk.errors.clear();
    openFile.mockClear();
    provideEditorService({ openFile } as unknown as EditorService);
    setContext("projectOpen", true);
    useProject.setState({ project: { root } as never });
    dispose = activate();
    updateBookmarkData(() => ({ ...initial, items: [bookmark, here] }));
  });

  afterEach(() => {
    dispose?.();
    useProject.setState({ project: null });
    loadBookmarks(null);
  });

  const restart = () => {
    dispose?.();
    loadBookmarks(null);
    dispose = activate();
  };

  it("keeps them through a restart and restores them when the files return", async () => {
    const saved = { items: [bookmark, here], paths: expect.arrayContaining(initial.paths) };
    removePaths(folder.path, file.path);
    await settle();
    restart();
    await settle();
    expect(useBookmarks.getState()).toMatchObject(saved);
    expect(missing()).toEqual([`${folder.path}/`, file.path]);
    createPaths(folder.path);
    await settle();
    expect(useBookmarks.getState()).toMatchObject(saved);
    expect(missing()).toEqual([]);
    await executeAction("navigate.gotoBookmark7");
    expect(openFile).toHaveBeenCalledExactlyOnceWith(
      file.path,
      expect.objectContaining({ selection: expect.objectContaining({ line: 2 }) }),
    );
  });

  it("notices a file deleted in the IDE where the disk is not watched", async () => {
    disk.gone.add(file.path);
    notifyFileOperation({ kind: "deleted", paths: [file.path] });
    await settle();
    expect(useBookmarks.getState().items).toEqual([bookmark, here]);
    expect(missing()).toEqual([file.path]);
  });

  it("notices files that change in excluded folders", async () => {
    disk.gone.add(file.path);
    emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: [folder.path] });
    await settle();
    expect(missing()).toEqual([file.path]);
  });

  it("counts a file replaced by a folder as missing", async () => {
    disk.dirs.add(file.path);
    emitLocalIdeEvent({ type: "fsChanged", removed: [], created: [], modified: [file.path] });
    await settle();
    expect(missing()).toEqual([file.path]);
    disk.dirs.delete(file.path);
  });

  it.each([true, false])(
    "looks up a file bookmarked again after its bookmarks were removed (gone: %s)",
    async (gone) => {
      removePaths(file.path);
      await settle();
      updateBookmarkData((d) => ({ ...d, items: [here], paths: [folder] }));
      if (!gone) disk.gone.clear();
      updateBookmarkData((d) => ({ ...d, items: [bookmark, here] }));
      await settle();
      expect(missing()).toEqual(gone ? [file.path] : []);
    },
  );

  it("keeps a bookmark's state when the disk gives no answer, and greys it out below a file", async () => {
    removePaths(file.path);
    await settle();
    disk.errors.set(file.path, "permissionDenied");
    await checkBookmarkFiles();
    expect(missing()).toEqual([file.path]);
    disk.gone.clear();
    disk.errors.set(file.path, "invalidInput").set(here.path, "permissionDenied");
    await checkBookmarkFiles();
    expect(missing()).toEqual([file.path]);
  });

  it("asks nothing while a project is opening, and asks again when that ends", async () => {
    await settle();
    disk.asked.length = 0;
    removePaths(file.path);
    await settle();
    expect(missing()).toEqual([file.path]);
    disk.gone.clear();
    disk.asked.length = 0;
    useProject.setState({ opening: true });
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(disk.asked).toEqual([]);
    await executeAction("navigate.gotoBookmark7");
    expect(openFile).not.toHaveBeenCalled();
    useProject.setState({ opening: false });
    await settle();
    expect(missing()).toEqual([]);
  });

  it.each(["navigate.nextBookmark", "navigate.gotoBookmark7"])(
    "%s waits for the first answer about a file instead of opening a missing one",
    async (action) => {
      disk.gone.add(file.path);
      const reply = deferred<void>();
      disk.replies.set(file.path, reply.promise);
      restart();
      const run = executeAction(action);
      await settle();
      expect(openFile).not.toHaveBeenCalled();
      reply.resolve();
      await run;
      await settle();
      expect(openFile.mock.calls.map((c: unknown[]) => c[0])).toEqual(
        action === "navigate.nextBookmark" ? [here.path] : [],
      );
    },
  );

  it.each(["navigate.nextBookmark", "navigate.gotoBookmark7"])(
    "%s opens nothing in another project",
    async (action) => {
      const reply = deferred<void>();
      disk.replies.set(file.path, reply.promise);
      restart();
      void executeAction(action);
      useProject.setState({ project: { root: "C:/other" } as never });
      reply.resolve();
      await settle();
      expect(openFile).not.toHaveBeenCalled();
    },
  );

  it("does not open a missing folder because a file with its path has a tab", async () => {
    removePaths(folder.path);
    await settle();
    _provideOpenEditorPaths(() => [folder.path]);
    const open = vi.fn();
    await openBookmark(folder, open);
    _provideOpenEditorPaths(() => []);
    expect(open).not.toHaveBeenCalled();
  });

  it("drops the result of a check when the project changes", async () => {
    const reply = deferred<void>();
    disk.replies.set(file.path, reply.promise);
    removePaths(file.path);
    await settle();
    useProject.setState({ project: { root: "C:/other" } as never });
    await settle();
    reply.resolve();
    await settle();
    expect(missing()).toEqual([]);
  });

  it.each(["navigate.nextBookmark", "navigate.prevBookmark"])("%s skips them", async (action) => {
    const [gone, there] = action === "navigate.nextBookmark" ? [bookmark, here] : [here, bookmark];
    removePaths(gone.path);
    await settle();
    await executeAction(action);
    expect(openFile).toHaveBeenCalledExactlyOnceWith(there.path, expect.anything());
  });

  it("Next Bookmark skips one whose line is gone; its shortcut opens the file", async () => {
    updateBookmarkData((d) => ({ ...d, items: d.items.map((b) => (b.mnemonic === "7" ? { ...b, lost: true } : b)) }));
    await settle();
    await executeAction("navigate.nextBookmark");
    expect(openFile).toHaveBeenCalledExactlyOnceWith(here.path, expect.anything());
    openFile.mockClear();
    await executeAction("navigate.gotoBookmark7");
    expect(openFile).toHaveBeenCalledExactlyOnceWith(file.path, expect.anything());
  });

  it("opens nothing when every bookmark is missing", async () => {
    removePaths(file.path, here.path);
    await settle();
    for (const action of ["navigate.nextBookmark", "navigate.prevBookmark", "navigate.gotoBookmark7"])
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await executeAction(action);
    expect(openFile).not.toHaveBeenCalled();
  });

  it("opens a missing file that still has a tab, but not from Next Bookmark", async () => {
    removePaths(file.path);
    await settle();
    _provideOpenEditorPaths(() => [file.path]);
    await executeAction("navigate.gotoBookmark7");
    expect(openFile).toHaveBeenCalledExactlyOnceWith(file.path, expect.anything());
    openFile.mockClear();
    await executeAction("navigate.nextBookmark");
    _provideOpenEditorPaths(() => []);
    expect(openFile).toHaveBeenCalledExactlyOnceWith(here.path, expect.anything());
  });

  it("does not wait for another file's answer, and asks only about changed files", async () => {
    await settle();
    disk.asked.length = 0;
    disk.replies.set(here.path, new Promise(() => {}));
    void checkBookmarkFiles();
    removePaths(file.path);
    await settle();
    expect(missing()).toEqual([file.path]);
    disk.asked.length = 0;
    emitLocalIdeEvent({ type: "fsChanged", removed: [], created: [], modified: [file.path] });
    await settle();
    expect(disk.asked).toEqual([file.path]);
  });

  it("asks again when another host's project has the same path", async () => {
    removePaths(file.path);
    await settle();
    disk.gone.clear();
    useProject.setState({ project: { root } as never });
    await settle();
    expect(missing()).toEqual([]);
  });

  it.each(["jar", "tgz"])("follows the archive of a bookmarked entry (.%s)", async (ext) => {
    const archive = `${root}/lib.${ext}`;
    const entry = { ...bookmark, path: `${archive}!/conf/values.yaml` };
    updateBookmarkData((d) => ({ ...d, items: [entry], paths: [] }));
    disk.gone.add(entry.path);
    await checkBookmarkFiles();
    expect(missing()).toEqual([]);
    removePaths(archive);
    await settle();
    expect(missing()).toEqual([entry.path]);
    createPaths(archive);
    await settle();
    expect(missing()).toEqual([]);
  });

  it("counts an archive replaced by a folder as missing", async () => {
    const archive = `${root}/lib.zip`;
    updateBookmarkData((d) => ({ ...d, items: [{ ...bookmark, path: `${archive}!/a.txt` }], paths: [] }));
    disk.dirs.add(archive);
    await checkBookmarkFiles();
    disk.dirs.delete(archive);
    expect(missing()).toEqual([`${archive}!/a.txt`]);
  });

  it("opens a greyed out file that is back without an event", async () => {
    removePaths(file.path);
    await settle();
    disk.gone.clear();
    await executeAction("navigate.gotoBookmark7");
    await settle();
    expect(openFile).toHaveBeenCalledExactlyOnceWith(file.path, expect.anything());
  });

  it("looks at files that change without an event when the window gets the focus", async () => {
    const outside = { ...bookmark, path: "C:/notes.txt" };
    updateBookmarkData((d) => ({ ...d, items: [here, outside] }));
    await settle();
    disk.asked.length = 0;
    disk.gone.add(outside.path);
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(disk.asked).toEqual([outside.path]);
    expect(missing()).toEqual([outside.path]);
    disk.gone.clear();
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(missing()).toEqual([]);
  });
});
