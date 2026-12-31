import { afterEach, beforeEach, expect, it } from "vitest";
import { useProject } from "@/platform/project";
import { resolveMenuItems, type MenuItem } from "@/ui";
import { registerMenuGroup, type MenuGroupContext } from "@/workbench/contributions";
import { setOsClipboardForTests } from "./clipboard";
import { contextMenuItems } from "./contextMenu";
import { MemoryFs, setProjectFsForTests } from "./fs";
import { nodeForPath, projectItemMenuItems } from "./itemMenu";
import { initProjectTree, loadDir, setSelection, useProjectTree } from "./store";

const labels = (items: MenuItem[]) => resolveMenuItems(items).map((r) => (r.kind === "separator" ? "-" : r.label));

beforeEach(() => {
  useProject.setState({ project: { root: "/p", name: "p" } as never });
});

afterEach(() => {
  setOsClipboardForTests(null);
  setProjectFsForTests(null);
  initProjectTree(null);
});

// #9067: the navigation bar's right-click on a folder or file shows its Project view menu.
it("builds the Project view's menu for a path the tree hasn't loaded", async () => {
  const dir = nodeForPath("/p/src/app", true);
  expect(dir).toMatchObject({ key: "/p/src/app", path: "/p/src/app", label: "app", dir: true, root: false });
  expect(nodeForPath("/p", true).root).toBe(true);

  const at = { x: 10, y: 20 };
  const menu = await projectItemMenuItems("/p/src/app", true, at);
  expect(labels(menu)).toEqual(labels(contextMenuItems([dir], at, { outsideTree: true })));
  expect(labels(menu)).toContain("New");
});

it("hands contributions the context their navigation bar menu was prepared with", async () => {
  const prepared = new WeakSet<MenuGroupContext>();
  const off = registerMenuGroup({
    id: "test.prepared",
    menus: ["projectView"],
    prepare: async (_menu, ctx) => void prepared.add(ctx),
    items: (_menu, ctx) => (prepared.has(ctx) ? [{ label: "Prepared", run: () => undefined }] : []),
  });
  try {
    expect(labels(await projectItemMenuItems("/p/src/app", true, { x: 0, y: 0 }))).toContain("Prepared");
  } finally {
    off();
  }
});

// #14430: the navigation bar's Cut/Copy must act on the right-clicked item, not the tree selection.
it.each([
  ["Cut", true],
  ["Copy", false],
])("uses the right-clicked path for %s in the navigation bar menu", async (label, cut) => {
  const fs = new MemoryFs({ "/p/xxb/GGG": "ggg", "/p/xxb/HHH": "hhh" }, "/p");
  setProjectFsForTests(fs, "/p");
  setOsClipboardForTests({ setFiles: async () => true });
  initProjectTree("/p", "p");
  await loadDir("/p");
  await loadDir("/p/xxb");
  setSelection(new Set(["/p/xxb/GGG"]), "/p/xxb/GGG");

  const menu = await projectItemMenuItems("/p/xxb/HHH", false, { x: 10, y: 20 });
  const item = resolveMenuItems(menu).find((r) => r.kind === "item" && r.label === label);
  expect(item?.run).toBeTypeOf("function");
  item?.run?.();

  expect(useProjectTree.getState().clipboard).toEqual(expect.objectContaining({ paths: ["/p/xxb/HHH"], cut }));
});
