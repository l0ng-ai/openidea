import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RecentProject } from "@/platform/ipc";

const mocks = vi.hoisted(() => ({
  loadRecent: vi.fn(async () => {}),
  openRecent: vi.fn(async () => true),
}));

vi.mock("./recent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./recent")>();
  return { ...actual, ...mocks };
});

const { openFilter, projectsRunAnything } = await import("./runAnything");
const { useRecent } = await import("./recent");

const project = (name: string, path: string, branch: string | null = null): RecentProject => ({
  name,
  path,
  branch,
  openedAtMs: null,
});

const alpha = project("alpha", "/Users/me/repo/alpha", "main");
const beta = project("beta", "/Users/me/repo/beta");

beforeEach(() => {
  mocks.loadRecent.mockClear();
  mocks.openRecent.mockClear();
  useRecent.setState({
    projects: [alpha, beta],
    groups: [],
    loaded: true,
    home: "/Users/me",
    version: null,
    opening: null,
  });
});

describe("Run Anything open", () => {
  it("recognizes open and leaves other commands to their providers or the shell", () => {
    expect(openFilter("open")).toBe("");
    expect(openFilter("open alpha")).toBe("alpha");
    expect(openFilter("OPEN alpha")).toBe("alpha");
    expect(openFilter("openProject")).toBeNull();
    expect(openFilter("mvn -v")).toBeNull();
    expect(projectsRunAnything.items("openProject")).toEqual([]);
  });

  it("lists recent projects and filters by name or path", () => {
    expect(projectsRunAnything.items("open").map((item) => item.label)).toEqual(["alpha", "beta"]);
    expect(projectsRunAnything.items("open beta").map((item) => item.label)).toEqual(["beta"]);
    expect(projectsRunAnything.items("open repo").map((item) => item.label)).toEqual(["alpha", "beta"]);
  });

  it("opens a project with the new-window policy and keeps it out of command history", () => {
    const [item] = projectsRunAnything.items("open alpha");
    expect(item).toMatchObject({
      detail: "~/repo/alpha · main",
      icon: "folder",
      completion: "open alpha",
      addToHistory: false,
    });
    item!.run();
    expect(mocks.openRecent).toHaveBeenCalledWith(alpha, "new");
  });

  it("loads recent projects when Run Anything opens", () => {
    useRecent.setState({ loaded: false });
    const off = projectsRunAnything.subscribe!(() => {});
    expect(mocks.loadRecent).toHaveBeenCalledOnce();
    off();
  });
});
