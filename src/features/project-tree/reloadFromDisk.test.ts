import { afterEach, beforeEach, describe, expect, it } from "vitest";

const { MemoryFs, setProjectFsForTests } = await import("./fs");
const { currentModel, initProjectTree, loadDir, reloadProjectFromDisk } = await import("./store");
const { reloadFromDisk } = await import("./operations");

/** Records what Reload from Disk asks the backend to compare with the disk. */
class RefreshFs extends MemoryFs {
  refreshed: string[][] = [];
  override async refresh(paths: string[]) {
    this.refreshed.push(paths);
  }
}

describe("Reload from Disk", () => {
  let fs: RefreshFs;
  const node = (path: string) => currentModel().byKey.get(path)!;

  beforeEach(async () => {
    fs = new RefreshFs({ "/p/src/service/A.java": "class A {}", "/p/src/B.java": "class B {}" }, "/p");
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "proj");
    await loadDir("/p");
    await loadDir("/p/src");
  });

  afterEach(() => {
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  // A file created while the file watcher dropped its events reaches the language servers too.
  it("has the backend look for changes the file watcher missed below the selection", async () => {
    await reloadFromDisk([node("/p/src/service"), node("/p/src/B.java")]);
    expect(fs.refreshed).toEqual([["/p/src/service", "/p/src/B.java"]]);
  });

  it("covers the whole project from Reload Project Tree from Disk", async () => {
    await reloadProjectFromDisk();
    expect(fs.refreshed).toEqual([["/p"]]);
  });
});
