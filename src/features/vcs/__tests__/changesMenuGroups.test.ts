import { afterEach, expect, it, vi } from "vitest";
import type { FileStatus } from "@/bindings";
import type { MenuItem } from "@/ui";
import { registerMenuGroup } from "@/workbench/contributions";
import type { ChangeNode } from "../changes";
import type { LogChange } from "../logChanges";

const { listMenu, nodeMenu } = await import("../CommitView");
const { changesMenu } = await import("../log/CommitDetails");

const logChange = (rel: string, after: string | null): LogChange => ({
  repo: "/p",
  path: rel,
  oldPath: null,
  kind: after === null ? "deleted" : "modified",
  before: after === null ? "b" : "a",
  after,
  statsFrom: "a",
  statsTo: "b",
  diff: {} as LogChange["diff"],
});

const file = (rel: string, unstaged: FileStatus["unstaged"], staged: FileStatus["staged"] = null): ChangeNode => {
  const f: FileStatus = { path: `/p/${rel}`, relPath: rel, staged, unstaged, renamedFrom: null };
  return { key: f.path, type: "file", label: rel, group: "changes", files: [f], path: f.path };
};

let dispose: () => void = () => {};
afterEach(() => dispose());

it("adds other features' groups for the changed files still on disk", () => {
  const items = vi.fn((_menu: string, { paths }: { paths: string[] }): MenuItem[] =>
    paths.length ? [{ id: "deployment", label: "Deployment", submenu: [] }] : [],
  );
  dispose = registerMenuGroup({ id: "deployment", menus: ["changes"], items });
  const labels = (menu: MenuItem[]) => menu.flatMap((i) => (i.kind !== "separator" && "label" in i ? [i.label] : []));

  const menu = nodeMenu([file("a.txt", "modified"), file("gone.txt", "deleted"), file("new.txt", "untracked")], ["/p"]);
  expect(items).toHaveBeenLastCalledWith("changes", { paths: ["/p/a.txt", "/p/new.txt"] });
  expect(labels(menu)).toContain("Deployment");

  expect(labels(nodeMenu([file("gone.txt", "deleted")], ["/p"]))).not.toContain("Deployment");
});

it("adds them to a change list's header for all its files still on disk", () => {
  const items = vi.fn((_menu: string, { paths }: { paths: string[] }): MenuItem[] =>
    paths.length ? [{ id: "deployment", label: "Deployment", submenu: [] }] : [],
  );
  dispose = registerMenuGroup({ id: "deployment", menus: ["changes"], items });
  const files = [file("a.txt", "modified"), file("gone.txt", "deleted"), file("dir/b.txt", "modified")].flatMap(
    (n) => n.files,
  );

  const offered = (menu: MenuItem[]) => menu.some((i) => "label" in i && i.label === "Deployment");
  expect(offered(listMenu("default", true, files))).toBe(true);
  expect(items).toHaveBeenLastCalledWith("changes", { paths: ["/p/a.txt", "/p/dir/b.txt"] });
  expect(offered(listMenu("default", true, []))).toBe(false);
});

it("offers Git Log file actions the files still present after the change", () => {
  const items = vi.fn((_menu: string, { paths }: { paths: string[] }): MenuItem[] =>
    paths.length ? [{ kind: "action", action: "test.export", arg: paths }] : [],
  );
  dispose = registerMenuGroup({ id: "exporter", menus: ["gitLogChanges"], items });
  const menu = changesMenu([logChange("src/A.java", "b"), logChange("gone.txt", null), logChange("src/A.java", "b")]);
  expect(items).toHaveBeenLastCalledWith("gitLogChanges", {
    paths: ["/p/src/A.java"],
    revisions: [
      { path: "/p/src/A.java", revision: "b" },
      { path: "/p/gone.txt", revision: null },
    ],
  });
  expect(menu.find((i) => i.kind === "action" && i.action === "test.export")).toMatchObject({
    arg: ["/p/src/A.java"],
  });
  const deletedOnly = changesMenu([logChange("gone.txt", null)]);
  expect(deletedOnly.some((i) => i.kind === "action" && i.action === "test.export")).toBe(false);
});
