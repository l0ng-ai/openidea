import { describe, expect, it, vi } from "vitest";
import type { BranchInfo } from "@/bindings";
import { addBlankLineAfterSubject, messageProblems, wrapAtMargin } from "../CommitView";
import { linkifyIssues } from "../issueLinks";
import { isProtectedBranch } from "../branches";
import { isLeaseRejected, isPushRejected, pushCandidates, pushRepoCommits, type RepoPush } from "../remoteUi";
import { attentionRepo } from "../store";
import { statusDecorations } from "../model";

const vcsLog = vi.fn();
const vcsBranches = vi.fn();

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsLog: (repo: unknown, query: unknown) => vcsLog(repo, query),
      vcsBranches: (repo: unknown) => vcsBranches(repo),
    },
  };
});

const cfg = { blankLineAfterSubject: true, limitSubject: true, subjectLimit: 10, limitBody: true, bodyLimit: 8 };

describe("commit message inspections", () => {
  it("reports subject length, missing blank line and long body lines", () => {
    expect(messageProblems("short", cfg)).toEqual([]);
    expect(messageProblems("a subject that is long\nbody", cfg)).toEqual([
      { kind: "subjectTooLong", template: "Subject line is longer than 10 characters" },
      { kind: "missingBlankLine", template: "Missing blank line between subject and body" },
    ]);
    expect(messageProblems("ok\n\nthis body line is long", cfg)).toEqual([
      { kind: "bodyLineTooLong", template: "Body line 3 is longer than 8 characters" },
    ]);
    expect(messageProblems("x".repeat(20), { ...cfg, limitSubject: false })).toEqual([]);
  });

  it("adds the missing blank line after the subject", () => {
    const fixed = addBlankLineAfterSubject("111\n111");
    expect(fixed).toBe("111\n\n111");
    expect(messageProblems(fixed, cfg)).toEqual([]);
    expect(addBlankLineAfterSubject("subject\nline 2\nline 3")).toBe("subject\n\nline 2\nline 3");
    expect(addBlankLineAfterSubject("subject")).toBe("subject");
  });

  it("wraps body lines at the last space before the margin", () => {
    const text = "subject\n\nhello world again";
    expect(wrapAtMargin(text, text.length, 12)).toEqual({ text: "subject\n\nhello world\nagain", caret: text.length });
    expect(wrapAtMargin("a very long subject line", 5, 5)).toBeNull();
  });

  const typed = (body: string, limit: number) => {
    let text = "subject\n\n";
    for (const char of body) {
      text += char;
      text = wrapAtMargin(text, text.length, limit)?.text ?? text;
    }
    return text.split("\n").slice(2);
  };

  it("wraps on the word after the margin, not on the space typed there", () => {
    expect(typed("hello world ", 11)).toEqual(["hello world "]);
    expect(messageProblems("subject\n\nhello world ", { ...cfg, limitBody: true, bodyLimit: 11 })).toEqual([]);
    expect(typed("hello world again", 11)).toEqual(["hello world", "again"]);
  });

  it.each([
    ["the rows are lost, see #1234 there", 24, ["the rows are", "lost, see #1234 there"]],
    ["rows are lost as #1234 says", 16, ["rows are", "lost as #1234", "says"]],
    ["averylongword #1234 is the reason", 15, ["averylongword #1234", "is the reason"]],
    ["  averylongword #1234 is it", 17, ["  averylongword #1234", "is it"]],
    ["- averylongword #1234 is it", 17, ["- averylongword #1234", "is it"]],
    ["averylongword issue #1234 is it", 20, ["averylongword", "issue #1234 is it"]],
  ])("never wraps right before an issue number while typing %s", (body, limit, lines) => {
    expect(typed(body, limit)).toEqual(lines);
  });
});

describe("issue navigation", () => {
  it("links every match with $0 / $n substitution", () => {
    const links = [
      { pattern: "[A-Z]+-\\d+", link: "https://jira/browse/$0" },
      { pattern: "#(\\d+)", link: "https://gh/issues/$1" },
      { pattern: "(", link: "broken" },
    ];
    expect(linkifyIssues("Fix OPENIDEA-12 and #7.", links)).toEqual([
      "Fix ",
      { text: "OPENIDEA-12", url: "https://jira/browse/OPENIDEA-12" },
      " and ",
      { text: "#7", url: "https://gh/issues/7" },
      ".",
    ]);
  });
});

describe("git settings helpers", () => {
  it("matches protected branch globs", () => {
    expect(isProtectedBranch("main", "master; main")).toBe(true);
    expect(isProtectedBranch("release/1.2", "release/*")).toBe(true);
    expect(isProtectedBranch("feature", "master, main")).toBe(false);
  });

  it("recognises rejected pushes", () => {
    expect(isPushRejected(" ! [rejected]        main -> main (fetch first)")).toBe(true);
    expect(isPushRejected("Permission denied (publickey)")).toBe(false);
    expect(isPushRejected(" ! [rejected]        main -> main (non-fast-forward)")).toBe(true);
    // A tag that exists on the remote, a hook or the server refusing: updating doesn't help.
    expect(
      isPushRejected(
        " ! [rejected]        v1 -> v1 (already exists)\nhint: Updates were rejected because the tag already exists in the remote.",
      ),
    ).toBe(false);
    expect(isPushRejected(" ! [remote rejected] main -> main (pre-receive hook declined)")).toBe(false);
    expect(isPushRejected(" ! [rejected]        main -> main (stale info)")).toBe(false);
    expect(isLeaseRejected(" ! [rejected]        main -> main (stale info)")).toBe(true);
  });

  it("propagates folder colours only when enabled", () => {
    const status = [
      { path: "/p/src/a.ts", relPath: "src/a.ts", staged: null, unstaged: "modified" as const, renamedFrom: null },
    ];
    expect(statusDecorations(status).get("/p/src/a.ts")?.propagate).toBe(true);
    expect(statusDecorations(status, false).get("/p/src/a.ts")?.propagate).toBeUndefined();
  });
});

describe("several repositories", () => {
  it("selects a repository that just stopped in an operation", () => {
    expect(attentionRepo("/p", {}, { "/p/lib": "merge" })).toBe("/p/lib");
    expect(attentionRepo("/p", { "/p/lib": "merge" }, { "/p/lib": "merge" })).toBeNull();
    expect(attentionRepo("/p", {}, { "/p": "rebase", "/p/lib": "merge" })).toBeNull();
    expect(attentionRepo("/p", {}, {})).toBeNull();
  });

  it("lists repositories with a branch or a detached commit, including up-to-date ones", () => {
    const branch = (head: string | null, upstream: string | null) => ({
      head,
      headCommit: "c1",
      upstream,
      ahead: 0,
      behind: 0,
      operation: null,
    });
    const commit = { id: "c1", shortId: "c1" } as RepoPush["commits"][number];
    const repos: RepoPush[] = [
      { root: "/p", branch: branch("main", "origin/main"), commits: [commit] },
      { root: "/p/a", branch: branch("main", "origin/main"), commits: [] },
      { root: "/p/b", branch: branch("feature", null), commits: [commit] },
      { root: "/p/c", branch: branch(null, null), commits: [] },
      { root: "/p/d", branch: { ...branch(null, null), headCommit: null }, commits: [] },
    ];
    expect(pushCandidates(repos).map((r) => r.root)).toEqual(["/p", "/p/a", "/p/b", "/p/c"]);
  });
});

describe("pushRepoCommits", () => {
  const branch = (head: string | null, upstream: string | null): BranchInfo => ({
    head,
    headCommit: "c1",
    upstream,
    ahead: 0,
    behind: 0,
    operation: null,
  });

  const upstreamGone = (_repo: unknown, q: { range: string | null }) =>
    q.range === "@{u}..HEAD"
      ? Promise.resolve({
          status: "error",
          error: "fatal: ambiguous argument '@{u}..HEAD': unknown revision or path not in the working tree.",
        })
      : Promise.resolve({ status: "ok", data: [{ id: "c1" }] });

  it("loads the push destination's commits before the live preview resolves", async () => {
    vcsLog.mockReset().mockResolvedValue({ status: "ok", data: [{ id: "c1" }] });
    await expect(
      pushRepoCommits("/p", {
        ...branch("feature", "origin/feature"),
        outgoing: { remote: "fork", branch: "review", reference: "refs/remotes/published/review", count: 1 },
      }),
    ).resolves.toEqual([{ id: "c1" }]);
    expect(vcsLog).toHaveBeenCalledWith(
      "/p",
      expect.objectContaining({
        range: "refs/remotes/published/review..refs/heads/feature",
      }),
    );
  });

  it("lists the commits no remote branch has when the upstream no longer resolves", async () => {
    vcsLog.mockReset().mockImplementation(upstreamGone);
    vcsBranches.mockReset().mockResolvedValue({
      status: "ok",
      data: [
        { name: "feature", remote: false },
        { name: "origin/main", remote: true },
        { name: "upstream/dev", remote: true },
      ],
    });
    await expect(pushRepoCommits("/p", branch("feature", "origin/feature"))).resolves.toEqual([{ id: "c1" }]);
    expect(vcsBranches).toHaveBeenCalledWith("/p");
    expect(vcsLog).toHaveBeenLastCalledWith(
      "/p",
      expect.objectContaining({
        branch: "HEAD",
        range: "HEAD ^refs/remotes/origin/main ^refs/remotes/upstream/dev",
        limit: 1000,
      }),
    );
  });

  it("falls back to recent history when the repository has no remote branches", async () => {
    vcsLog.mockReset().mockImplementation(upstreamGone);
    vcsBranches.mockReset().mockResolvedValue({ status: "ok", data: [{ name: "feature", remote: false }] });
    await expect(pushRepoCommits("/p", branch("feature", "origin/feature"))).resolves.toEqual([{ id: "c1" }]);
    expect(vcsLog).toHaveBeenLastCalledWith("/p", expect.objectContaining({ branch: "HEAD", range: null, limit: 50 }));
  });

  it("falls back to recent history when the remote branches cannot be read", async () => {
    vcsLog.mockReset().mockImplementation(upstreamGone);
    vcsBranches.mockReset().mockResolvedValue({ status: "error", error: "boom" });
    await expect(pushRepoCommits("/p", branch("feature", "origin/feature"))).resolves.toEqual([{ id: "c1" }]);
    expect(vcsLog).toHaveBeenLastCalledWith("/p", expect.objectContaining({ branch: "HEAD", range: null, limit: 50 }));
  });

  it("lists the commits no remote branch has for a branch without upstream", async () => {
    vcsLog.mockReset().mockResolvedValue({ status: "ok", data: [{ id: "c1" }] });
    vcsBranches.mockReset().mockResolvedValue({
      status: "ok",
      data: [
        { name: "feature", remote: false },
        { name: "origin/main", remote: true },
      ],
    });
    await expect(pushRepoCommits("/p", branch("feature", null))).resolves.toEqual([{ id: "c1" }]);
    expect(vcsLog).toHaveBeenCalledTimes(1);
    expect(vcsLog).toHaveBeenCalledWith(
      "/p",
      expect.objectContaining({ branch: "HEAD", range: "HEAD ^refs/remotes/origin/main", limit: 1000 }),
    );
  });

  it("passes the upstream range through when it resolves", async () => {
    vcsLog.mockReset().mockResolvedValue({ status: "ok", data: [] });
    await pushRepoCommits("/p", branch("main", "origin/main"));
    expect(vcsLog).toHaveBeenCalledWith(
      "/p",
      expect.objectContaining({ range: "@{u}..HEAD", limit: 1000, listOnly: true }),
    );
  });

  it("lists unpublished commits relative to the captured detached HEAD", async () => {
    vcsLog.mockReset().mockResolvedValue({ status: "ok", data: [{ id: "c1" }] });
    vcsBranches.mockReset().mockResolvedValue({ status: "ok", data: [{ name: "origin/main", remote: true }] });
    await expect(pushRepoCommits("/p", branch(null, null))).resolves.toEqual([{ id: "c1" }]);
    expect(vcsLog).toHaveBeenCalledWith(
      "/p",
      expect.objectContaining({ branch: "c1", range: "c1 ^refs/remotes/origin/main", limit: 1000 }),
    );
  });
});
