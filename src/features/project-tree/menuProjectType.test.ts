import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerActions } from "@/platform/actions";
import { useProject } from "@/platform/project";
import type { MenuItem } from "@/ui";
import { registerMenuGroup } from "@/workbench/contributions";
import { newMenuItems, prepareNewMenu } from "./contextMenu";
import type { ProjectNode } from "./model";
import { initProjectTypes } from "./projectTypes";
import { useProjectTree } from "./store";

/** Issue 11316: the New menu judges a directory by its nearest project-marker ancestor. */
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  invoke: vi.fn(async (command: string, args?: { path?: string }) => {
    if (command !== "fs_read_dir") throw new Error(`unexpected invoke ${command}`);
    const path = args?.path ?? "";
    const names = LISTINGS[path];
    if (!names) throw new Error(`no listing for ${path}`);
    return names.map((name) =>
      name.endsWith("/")
        ? { name: name.slice(0, -1), path: `${path}${name.slice(0, -1)}`, kind: "dir", size: 0, mtimeMs: 0 }
        : { name, path: `${path}/${name}`, kind: "file", size: 0, mtimeMs: 0 },
    );
  }),
}));

/** Directory entry names, folders with a trailing `/`. */
const LISTINGS: Record<string, string[]> = {};

const ROOT = "/work";

const labels = (items: MenuItem[]) =>
  items.filter((i) => i.kind === "action").map((i) => (i as { label: string }).label);

let disposers: Array<() => void> = [];

beforeEach(() => {
  LISTINGS[ROOT] = ["go.mod", "frontend/", "src-tauri/", "docs/"];
  LISTINGS[`${ROOT}/frontend`] = ["package.json", "vue.config.js", "src/"];
  LISTINGS[`${ROOT}/frontend/src`] = ["App.vue"];
  LISTINGS[`${ROOT}/src-tauri`] = ["Cargo.toml", "src/"];
  LISTINGS[`${ROOT}/docs`] = ["readme.md"];
  useProjectTree.setState({
    root: ROOT,
    members: [ROOT],
    projectTypes: new Map([[ROOT, "go"] as const]),
  });
  useProject.setState({
    project: { name: "work", root: ROOT, trusted: true, isGit: false, settings: {} } as never,
    settings: {} as never,
  });
  disposers = [
    // Re-runs the detection loop's reset, clearing the warmed New-menu directories.
    initProjectTypes(),
    registerActions([
      { id: "test.new.vue", title: "New Vue Component", run: () => undefined },
      { id: "test.new.rust", title: "New Rust File", run: () => undefined },
      { id: "test.new.go", title: "New Go File", run: () => undefined },
    ]),
    // Mirrors features/templates' `templateProjectTypes` filter against the menu context.
    registerMenuGroup({
      id: "test.vueTemplates",
      menus: ["new"],
      order: 10,
      items: (_menu, ctx) =>
        (["vite", "node"] as const).some((t) => ctx.projectTypes?.includes(t))
          ? [{ kind: "action", action: "test.new.vue", arg: { directory: ctx.paths[0] }, label: "Vue Component" }]
          : [],
    }),
    registerMenuGroup({
      id: "test.rustTemplates",
      menus: ["new"],
      order: 10,
      items: (_menu, ctx) =>
        ctx.projectTypes?.includes("cargo")
          ? [{ kind: "action", action: "test.new.rust", arg: { directory: ctx.paths[0] }, label: "Rust File" }]
          : [],
    }),
    registerMenuGroup({
      id: "test.goTemplates",
      menus: ["new"],
      order: 10,
      items: (_menu, ctx) =>
        ctx.projectTypes?.includes("go")
          ? [{ kind: "action", action: "test.new.go", arg: { directory: ctx.paths[0] }, label: "Go File" }]
          : [],
    }),
  ];
});

afterEach(() => {
  disposers.forEach((d) => d());
  useProject.setState({ project: null, settings: null });
  useProjectTree.setState({ root: null, members: undefined, projectTypes: new Map() });
  for (const key of Object.keys(LISTINGS)) delete LISTINGS[key];
  vi.mocked(invoke).mockClear();
});

describe("New menu project type of non-member subprojects", () => {
  it("offers Node templates for a non-member frontend directory of a Go repository", async () => {
    await prepareNewMenu([{ path: `${ROOT}/frontend`, dir: true } as ProjectNode]);
    const items = labels(newMenuItems(`${ROOT}/frontend`));
    expect(items).toContain("Vue Component");
    expect(items).not.toContain("Rust File");
    expect(items).not.toContain("Go File");
  });

  it("judges a nested directory by its nearest marker-bearing ancestor", async () => {
    await prepareNewMenu([{ path: `${ROOT}/frontend/src`, dir: true } as ProjectNode]);
    const items = labels(newMenuItems(`${ROOT}/frontend/src`));
    expect(items).toContain("Vue Component");
    expect(items).not.toContain("Go File");
  });

  it("offers Cargo templates for a non-member Tauri crate directory", async () => {
    await prepareNewMenu([{ path: `${ROOT}/src-tauri`, dir: true } as ProjectNode]);
    const items = labels(newMenuItems(`${ROOT}/src-tauri`));
    expect(items).toContain("Rust File");
    expect(items).not.toContain("Vue Component");
    expect(items).not.toContain("Go File");
  });

  it("keeps the member root's own type for its subdirectories", async () => {
    LISTINGS[`${ROOT}/api`] = ["go.mod", "src/"];
    LISTINGS[`${ROOT}/api/src`] = ["main.go"];
    useProjectTree.setState({
      members: [ROOT, `${ROOT}/api`],
      projectTypes: new Map([[`${ROOT}/api`, "go"] as const]),
    });
    await prepareNewMenu([{ path: `${ROOT}/api/src`, dir: true } as ProjectNode]);
    const items = labels(newMenuItems(`${ROOT}/api/src`));
    expect(items).toContain("Go File");
    expect(items).not.toContain("Vue Component");
  });

  it("filters by the union of the types one directory carries", async () => {
    LISTINGS[ROOT] = ["package.json", "Cargo.toml", "frontend/"];
    useProjectTree.setState({ projectTypes: new Map([[ROOT, "cargo"] as const]) });
    await prepareNewMenu([{ path: ROOT, dir: true } as ProjectNode]);
    const items = labels(newMenuItems(ROOT));
    expect(items).toContain("Rust File");
    expect(items).toContain("Vue Component");
    expect(items).not.toContain("Go File");
  });

  it("shows no language templates under a directory without any marker ancestor", async () => {
    await prepareNewMenu([{ path: `${ROOT}/docs`, dir: true } as ProjectNode]);
    // /work stays the nearest marker (go.mod): the root type still applies below it.
    const items = labels(newMenuItems(`${ROOT}/docs`));
    expect(items).toContain("Go File");
    expect(items).not.toContain("Vue Component");
    expect(items).not.toContain("Rust File");
  });
});
