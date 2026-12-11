import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileStatus } from "@/bindings";
import { registerActions } from "@/platform/actions";
import { resolveMenuItems } from "@/ui/Menu";
import type { ChangeNode } from "../changes";

const canOpen = vi.hoisted(() => vi.fn(() => true));

vi.mock("@/platform/fileManager", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/fileManager")>();
  return { ...real, canOpenWithSystemApp: canOpen };
});

const { nodeMenu } = await import("../CommitView");

const file = (
  rel: string,
  unstaged: FileStatus["unstaged"],
  staged: FileStatus["staged"] = null,
  dir = false,
): ChangeNode => {
  const f: FileStatus = {
    path: `/p/${rel}`,
    relPath: rel,
    staged,
    unstaged,
    renamedFrom: null,
    ...(dir ? { dir: true } : {}),
  };
  return { key: f.path, type: "file", label: rel, group: "changes", files: [f], path: f.path };
};

let dispose: () => void = () => {};
afterEach(() => {
  dispose();
  dispose = () => {};
  canOpen.mockReturnValue(true);
});

describe("Open in Associated Application in Local Changes menu", () => {
  it("places project.openWithAssociatedApp directly below Jump to Source with on-disk files", () => {
    const run = vi.fn();
    dispose = registerActions([
      { id: "project.openWithAssociatedApp", title: "Open in Associated Application", icon: "external-link", run },
    ]);

    const menu = nodeMenu(
      [file("docs/design.md", "modified"), file("gone.txt", "deleted"), file("notes.md", "untracked")],
      ["/p"],
    );
    const items = resolveMenuItems(menu);
    const jumpIdx = items.findIndex((i) => i.kind === "item" && i.label === "Jump to Source");
    expect(jumpIdx).toBeGreaterThanOrEqual(0);
    const next = items[jumpIdx + 1];
    expect(next).toMatchObject({
      kind: "item",
      label: "Open in Associated Application",
      disabled: false,
    });
    if (next?.kind === "item") next.run?.();
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ arg: ["/p/docs/design.md", "/p/notes.md"] }));
  });

  it("disables the item when only deleted files or directories are selected", () => {
    dispose = registerActions([
      {
        id: "project.openWithAssociatedApp",
        title: "Open in Associated Application",
        icon: "external-link",
        run: vi.fn(),
      },
    ]);

    const deletedMenu = resolveMenuItems(nodeMenu([file("gone.txt", "deleted")], ["/p"]));
    expect(deletedMenu.find((i) => i.kind === "item" && i.label === "Open in Associated Application")).toMatchObject({
      disabled: true,
    });

    const dirMenu = resolveMenuItems(nodeMenu([file("submodule", "untracked", null, true)], ["/p"]));
    expect(dirMenu.find((i) => i.kind === "item" && i.label === "Open in Associated Application")).toMatchObject({
      disabled: true,
    });
  });

  it("omits the item when the window cannot launch local system apps", () => {
    canOpen.mockReturnValue(false);
    const menu = nodeMenu([file("docs/design.md", "modified")], ["/p"]);
    expect(menu.some((i) => i.kind === "action" && i.action === "project.openWithAssociatedApp")).toBe(false);
  });

  it("also offers the item below Jump to Source for ignored files on disk", () => {
    dispose = registerActions([
      {
        id: "project.openWithAssociatedApp",
        title: "Open in Associated Application",
        icon: "external-link",
        run: vi.fn(),
      },
    ]);
    const ignoredFile = { ...file("build/report.html", "ignored"), group: "ignored" as const };
    const items = resolveMenuItems(nodeMenu([ignoredFile], ["/p"]));
    const jumpIdx = items.findIndex((i) => i.kind === "item" && i.label === "Jump to Source");
    expect(jumpIdx).toBeGreaterThanOrEqual(0);
    expect(items[jumpIdx + 1]).toMatchObject({
      kind: "item",
      label: "Open in Associated Application",
      disabled: false,
    });
  });
});
