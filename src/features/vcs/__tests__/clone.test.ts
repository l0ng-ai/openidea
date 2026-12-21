import { describe, expect, it } from "vitest";
import { cloneDirName, httpsCloneUrl, isSshAccessError, joinPath, parseCloneDepth, validateClone } from "../clone";
import { outgoingQuery } from "../remoteUi";

describe("cloneDirName", () => {
  it("derives the folder git would create", () => {
    expect(cloneDirName("https://github.com/user/repo.git")).toBe("repo");
    expect(cloneDirName("https://github.com/user/repo")).toBe("repo");
    expect(cloneDirName("https://github.com/user/repo/")).toBe("repo");
    expect(cloneDirName("git@github.com:user/my-lib.git")).toBe("my-lib");
    expect(cloneDirName("ssh://git@host:2222/group/sub/proj.git")).toBe("proj");
    expect(cloneDirName("/srv/git/local.git/")).toBe("local");
    expect(cloneDirName("https://host/a/b.git?ref=x")).toBe("b");
    expect(cloneDirName("  ")).toBe("");
  });
});

describe("joinPath / validateClone", () => {
  it("joins with a single separator", () => {
    expect(joinPath("/Users/me/dev/", "repo")).toBe("/Users/me/dev/repo");
    expect(joinPath("", "repo")).toBe("repo");
    expect(joinPath("/x", "")).toBe("/x");
  });
  it("requires a URL and an absolute directory", () => {
    expect(validateClone("", "/a")).toMatch(/URL/);
    expect(validateClone("--upload-pack=x", "/a")).toMatch(/Invalid/);
    expect(validateClone("https://h/r a", "/a")).toMatch(/spaces/);
    expect(validateClone("https://h/r", "")).toMatch(/directory/i);
    expect(validateClone("https://h/r", "rel/dir")).toMatch(/absolute/);
    expect(validateClone("https://h/r", "/abs/r")).toBeNull();
  });
  it("accepts UNC directories as the Windows picker writes them", () => {
    expect(validateClone("https://h/r", "\\\\wsl.localhost\\Ubuntu\\opt\\apps\\code")).toBeNull();
    expect(validateClone("https://h/r", "\\\\server\\share\\dev")).toBeNull();
    expect(validateClone("https://h/r", "//wsl.localhost/Ubuntu/opt/apps/code")).toBeNull();
    expect(validateClone("https://h/r", "C:\\dev")).toBeNull();
  });
});

describe("parseCloneDepth", () => {
  it("accepts positive Git depths only", () => {
    expect(parseCloneDepth("1")).toBe(1);
    expect(parseCloneDepth(" 25 ")).toBe(25);
    expect(parseCloneDepth("0")).toBeNull();
    expect(parseCloneDepth("1.5")).toBeNull();
    expect(parseCloneDepth("abc")).toBeNull();
    expect(parseCloneDepth("4294967296")).toBeNull();
  });
});

describe("outgoingQuery", () => {
  it("uses the upstream range when tracked", () => {
    expect(outgoingQuery("origin/main")).toEqual({
      branch: "HEAD",
      range: "@{u}..HEAD",
      limit: 1000,
    });
    expect(outgoingQuery(null).range).toBeNull();
  });
});

describe("httpsCloneUrl", () => {
  it("turns SSH addresses of hosting services into HTTPS", () => {
    expect(httpsCloneUrl("git@github.com:l0ng-ai/opengui.git")).toBe("https://github.com/l0ng-ai/opengui.git");
    expect(httpsCloneUrl("git@github.com:12345/repo.git")).toBe("https://github.com/12345/repo.git");
    expect(httpsCloneUrl("ssh://git@gitlab.com/group/sub/app.git")).toBe("https://gitlab.com/group/sub/app.git");
    expect(httpsCloneUrl("ssh://git@github.com:22/12345/repo.git")).toBe("https://github.com/12345/repo.git");
  });
  it("leaves HTTPS, self-hosted, and malformed addresses alone", () => {
    expect(httpsCloneUrl("https://github.com/o/r.git")).toBeNull();
    expect(httpsCloneUrl("git@git.example.com:o/r.git")).toBeNull();
    expect(httpsCloneUrl("git@github.com/o/r.git")).toBeNull();
    expect(httpsCloneUrl("git@github.com:")).toBeNull();
  });
});

describe("isSshAccessError", () => {
  it("recognises refused keys and hidden repositories", () => {
    expect(isSshAccessError("ERROR: Repository not found.\nfatal: Could not read from remote repository.")).toBe(true);
    expect(isSshAccessError("git@github.com: Permission denied (publickey).")).toBe(true);
    expect(isSshAccessError("fatal: destination path 'x' already exists")).toBe(false);
  });
});
