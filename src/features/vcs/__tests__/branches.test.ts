import { describe, expect, it } from "vitest";
import type { Branch } from "@/bindings";
import {
  branchFolderKeys,
  branchNamePrefixes,
  buildBranchRows,
  buildBranchTree,
  buildMergedBranchTree,
  buildRepositoryBranchTree,
  branchRefTooltip,
  filterBranchTree,
  isFavoriteBranch,
  preferredBranchRow,
  pushRecent,
  resolveRefName,
  scopedExpansion,
  shortRefName,
  type BranchRow,
  type BranchTreeNode,
} from "../branches";
import { commitWebUrl, remoteWebUrl } from "../model";

const b = (name: string, opts: Partial<Branch> = {}): Branch => ({
  name,
  remote: name.includes("/") && name.startsWith("origin/"),
  current: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  lastCommitMs: 0,
  commit: "",
  ...opts,
});

const branches = [
  b("feature/order-paging", { current: true, upstream: "origin/feature/order-paging", ahead: 2 }),
  b("zeta"),
  b("main"),
  b("bugfix"),
  b("origin/HEAD"),
  b("origin/main"),
  b("origin/feature/order-paging"),
];

const actions = [
  { id: "vcs.update", label: "Update Project…" },
  { id: "vcs.push", label: "Push…" },
];

const summary = (rows: BranchRow[]) =>
  rows.map((r) => {
    const indent = "depth" in r ? "  ".repeat(r.depth) : "";
    switch (r.type) {
      case "section":
        return r.label ? `# ${r.label}` : "---";
      case "action":
        return `> ${r.action.label}`;
      case "group":
        return `${indent}${r.expanded ? "v" : ">"} ${r.label}`;
      case "tag":
        return `${indent}tag:${r.tag}`;
      default:
        return `${indent}${r.group}:${r.label}${r.favorite ? " ★" : ""}`;
    }
  });

const open = (...keys: string[]) => new Map(keys.map((k) => [k, true]));

describe("buildBranchRows", () => {
  it("shows actions, then Recent open and Local / Remote collapsed", () => {
    expect(summary(buildBranchRows(branches, ["bugfix", "feature/order-paging", "gone"], "", actions))).toEqual([
      "> Update Project…",
      "> Push…",
      "---",
      "v Recent",
      // The current branch leads Recent, by its full name (#9034).
      "  recent:feature/order-paging",
      "  recent:bugfix",
      "> Local",
      "> Remote",
    ]);
  });

  it("opens Local by default without recent branches", () => {
    expect(summary(buildBranchRows(branches, [], "", [], null, [], { groupByPrefix: false }))).toEqual([
      "v Local",
      "  local:feature/order-paging",
      "  local:main ★",
      "  local:bugfix",
      "  local:zeta",
      "> Remote",
    ]);
    expect(summary(buildBranchRows(branches, ["bugfix"], "", [], null, [], { showRecent: false })).slice(0, 1)).toEqual(
      ["v Local"],
    );
  });

  it("groups names by prefix: pinned first, then folders, then the rest; remotes are folders", () => {
    const rows = buildBranchRows(branches, ["bugfix"], "", [], null, [], {
      expanded: open("group:local", "group:remote"),
    });
    expect(summary(rows).slice(3)).toEqual([
      "v Local",
      "  local:main ★",
      // Holds the current branch: open.
      "  v feature",
      "    local:order-paging",
      "  local:bugfix",
      "  local:zeta",
      "v Remote",
      "  v origin",
      "    remote:main ★",
      "    > feature",
    ]);
    const closed = buildBranchRows(branches, ["bugfix"], "", [], null, [], {
      expanded: new Map([
        ["group:local", true],
        ["folder:local:feature", false],
      ]),
    });
    expect(summary(closed)).toContain("  > feature");
    expect(summary(closed)).not.toContain("    local:order-paging");
  });

  it("separates actions of different groups", () => {
    const grouped = [
      { id: "a", label: "Update Project…", group: "sync" },
      { id: "b", label: "Push…", group: "sync" },
      { id: "c", label: "New Branch…", group: "branch" },
    ];
    expect(summary(buildBranchRows([], [], "", grouped))).toEqual([
      "> Update Project…",
      "> Push…",
      "---",
      "> New Branch…",
    ]);
    expect(summary(buildBranchRows([], [], "u", grouped))).toEqual(["> Update Project…", "> Push…"]);
  });

  it("filters branches and actions by fuzzy query, opens every group and drops the Recent group", () => {
    const rows = buildBranchRows(branches, ["main"], "main", actions);
    expect(summary(rows)).toEqual(["v Local", "  local:main ★", "v Remote", "  v origin", "    remote:main ★"]);
    const local = rows[1]!;
    expect(local.type === "branch" && local.matches).toEqual([0, 1, 2, 3]);
    // Highlights shifted onto the shown part of `origin/main`.
    const remote = rows[4]!;
    expect(remote.type === "branch" && [remote.label, remote.matches]).toEqual(["main", [0, 1, 2, 3]]);
    expect(summary(buildBranchRows(branches, [], "push", actions))).toEqual(["> Push…"]);
  });

  it("matches a query as a substring or at word starts, not as letters scattered through the name", () => {
    const list = ["sprint-1.1-device-reset", "feature/test-paging", "fix/TestRunner", "bugfix/totals-reset"].map((n) =>
      b(n),
    );
    const search = (q: string) => summary(buildBranchRows(list, [], q, [], null, [], { groupByPrefix: false }));
    expect(search("test")).toEqual(["v Local", "  local:feature/test-paging", "  local:fix/TestRunner"]);
    // Word starts still work: `ftp` finds feature/test-paging.
    expect(search("ftp")).toEqual(["v Local", "  local:feature/test-paging"]);
  });

  it("omits empty groups", () => {
    expect(summary(buildBranchRows([b("main", { current: true })], [], "", []))).toEqual(["v Local", "  local:main ★"]);
  });

  it("puts the user's favorites right after the current branch", () => {
    const rows = buildBranchRows(branches, [], "", [], ["zeta", "origin/feature/order-paging"], [], {
      groupByPrefix: false,
      expanded: open("group:remote"),
    });
    expect(summary(rows)).toEqual([
      "v Local",
      "  local:feature/order-paging",
      "  local:zeta ★",
      "  local:bugfix",
      "  local:main",
      "v Remote",
      "  remote:origin/feature/order-paging ★",
      "  remote:origin/main",
    ]);
  });

  it("lists tags last in a collapsed group, newest version first, and filters them by the query", () => {
    const tags = ["v1.2", "v1.10", "release"];
    expect(summary(buildBranchRows([], [], "", [], null, tags))).toEqual(["> Tags"]);
    expect(summary(buildBranchRows([], [], "", [], null, tags, { expanded: open("group:tags") }))).toEqual([
      "v Tags",
      "  tag:v1.10",
      "  tag:v1.2",
      "  tag:release",
    ]);
    expect(summary(buildBranchRows(branches, [], "v1.1", [], null, tags))).toEqual(["v Tags", "  tag:v1.10"]);
    expect(summary(buildBranchRows([], [], "", [], null, tags, { showTags: false }))).toEqual([]);
  });
});

describe("preferredBranchRow", () => {
  const ticket = [
    b("feature/lwp/KXSC-3599"),
    b("feature/lwp/KXSC-5994"),
    b("feature/lwp/KXSC-5997"),
    b("KXSC-5990"),
    b("origin/feature/lwp/KXSC-5994", { remote: true }),
  ];
  const picked = (list: Branch[], query: string, acts = actions) => {
    const rows = buildBranchRows(list, [], query, acts);
    const i = preferredBranchRow(rows, query);
    return i < 0 ? null : summary(rows)[i]!.trim();
  };

  it("selects the best-matching local branch, not the group above it", () => {
    expect(picked(ticket, "599")).toBe("local:KXSC-5994");
  });

  it("prefers a match at the start of the name's last segment", () => {
    expect(picked([b("fix-main-build"), b("release/main")], "main")).toBe("local:main");
    expect(picked([b("feature/ordering"), b("hotfix/order")], "order")).toBe("local:order");
  });

  it("falls back to remote branches, then tags", () => {
    expect(picked([b("main"), b("origin/feature/x", { remote: true })], "feature")).toBe("remote:x");
    expect(
      summary(buildBranchRows([b("main")], [], "v1", [], null, ["v1.0"]))[
        preferredBranchRow(buildBranchRows([b("main")], [], "v1", [], null, ["v1.0"]), "v1")
      ],
    ).toBe("  tag:v1.0");
  });

  it("selects a matching action first, and nothing without a query", () => {
    expect(picked(branches, "push")).toBe("> Push…");
    expect(preferredBranchRow(buildBranchRows(branches, [], "", actions), "")).toBe(-1);
  });
});

describe("branchNamePrefixes", () => {
  it("lists local branch folders shallowest first, once each, without remote ones", () => {
    const prefixes = branchNamePrefixes([
      b("feat/2610/08/login"),
      b("feat/2610/signup"),
      b("fix/crash"),
      b("main"),
      b("origin/release/1.0"),
    ]);
    expect(prefixes).toEqual(["feat/", "fix/", "feat/2610/", "feat/2610/08/"]);
  });
});

describe("pushRecent", () => {
  it("moves a branch to the front without duplicates", () => {
    expect(pushRecent(["a", "b", "c"], "b")).toEqual(["b", "a", "c"]);
    expect(pushRecent(["a", "b"], "c", 2)).toEqual(["c", "a"]);
  });
});

describe("buildBranchTree", () => {
  const outline = (nodes: readonly BranchTreeNode[], depth = 0): string[] =>
    nodes.flatMap((n) => [
      `${"  ".repeat(depth)}${n.favorite ? "*" : ""}${n.label}`,
      ...outline(n.children ?? [], depth + 1),
    ]);

  const leaves = (nodes: readonly BranchTreeNode[]): BranchTreeNode[] =>
    nodes.flatMap((node) => (node.branch ? [node] : leaves(node.children ?? [])));

  const sharedName = "origin/release";
  const local = b(sharedName, { remote: false });
  const remote = b(sharedName);

  it("keeps distinct local and remote rows when their short names collide", () => {
    const branches = [local, remote, b("origin/feature"), b("main")];
    expect(leaves(buildBranchTree(branches, null)).map((node) => [node.key, node.ref, node.branch?.remote])).toEqual([
      ["b:main", "main", false],
      ["b:origin/release", sharedName, false],
      ["b:origin/feature", "origin/feature", true],
      ["b-remote:origin/release", sharedName, true],
    ]);

    const grouped = buildRepositoryBranchTree([{ root: "/repo", name: "repo", branches, tags: [] }], () => null);
    expect(leaves(grouped).map((node) => node.key)).toContain("/repo:b-remote:origin/release");
  });

  it("distinguishes short-name collisions in the merged tree while keeping the repos of each ref", () => {
    const tree = buildMergedBranchTree(
      [
        { root: "/a", name: "a", branches: [local], tags: [] },
        { root: "/b", name: "b", branches: [remote], tags: [] },
      ],
      null,
      "/a",
    );
    expect(leaves(tree).map((node) => [node.key, node.ref, node.repos])).toEqual([
      ["b:origin/release", sharedName, ["/a"]],
      ["b-remote:origin/release", sharedName, ["/b"]],
    ]);
  });

  it("groups names into folders with favorites first", () => {
    const tree = buildBranchTree(
      [
        b("zeta"),
        b("feat/b"),
        b("feat/a"),
        b("main"),
        b("fix/deep/x"),
        b("dev", { current: true }),
        b("origin/main"),
        b("origin/feat/a"),
        b("origin/HEAD"),
      ],
      null,
    );
    expect(outline(tree)).toEqual([
      "HEAD (Current Branch)",
      "Local",
      "  dev",
      "  *main",
      "  feat",
      "    a",
      "    b",
      "  fix",
      "    deep",
      "      x",
      "  zeta",
      "Remote",
      "  origin",
      "    *main",
      "    feat",
      "      a",
    ]);
    expect(branchFolderKeys(tree, "fix/deep/x")).toEqual(["g:local", "f:local/fix", "f:local/fix/deep"]);
    expect(branchFolderKeys(tree, "nope")).toEqual([]);
  });

  it("filters by branch name, keeping the folders of matches", () => {
    const tree = buildBranchTree([b("main"), b("feat/login"), b("fix/login-crash"), b("origin/feat/login")], null);
    expect(outline(filterBranchTree(tree, "LOGIN"))).toEqual([
      "Local",
      "  feat",
      "    login",
      "  fix",
      "    login-crash",
      "Remote",
      "  origin",
      "    feat",
      "      login",
    ]);
    expect(filterBranchTree(tree, "nothing")).toEqual([]);
  });

  it("uses the stored favorites once the user edits them", () => {
    expect(isFavoriteBranch(b("main"), null)).toBe(true);
    expect(isFavoriteBranch(b("origin/master"), null)).toBe(true);
    expect(isFavoriteBranch(b("main"), ["dev"])).toBe(false);
    expect(isFavoriteBranch(b("dev"), ["dev"])).toBe(true);
  });
});

describe("buildMergedBranchTree", () => {
  const nodes = (tree: readonly BranchTreeNode[]): BranchTreeNode[] =>
    tree.flatMap((n) => [n, ...nodes(n.children ?? [])]);
  const find = (tree: readonly BranchTreeNode[], key: string) => nodes(tree).find((n) => n.key === key);
  const repo = (root: string, branches: Branch[], tags: string[] = []) => ({
    root,
    name: root.slice(1),
    branches,
    tags,
  });

  it("lists a branch once with the repositories that have it", () => {
    const tree = buildMergedBranchTree(
      [repo("/a", [b("main"), b("dev"), b("feat/x")]), repo("/b", [b("main"), b("dev")])],
      null,
      null,
    );
    expect(find(tree, "b:feat/x")?.repos).toEqual(["/a"]);
    expect(find(tree, "b:main")?.repos).toEqual(["/a", "/b"]);
    expect(nodes(tree).filter((n) => n.key === "b:main")).toHaveLength(1);
    expect(find(tree, "b:feat/x")?.label).toBe("x");
  });

  it("marks a branch current when it is current in any repository", () => {
    const tree = buildMergedBranchTree([repo("/a", [b("dev")]), repo("/b", [b("dev", { current: true })])], null, null);
    expect(find(tree, "b:dev")?.branch?.current).toBe(true);
  });

  it("uses the current repository's branch", () => {
    const tree = buildMergedBranchTree(
      [repo("/a", [b("dev", { ahead: 1 })]), repo("/b", [b("dev", { ahead: 2 })])],
      null,
      "/b",
    );
    expect(find(tree, "b:dev")?.branch?.ahead).toBe(2);
  });

  it("keeps local and remote namesakes apart", () => {
    const tree = buildMergedBranchTree(
      [repo("/a", [b("x"), b("origin/x", { remote: true })]), repo("/b", [b("upstream/x", { remote: true })])],
      null,
      null,
    );
    expect(find(tree, "b:x")?.repos).toEqual(["/a"]);
    expect(find(tree, "b:origin/x")?.repos).toEqual(["/a"]);
    expect(find(tree, "b:upstream/x")?.repos).toEqual(["/b"]);
    const odd = buildMergedBranchTree(
      [repo("/a", [b("origin/y", { remote: false })]), repo("/b", [b("origin/y", { remote: true })])],
      null,
      null,
    );
    const ys = nodes(odd).filter((n) => n.kind === "branch");
    expect(ys.map((n) => [n.branch?.remote, n.repos])).toEqual([
      [false, ["/a"]],
      [true, ["/b"]],
    ]);
  });

  it("shows local tracking information and names each repository of a shared ref in tooltips", () => {
    const tree = buildMergedBranchTree(
      [
        repo("/b", [b("dev", { upstream: "origin/dev" }), b("origin/dev", { remote: true })], ["v1"]),
        repo("/a", [b("dev"), b("origin/dev", { remote: true }), b("solo")], ["v1"]),
      ],
      null,
      null,
    );
    const name = (root: string) => root.slice(1);
    expect(branchRefTooltip(find(tree, "b:dev")!, name)).toBe("a: dev (no tracking branch)\nb: dev → origin/dev");
    expect(branchRefTooltip(find(tree, "b:origin/dev")!, name)).toBe("a\nb");
    expect(branchRefTooltip(find(tree, "t:v1")!, name)).toBe("a\nb");
    expect(branchRefTooltip(find(tree, "b:solo")!, name)).toBe("No tracking branch");

    const single = buildBranchTree([b("main", { upstream: "origin/trunk" }), b("topic"), b("origin/trunk")], null);
    expect(branchRefTooltip(find(single, "b:main")!, name)).toBe("origin/trunk");
    expect(branchRefTooltip(find(single, "b:topic")!, name)).toBe("No tracking branch");
    expect(branchRefTooltip(find(single, "b:origin/trunk")!, name)).toBeUndefined();
  });

  it("merges tags by name", () => {
    const tree = buildMergedBranchTree([repo("/a", [], ["v1"]), repo("/b", [], ["v1", "v2"])], null, null);
    expect(find(tree, "t:v1")?.repos).toEqual(["/a", "/b"]);
    expect(find(tree, "t:v2")?.repos).toEqual(["/b"]);
  });
});

describe("remote web URLs", () => {
  it("maps ssh, scp-like and https remotes to their web page", () => {
    expect(remoteWebUrl("git@github.com:acme/app.git")).toBe("https://github.com/acme/app");
    expect(remoteWebUrl("ssh://git@gitlab.example.com:2222/group/sub/app.git")).toBe(
      "https://gitlab.example.com/group/sub/app",
    );
    expect(remoteWebUrl("https://user:token@github.com/o/r.git/")).toBe("https://github.com/o/r");
    expect(remoteWebUrl("/srv/git/app.git")).toBeNull();
    expect(commitWebUrl("git@github.com:o/r.git", "abc")).toBe("https://github.com/o/r/commit/abc");
    expect(commitWebUrl("git@bitbucket.org:o/r.git", "abc")).toBe("https://bitbucket.org/o/r/commits/abc");
  });

  it("keeps the scheme and port of an http(s) remote, which address the web server", () => {
    expect(remoteWebUrl("https://gitlab.example.com:8443/group/app.git")).toBe(
      "https://gitlab.example.com:8443/group/app",
    );
    expect(remoteWebUrl("http://user:token@git.internal:3000/o/r.git")).toBe("http://git.internal:3000/o/r");
    expect(remoteWebUrl("http://git.internal/o/r")).toBe("http://git.internal/o/r");
    expect(commitWebUrl("https://gitlab.example.com:8443/g/r.git", "abc")).toBe(
      "https://gitlab.example.com:8443/g/r/commit/abc",
    );
  });

  it("drops the port of an ssh or git remote, which is not the web server's", () => {
    expect(remoteWebUrl("git://git.example.com:9418/o/r.git")).toBe("https://git.example.com/o/r");
    expect(remoteWebUrl("ssh://git@ssh.github.com:443/o/r.git")).toBe("https://github.com/o/r");
  });
});

describe("scopedExpansion", () => {
  it("keeps each repository's submenu expansion apart from the others and the project's", () => {
    const all = new Map([
      ["group:remote", false],
      ["/r/alpha\u0000group:remote", true],
      ["/r/alpha\u0000folder:remote:origin/feature", true],
      ["/r/beta\u0000group:local", false],
    ]);
    expect([...scopedExpansion(all, "/r/alpha\u0000")]).toEqual([
      ["group:remote", true],
      ["folder:remote:origin/feature", true],
    ]);
    expect([...scopedExpansion(all, "/r/beta\u0000")]).toEqual([["group:local", false]]);
    expect([...scopedExpansion(all, "/r/gamma\u0000")]).toEqual([]);
    expect([...scopedExpansion(all, "")]).toEqual([["group:remote", false]]);
  });
});

describe("git's short ref names", () => {
  // `git rev-parse --abbrev-ref=strict` in a repository with these refs.
  const refs = new Set([
    "refs/heads/main",
    "refs/heads/release",
    "refs/tags/release",
    "refs/heads/heads/release",
    "refs/heads/tags/x",
    "refs/tags/x",
    "refs/remotes/origin/main",
  ]);

  it("shortens each ref as git does", () => {
    expect(Object.fromEntries([...refs].map((full) => [full, shortRefName(full, refs)]))).toEqual({
      "refs/heads/main": "main",
      "refs/heads/release": "refs/heads/release",
      "refs/tags/release": "tags/release",
      "refs/heads/heads/release": "heads/heads/release",
      "refs/heads/tags/x": "heads/tags/x",
      "refs/tags/x": "x",
      "refs/remotes/origin/main": "origin/main",
    });
  });

  it("resolves short names in git's order, the tag before the branch", () => {
    expect(resolveRefName("release", refs)).toBe("refs/tags/release");
    expect(resolveRefName("heads/release", refs)).toBe("refs/heads/release");
    expect(resolveRefName("tags/x", refs)).toBe("refs/tags/x");
    expect(resolveRefName("origin/main", refs)).toBe("refs/remotes/origin/main");
    expect(resolveRefName("nope", refs)).toBeUndefined();
  });

  it("resolves every short name back to its own ref", () => {
    const names = ["x", "heads/x", "tags/x", "remotes/x", "heads/heads/x", "tags/heads/x", "o/x", "refs/heads/x"];
    const kinds = ["refs/heads/", "refs/tags/", "refs/remotes/"];
    const all = names.flatMap((n) => kinds.map((k) => k + n));
    // Every subset of up to four of these refs.
    for (let a = 0; a < all.length; a++)
      for (let b = a; b < all.length; b++)
        for (let c = b; c < all.length; c++)
          for (let d = c; d < all.length; d++) {
            const set = new Set([all[a]!, all[b]!, all[c]!, all[d]!]);
            for (const full of set)
              expect(resolveRefName(shortRefName(full, set), set), `${full} in ${[...set]}`).toBe(full);
          }
  });
});

describe("buildBranchTree groupByDirectory (#10022)", () => {
  it("lists local and remote branches flat without directory folders when disabled", () => {
    const branches = [
      { name: "main", remote: false, current: false, upstream: null, ahead: 0, behind: 0, lastCommitMs: null },
      { name: "feature/exam", remote: false, current: true, upstream: null, ahead: 0, behind: 0, lastCommitMs: null },
      { name: "origin/main", remote: true, current: false, upstream: null, ahead: 0, behind: 0, lastCommitMs: null },
      {
        name: "origin/feature/exam",
        remote: true,
        current: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        lastCommitMs: null,
      },
    ];
    const flat = buildBranchTree(branches, null, [], false);
    const local = flat.find((n) => n.key === "g:local")!;
    const remote = flat.find((n) => n.key === "g:remote")!;
    expect(local.children?.map((n) => ({ kind: n.kind, label: n.label }))).toEqual([
      { kind: "branch", label: "feature/exam" },
      { kind: "branch", label: "main" },
    ]);
    expect(remote.children?.map((n) => ({ kind: n.kind, label: n.label }))).toEqual([
      { kind: "branch", label: "origin/main" },
      { kind: "branch", label: "origin/feature/exam" },
    ]);
  });
});
