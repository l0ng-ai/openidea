import { beforeEach, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { resolveMenuItems, type MenuItem } from "@/ui";
import { contextMenuItems } from "./contextMenu";
import { nodeForPath, projectItemMenuItems } from "./itemMenu";

vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

const labels = (items: MenuItem[]) => resolveMenuItems(items).map((r) => (r.kind === "separator" ? "-" : r.label));

beforeEach(() => {
  useProject.setState({ project: { root: "/p", name: "p" } as never });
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
