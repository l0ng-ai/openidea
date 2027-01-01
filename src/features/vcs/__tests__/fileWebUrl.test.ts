import { describe, expect, it } from "vitest";
import { commitWebUrl, fileWebUrl, remoteHosting } from "../model";

describe("remoteHosting", () => {
  it.each([
    ["git@github.com:o/r.git", "GitHub", "github"],
    ["https://github.example.com/o/r", "GitHub", "github"],
    ["https://gitee.com/o/r.git", "Gitee", "github"],
    ["https://gitcode.com/o/r.git", "GitCode", "github"],
    ["git@bitbucket.org:o/r.git", "Bitbucket", "bitbucket"],
    ["git@ssh.bitbucket.org:team/repo.git", "Bitbucket", "bitbucket"],
    ["ssh://git@altssh.bitbucket.org:443/team/repo.git", "Bitbucket", "bitbucket"],
    ["git@ssh.github.com:o/r.git", "GitHub", "github"],
    ["ssh://git@gitlab.example.com:2222/group/sub/r.git", "GitLab", "gitlab"],
    ["git@git.example.com:group/r.git", "git.example.com", "gitlab"],
    ["https://git.example.com:8443/group/r.git", "git.example.com", "gitlab"],
    ["git@github.com:/o/r.git", "GitHub", "github"],
    ["git@gitlab.example.com:/group/sub/r.git", "GitLab", "gitlab"],
    ["git@ssh.bitbucket.org:/team/repo.git", "Bitbucket", "bitbucket"],
  ])("%s → %s", (url, name, kind) => {
    expect(remoteHosting(url)).toEqual({ name, kind });
  });

  it.each([
    "/srv/git/r.git",
    "file:///srv/git/r.git",
    "C:\\git\\r.git",
    "C:/git/r.git",
    "\\\\server\\share\\r.git",
    "git@server:/srv/git/r.git",
    "git@github-backup.example.com:/srv/git/r.git",
  ])("has none for a folder on this machine or a server: %s", (url) => {
    expect(remoteHosting(url)).toBeNull();
  });
});

describe("fileWebUrl", () => {
  it.each([
    ["git@[2001:db8::10]:team/repo.git", "https://[2001:db8::10]"],
    ["ssh://git@[2001:db8::10]:2222/team/repo.git", "https://[2001:db8::10]"],
    ["https://[2001:db8::10]:8443/team/repo.git", "https://[2001:db8::10]:8443"],
  ])("keeps the IPv6 host and only the web port of %s", (url, base) => {
    expect(fileWebUrl(url, "main", "a.ts", { line: 0 })).toBe(`${base}/team/repo/-/blob/main/a.ts#L1`);
    expect(commitWebUrl(url, "abc")).toBe(`${base}/team/repo/commit/abc`);
  });

  it("opens a file at a line on GitHub", () => {
    expect(fileWebUrl("git@github.com:o/r.git", "main", "src/a b.ts", { line: 9 })).toBe(
      "https://github.com/o/r/blob/main/src/a%20b.ts#L10",
    );
  });

  it("opens a repository whose SSH path starts at the root", () => {
    expect(fileWebUrl("git@github.com:/o/r.git", "main", "a.ts", { line: 9 })).toBe(
      "https://github.com/o/r/blob/main/a.ts#L10",
    );
    expect(commitWebUrl("git@gitlab.com:/g/r.git", "abc")).toBe("https://gitlab.com/g/r/commit/abc");
  });

  it("keeps a branch's slashes and opens directories as trees", () => {
    expect(fileWebUrl("git@github.com:o/r.git", "feature/x", "src", { dir: true, line: 3 })).toBe(
      "https://github.com/o/r/tree/feature/x/src",
    );
  });

  it("uses GitLab's /-/ routes, including subgroups", () => {
    expect(fileWebUrl("ssh://git@gitlab.example.com:2222/group/sub/r.git", "abc123", "docs/中文.md", { line: 0 })).toBe(
      "https://gitlab.example.com/group/sub/r/-/blob/abc123/docs/%E4%B8%AD%E6%96%87.md#L1",
    );
    expect(fileWebUrl("git@gitlab.com:g/r.git", "main", "", { dir: true })).toBe("https://gitlab.com/g/r/-/tree/main");
  });

  it("opens a self-hosted server on the port of its https remote", () => {
    expect(fileWebUrl("https://gitlab.example.com:8443/group/r.git", "main", "a.ts", { line: 2 })).toBe(
      "https://gitlab.example.com:8443/group/r/-/blob/main/a.ts#L3",
    );
  });

  it("uses GitCode's GitHub-style routes, without GitLab's /-/", () => {
    expect(fileWebUrl("https://gitcode.com/o/r.git", "main", "", { dir: true })).toBe(
      "https://gitcode.com/o/r/tree/main",
    );
    expect(fileWebUrl("git@gitcode.com:o/r.git", "main", "src/a.ts", { line: 9, endLine: 19 })).toBe(
      "https://gitcode.com/o/r/blob/main/src/a.ts#L10-L20",
    );
  });

  it("uses Bitbucket's /src/ routes", () => {
    expect(fileWebUrl("git@bitbucket.org:o/r.git", "main", "a.py", { line: 4 })).toBe(
      "https://bitbucket.org/o/r/src/main/a.py#lines-5",
    );
  });

  it("chooses the commit path by hostname alone", () => {
    expect(commitWebUrl("git@BITBUCKET.ORG:team/repo.git", "abc")).toBe("https://BITBUCKET.ORG/team/repo/commits/abc");
    expect(commitWebUrl("https://BITBUCKET.ORG:443/team/repo.git", "abc")).toBe(
      "https://BITBUCKET.ORG:443/team/repo/commits/abc",
    );
    expect(commitWebUrl("git@gitlab.com:bitbucket.org/mirror.git", "abc")).toBe(
      "https://gitlab.com/bitbucket.org/mirror/commit/abc",
    );
    expect(commitWebUrl("https://notbitbucket.org/team/repo.git", "abc")).toBe(
      "https://notbitbucket.org/team/repo/commit/abc",
    );
  });

  it.each(["git@ssh.bitbucket.org:team/repo.git", "ssh://git@altssh.bitbucket.org:443/team/repo.git"])(
    "opens Bitbucket Cloud file and commit links on bitbucket.org for %s (#3372)",
    (url) => {
      expect(fileWebUrl(url, "main", "a.py", { line: 4 })).toBe(
        "https://bitbucket.org/team/repo/src/main/a.py#lines-5",
      );
      expect(commitWebUrl(url, "abc")).toBe("https://bitbucket.org/team/repo/commits/abc");
    },
  );

  it("selects a range of lines in each hosting's syntax", () => {
    const opts = { line: 9, endLine: 19 };
    expect(fileWebUrl("git@github.com:o/r.git", "main", "a.ts", opts)).toBe(
      "https://github.com/o/r/blob/main/a.ts#L10-L20",
    );
    expect(fileWebUrl("git@gitlab.com:g/r.git", "main", "a.ts", opts)).toBe(
      "https://gitlab.com/g/r/-/blob/main/a.ts#L10-20",
    );
    expect(fileWebUrl("git@bitbucket.org:o/r.git", "main", "a.ts", opts)).toBe(
      "https://bitbucket.org/o/r/src/main/a.ts#lines-10:20",
    );
  });

  it("keeps a single line when the range ends on it or before, and none for directories", () => {
    expect(fileWebUrl("git@gitlab.com:g/r.git", "main", "a.ts", { line: 4, endLine: 4 })).toBe(
      "https://gitlab.com/g/r/-/blob/main/a.ts#L5",
    );
    expect(fileWebUrl("git@gitlab.com:g/r.git", "main", "a.ts", { line: 4, endLine: 2 })).toBe(
      "https://gitlab.com/g/r/-/blob/main/a.ts#L5",
    );
    expect(fileWebUrl("git@gitlab.com:g/r.git", "main", "src", { dir: true, line: 4, endLine: 8 })).toBe(
      "https://gitlab.com/g/r/-/tree/main/src",
    );
  });
});
