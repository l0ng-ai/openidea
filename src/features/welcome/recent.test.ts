import { afterEach, describe, expect, it } from "vitest";
import type { RecentProject } from "@/bindings";
import { useProject } from "@/platform/project";
import { remoteLocation } from "@/platform/remote";
import {
  createGroup,
  filterRecent,
  groupNameError,
  moveToGroup,
  recentRows,
  removeGroup,
  renameGroup,
  tildify,
  useRecent,
} from "./recent";
import { lastSessionProject, reopenEnabled, trackSession } from "./session";

const p = (name: string, path: string, branch: string | null = null): RecentProject => ({
  name,
  path,
  branch,
  openedAtMs: null,
});

const projects = [
  p("acme-api", "/Users/me/dev/acme", "main"),
  p("openidea-ide", "/Users/me/dev/openidea"),
  p("tokio", "/Users/me/oss/tokio"),
  p("notes", "/Volumes/data/acme-notes"),
];

describe("filterRecent", () => {
  it("returns everything in recency order for an empty query", () => {
    const all = filterRecent(projects, "  ", "/Users/me");
    expect(all.map((m) => m.project.name)).toEqual(["acme-api", "openidea-ide", "tokio", "notes"]);
    expect(all[0]!.displayPath).toBe("~/dev/acme");
    expect(all[3]!.displayPath).toBe("/Volumes/data/acme-notes");
  });

  it("shows the folder and configuration of an SSH dev container, not the path containers share", () => {
    const at = (folder: string, config: string) =>
      p("api", remoteLocation({ kind: "sshDevContainer", ssh: "box", folder, config }, "/workspaces/api"));
    const shown = filterRecent(
      [at("/srv/api", ""), at("/srv/api", ".devcontainer/db/devcontainer.json"), at("/other/api", "")],
      "",
    );
    expect(shown.map((m) => m.displayPath)).toEqual([
      "box:/srv/api",
      "box:/srv/api (.devcontainer/db/devcontainer.json)",
      "box:/other/api",
    ]);
  });

  it("puts name matches first, then path matches, with highlight indices", () => {
    const res = filterRecent(projects, "acme", "/Users/me");
    expect(res.map((m) => m.project.name)).toEqual(["acme-api", "notes"]);
    expect(res[0]!.nameMatch).toEqual([0, 1, 2, 3]);
    expect(res[1]!.nameMatch).toBeNull();
    expect(res[1]!.pathMatch).toEqual([14, 15, 16, 17]);
  });

  it("matches camel-hump / word starts and is case-insensitive", () => {
    expect(filterRecent(projects, "EIde").map((m) => m.project.name)).toEqual(["openidea-ide"]);
    expect(filterRecent(projects, "TOK").map((m) => m.project.name)).toEqual(["tokio"]);
    expect(filterRecent(projects, "zzz")).toEqual([]);
  });

  it("ignores scattered path subsequences", () => {
    expect(filterRecent([p("x", "/a/bcdefghijklmnopqrstuvwxyz/o/z")], "az")).toEqual([]);
  });

  it("matches remote projects by transport label (P2P / SSH)", () => {
    const mixed = [
      p("openidea_all", "ssh://workstation/home/dev/openidea_all"),
      p("openidea_all", "iroh://abcd1234/home/dev/openidea_all"),
      p("openidea_all", "/Users/me/git/openidea_all"),
    ];
    expect(filterRecent(mixed, "p2p").map((m) => m.remote?.kind)).toEqual(["iroh"]);
    expect(filterRecent(mixed, "ssh").map((m) => m.remote?.kind)).toEqual(["ssh"]);
  });
});

describe("helpers", () => {
  it("abbreviates the home directory", () => {
    expect(tildify("/Users/me/dev", "/Users/me")).toBe("~/dev");
    expect(tildify("/Users/meow", "/Users/me")).toBe("/Users/meow");
    expect(tildify("/x", null)).toBe("/x");
  });
});

describe("session restore", () => {
  afterEach(() => {
    useProject.setState({ project: null });
    localStorage.clear();
  });

  it("prefers the settings key over the local preference", () => {
    expect(reopenEnabled(null, true)).toBe(true);
    expect(reopenEnabled({}, false)).toBe(false);
    expect(reopenEnabled({ general: { reopenLastProject: false } } as never, true)).toBe(false);
    expect(reopenEnabled({ general: { reopenLastProject: true } } as never, false)).toBe(true);
  });

  it("remembers the open project and forgets it on explicit close", () => {
    const stop = trackSession();
    useProject.setState({ project: { root: "/w/a", name: "a", trusted: true, isGit: false, settings: {} } });
    expect(lastSessionProject()).toBe("/w/a");
    useProject.setState({ project: { root: "/w/b", name: "b", trusted: true, isGit: false, settings: {} } });
    expect(lastSessionProject()).toBe("/w/b");
    useProject.setState({ project: null });
    expect(lastSessionProject()).toBeNull();
    stop();
  });

  it("remembers the project of the window that regains focus after another window closes (#10397)", () => {
    const stop = trackSession();
    useProject.setState({ project: { root: "/w/a", name: "a", trusted: true, isGit: false, settings: {} } });
    // Another project window (B) overwrote the shared key, then closed; focus returns to A.
    localStorage.setItem("openidea.session.openProject", "/w/b");
    window.dispatchEvent(new Event("focus"));
    expect(lastSessionProject()).toBe("/w/a");
    stop();
    localStorage.setItem("openidea.session.openProject", "/w/b");
    window.dispatchEvent(new Event("focus"));
    expect(lastSessionProject()).toBe("/w/b");
  });
});

describe("project groups", () => {
  const formatRow = (r: ReturnType<typeof recentRows>[number]) => {
    if (r.kind === "group") return `[${r.group.name} ${r.count}]`;
    return `${r.group ? "  " : ""}${r.m.project.name}`;
  };
  const rows = (query = "") => recentRows(projects, useRecent.getState().groups, query, "/Users/me").map(formatRow);
  afterEach(() => {
    useRecent.setState({ groups: [] });
    localStorage.clear();
  });

  it("lists groups first with their projects, then the rest; a search lists matches only", async () => {
    expect(rows()).toEqual(["acme-api", "openidea-ide", "tokio", "notes"]);
    await createGroup(" Work ", "/Users/me/dev/acme");
    await moveToGroup("/Users/me/dev/openidea", "Work");
    await createGroup("Oss", "/Users/me/oss/tokio");
    expect(rows()).toEqual(["[Work 2]", "  acme-api", "  openidea-ide", "[Oss 1]", "  tokio", "notes"]);
    expect(rows("tok")).toEqual(["tokio"]);

    useRecent.setState((s) => ({ groups: s.groups.map((g) => ({ ...g, expanded: g.name !== "Work" })) }));
    expect(rows()).toEqual(["[Work 2]", "[Oss 1]", "  tokio", "notes"]);
  });

  it("moves a project between groups, renames and removes groups without dropping projects", async () => {
    await createGroup("Work", "/Users/me/dev/acme");
    await createGroup("Oss");
    expect(groupNameError("work ")).toBeNull();
    expect(groupNameError(" Work")).toBe("A group named 'Work' already exists");
    expect(groupNameError("Work", "Work")).toBeNull();
    expect(groupNameError("  ")).toBe("Enter a group name");
    // A second group of the same name is not created.
    await createGroup("Work", "/Users/me/oss/tokio");
    expect(useRecent.getState().groups.map((g) => g.name)).toEqual(["Work", "Oss"]);

    await moveToGroup("/Users/me/dev/acme", "Oss");
    expect(rows()).toEqual(["[Work 0]", "[Oss 1]", "  acme-api", "openidea-ide", "tokio", "notes"]);
    await renameGroup("Oss", "Open source");
    await moveToGroup("/Users/me/oss/tokio", "Open source");
    await removeGroup("Work");
    expect(rows()).toEqual(["[Open source 2]", "  acme-api", "  tokio", "openidea-ide", "notes"]);
    await moveToGroup("/Users/me/dev/acme", null);
    await removeGroup("Open source");
    expect(rows()).toEqual(["acme-api", "openidea-ide", "tokio", "notes"]);
  });

  it("keeps ungrouped local and remote projects together in recency order", async () => {
    const mixed = [
      { path: "ssh://devbox/srv/acme", name: "acme-remote", openedAtMs: 50, branch: null },
      ...projects,
      { path: "wsl://Ubuntu/home/me/tokio", name: "tokio-wsl", openedAtMs: 10, branch: null },
      { path: "ssh://devbox/srv/lib", name: "lib-remote", openedAtMs: 5, branch: null },
    ];
    await createGroup("Pinned", "/Users/me/dev/acme");
    expect(recentRows(mixed, useRecent.getState().groups, "", "/Users/me").map(formatRow)).toEqual([
      "[Pinned 1]",
      "  acme-api",
      "acme-remote",
      "openidea-ide",
      "tokio",
      "notes",
      "tokio-wsl",
      "lib-remote",
    ]);
  });
});
