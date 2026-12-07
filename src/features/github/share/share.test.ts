import { describe, expect, it } from "vitest";
import {
  containingRoot,
  defaultRepositoryName,
  githubRemote,
  remoteHost,
  remoteNameProblem,
  remotePath,
  repositoryNameProblem,
} from "./model";

describe("repository names", () => {
  it("derives a valid default from the folder name", () => {
    expect(defaultRepositoryName("My Project (copy)")).toBe("My-Project-copy");
    expect(defaultRepositoryName("示例")).toBe("project");
    expect(repositoryNameProblem(defaultRepositoryName("a b"))).toBeNull();
  });

  it("rejects names GitHub would refuse", () => {
    expect(repositoryNameProblem(" ")).toBe("Enter a repository name");
    expect(repositoryNameProblem("a b")).not.toBeNull();
    expect(repositoryNameProblem("..")).toBe("This name is reserved");
    expect(repositoryNameProblem("x".repeat(101))).toBe("The name is too long");
    expect(repositoryNameProblem("demo.app_1-x")).toBeNull();
  });

  it("rejects taken and malformed remote names", () => {
    expect(remoteNameProblem("origin", ["origin"])).toBe("Remote origin already exists");
    expect(remoteNameProblem("a b", [])).toBe("Not a valid remote name");
    expect(remoteNameProblem("-x", [])).toBe("Not a valid remote name");
    expect(remoteNameProblem("github", ["origin"])).toBeNull();
  });
});

describe("remote matching", () => {
  it("reads the host of https, ssh and scp-style URLs", () => {
    expect(remoteHost("https://GitHub.com/o/r.git")).toBe("github.com");
    expect(remoteHost("https://user:tok@github.com/o/r")).toBe("github.com");
    expect(remoteHost("ssh://git@ssh.github.com:443/o/r.git")).toBe("ssh.github.com");
    expect(remoteHost("git@github.com:o/r.git")).toBe("github.com");
    expect(remoteHost("file:///tmp/r.git")).toBeNull();
    expect(remoteHost("/tmp/r.git")).toBeNull();
    expect(remoteHost("C:/repos/r.git")).toBeNull();
  });

  it("finds the remote on the signed-in GitHub server", () => {
    const remotes = [
      { name: "upstream", url: "https://gitlab.com/o/r.git" },
      { name: "gh", url: "git@ssh.github.com:o/r.git" },
    ];
    expect(githubRemote(remotes, "github.com")?.name).toBe("gh");
    expect(githubRemote(remotes, "ghe.example.com")).toBeNull();
    expect(remotePath("git@github.com:octo/demo.git")).toBe("octo/demo");
    expect(remotePath("https://github.com/octo/demo/")).toBe("octo/demo");
  });
});

describe("containingRoot", () => {
  it("finds the repository the project folder lies in, the closest one first", () => {
    const roots = ["/w/mono", "/w/mono/tools", "/w/other"];
    expect(containingRoot("/w/mono/tools/cli", roots)).toBe("/w/mono/tools");
    expect(containingRoot("/w/mono/web/", roots)).toBe("/w/mono");
    expect(containingRoot("/w/monorepo", roots)).toBeNull();
    expect(containingRoot("C:\\w\\app\\sub", ["C:\\w\\app"])).toBe("C:\\w\\app");
  });
});
