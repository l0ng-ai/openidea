import { beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ scopeFiles: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  call: <T>(p: Promise<T>) => p,
  commands: ipc,
}));

const { useProject } = await import("@/platform/project");
const { useProjectRoots } = await import("@/platform/projectRoots");
const { SCOPE_FILES_LIMIT, scopeFiles } = await import("./scopeFiles");

const APP = "/p/src/main/java/com/acme/App.java";
const TEST = "/p/src/test/java/com/acme/AppTest.java";
const README = "/p/README.md";

beforeEach(() => {
  ipc.scopeFiles.mockReset().mockResolvedValue({ paths: [README, APP, TEST], truncated: false });
  useProject.setState({
    project: { name: "p", root: "/p", trusted: true } as never,
    settings: {
      scopes: [
        { name: "Docs", pattern: "file:*.md" },
        { name: "Bare", pattern: "*.md" },
        { name: "Acme", pattern: "src:com.acme..*" },
        { name: "Acme and docs", pattern: "$Acme || $Docs" },
        { name: "Not tests", pattern: "!$Tests" },
        { name: "Empty", pattern: " " },
      ],
    } as never,
  });
  useProjectRoots.setState({
    root: "/p",
    detected: [
      { path: "src/main/java", kind: "source", detectedFrom: "pom.xml" },
      { path: "src/test/java", kind: "test", detectedFrom: "pom.xml" },
    ],
  });
});

describe("files of a scope pane", () => {
  it("come from the backend for file patterns", async () => {
    ipc.scopeFiles.mockResolvedValue({ paths: [README], truncated: true });
    expect(await scopeFiles("Docs")).toEqual({ paths: [README], truncated: true });
    expect(ipc.scopeFiles).toHaveBeenLastCalledWith("file:*.md", SCOPE_FILES_LIMIT);
    // The backend also reads a pattern without `file:`.
    await scopeFiles("Bare");
    expect(ipc.scopeFiles).toHaveBeenLastCalledWith("*.md", SCOPE_FILES_LIMIT);
  });

  it("are matched by package and by other scopes", async () => {
    expect((await scopeFiles("Acme"))?.paths).toEqual([APP]);
    expect((await scopeFiles("Acme and docs"))?.paths).toEqual([README, APP]);
    expect((await scopeFiles("Not tests"))?.paths).toEqual([README, APP]);
  });

  it("are cut at the limit", async () => {
    const many = Array.from({ length: SCOPE_FILES_LIMIT + 1 }, (_, i) => `/p/src/main/java/com/acme/C${i}.java`);
    ipc.scopeFiles.mockResolvedValue({ paths: many, truncated: false });
    const found = await scopeFiles("Acme");
    expect(found?.paths).toHaveLength(SCOPE_FILES_LIMIT);
    expect(found?.truncated).toBe(true);
  });

  it("stop being looked for once outdated", async () => {
    const paths = Array.from({ length: 12000 }, (_, i) => `/p/src/main/java/com/acme/C${i}.java`);
    ipc.scopeFiles.mockResolvedValue({ paths, truncated: false });
    let asked = 0;
    expect(await scopeFiles("Acme", () => ++asked > 1)).toBeNull();
    expect(asked).toBe(2);
  });

  it("are none for an empty or missing scope", async () => {
    expect(await scopeFiles("Empty")).toEqual({ paths: [], truncated: false });
    expect(await scopeFiles("Gone")).toEqual({ paths: [], truncated: false });
    expect(ipc.scopeFiles).not.toHaveBeenCalled();
  });
});
