import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileEntry } from "@/bindings";
import { commands } from "@/bindings";
import { EditorState } from "@codemirror/state";
import {
  maybeEditorService,
  provideEditorService,
  registerProjectViewRoot,
  type EditorService,
  type ProjectViewRootEntry,
} from "@/workbench/contributions";
import { invalidateVirtualDocuments, virtualDocument } from "@/platform/virtualDocs";
import { toBase64 } from "@/platform/base64";

vi.mock("@/workbench/messages", () => ({
  confirm: async () => true,
  confirmChecked: async () => ({ checked: false }),
  ask: async () => ({ button: "cancel", checked: false }),
}));
const navigationOrigin = vi.hoisted(() => ({ path: null as string | null }));
vi.mock("@/editor/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/api")>()),
  libraryNavigationOrigin: () => navigationOrigin.path,
}));
vi.mock("@/editor/refactor", () => ({
  fileUsages: async () => ({ status: "ok", usages: [] }),
  askUsagesDetected: async () => "cancel",
  viewUsages: () => {},
}));

const { MemoryFs, setProjectFsForTests } = await import("./fs");
const { DEFAULT_TREE_OPTIONS, buildModel, isLibKey, pathOfKey, visibleInfo, withExtraRoots } = await import("./model");
const { menuGroupContext } = await import("./contextMenu");
const {
  canRevealInProjectTree,
  currentModel,
  initProjectTree,
  isReadOnlyPath,
  loadDir,
  revealPath,
  setViewMode,
  useProjectTree,
} = await import("./store");
const { beginRename, commitEditing, deleteSelection } = await import("./operations");
const { selectInProjectView } = await import("./actions");

const entry = (path: string, kind: "file" | "dir" = "file"): FileEntry => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  path,
  kind,
  size: 0,
  mtimeMs: 1,
  ignored: false,
  excluded: false,
  hidden: false,
});

describe("withExtraRoots", () => {
  it("appends contributed roots after the project root with their own children", () => {
    const listings = new Map([
      ["/p", [entry("/p/a.txt")]],
      ["/data/scratches", [entry("/data/scratches/scratch.java")]],
    ]);
    const base = buildModel({ path: "/p", name: "proj" }, listings, DEFAULT_TREE_OPTIONS);
    const m = withExtraRoots(
      base,
      [{ path: "/data/scratches", label: "Scratches", icon: "scratches" }],
      listings,
      DEFAULT_TREE_OPTIONS,
    );
    expect(m.roots.map((r) => [r.label, r.root, r.icon])).toEqual([
      ["proj", true, undefined],
      ["Scratches", true, "scratches"],
    ]);
    expect(m.children.get("/data/scratches")!.map((n) => n.label)).toEqual(["scratch.java"]);
    expect(m.keyOfPath.get("/data/scratches/scratch.java")).toBe("/data/scratches/scratch.java");
    // The base model is untouched.
    expect(base.roots).toHaveLength(1);
  });

  it("shows a file node that expands, with virtual leaves that are never files", () => {
    const base = buildModel({ path: "/p", name: "proj" }, new Map(), DEFAULT_TREE_OPTIONS);
    const m = withExtraRoots(
      base,
      [
        {
          id: "sln",
          label: "Solution",
          icon: "x",
          children: [
            {
              label: "App",
              icon: "x",
              path: "/s/App/App.csproj",
              file: true,
              children: [
                {
                  id: "deps",
                  label: "Dependencies",
                  icon: "x",
                  children: [{ label: "Pkg", detail: "1.0", icon: "x", leaf: true }],
                },
              ],
            },
          ],
        },
      ],
      new Map(),
      DEFAULT_TREE_OPTIONS,
    );
    const app = m.children.get("\0group:sln")![0]!;
    expect([app.label, app.dir, app.path]).toEqual(["App", false, "/s/App/App.csproj"]);
    expect(menuGroupContext([app])).toEqual({ paths: ["/s/App/App.csproj"], dirs: [false] });
    const deps = m.children.get(app.key)![0]!;
    expect(deps.group).toBe(true);
    const pkg = m.children.get(deps.key)![0]!;
    expect([pkg.label, pkg.detail, pkg.dir, pkg.group]).toEqual(["Pkg", "1.0", false, true]);
  });

  it("returns the model itself without extra roots", () => {
    const base = buildModel({ path: "/p", name: "proj" }, new Map(), DEFAULT_TREE_OPTIONS);
    expect(withExtraRoots(base, [], new Map(), DEFAULT_TREE_OPTIONS)).toBe(base);
  });
});

describe("project view with a scratches root", () => {
  let unregister = () => {};
  beforeEach(() => {
    localStorage.clear();
    const fs = new MemoryFs({ "/p/README.md": "x", "/data/scratches/scratch.py": "x" }, "/p");
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "proj");
    unregister = registerProjectViewRoot({
      id: "scratches",
      label: "Scratches",
      icon: "scratches",
      path: "/data/scratches",
    });
  });
  afterEach(() => {
    unregister();
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  const scratchLabels = () => (currentModel().children.get("/data/scratches") ?? []).map((n) => n.label);

  it("lists, reveals, renames and deletes scratch files", async () => {
    await loadDir("/data/scratches");
    expect(currentModel().roots.map((r) => r.label)).toEqual(["proj", "Scratches"]);
    expect(scratchLabels()).toEqual(["scratch.py"]);

    expect(revealPath("/data/scratches/scratch.py")).toBe(true);
    expect(useProjectTree.getState().expanded.has("/data/scratches")).toBe(true);

    beginRename(currentModel().byKey.get("/data/scratches/scratch.py")!);
    expect(await commitEditing("notes.py")).toBe(true);
    expect(scratchLabels()).toEqual(["notes.py"]);

    await deleteSelection([currentModel().byKey.get("/data/scratches/notes.py")!]);
    expect(scratchLabels()).toEqual([]);
  });

  it("never deletes the scratches root itself", async () => {
    await loadDir("/data/scratches");
    await deleteSelection([currentModel().byKey.get("/data/scratches")!]);
    expect(scratchLabels()).toEqual(["scratch.py"]);
  });
});

describe("project view with External Libraries", () => {
  const JAR = "/m2/spring-boot-4.1.1.jar";
  const CLASS = `${JAR}!/org/springframework/boot/SpringApplication.class`;
  let unregister = () => {};
  beforeEach(() => {
    localStorage.clear();
    setProjectFsForTests(new MemoryFs({ "/p/pom.xml": "x", [CLASS]: "x" }, "/p"), "/p");
    initProjectTree("/p", "proj");
    unregister = registerProjectViewRoot({
      id: "externalLibraries",
      label: "External Libraries",
      icon: "library",
      readOnly: true,
      children: [
        {
          label: "< Maven: spring-boot >",
          icon: "maven-project",
          children: [{ label: "spring-boot-4.1.1.jar", icon: "file-archive", path: `${JAR}!` }],
        },
      ],
    });
  });
  afterEach(() => {
    unregister();
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  it.each([
    ["the archive entry", CLASS],
    [
      "a jdtls class",
      "jdt://contents/spring-boot-4.1.1.jar/org.springframework.boot/SpringApplication.class?=demo/%5C/m2%5C/spring-boot-4.1.1.jar%3Corg.springframework.boot%28SpringApplication.class",
    ],
    ["a Kotlin LSP class", `jar:///m2/spring-boot-4.1.1.jar!/org/springframework/boot/SpringApplication.class`],
  ])("reveals %s inside its jar", (_, path) => {
    expect(revealPath(path)).toBe(true);
    const { expanded, revealRequest } = useProjectTree.getState();
    expect(revealRequest?.path).toBe(CLASS);
    expect([...expanded].some((k) => k.endsWith(`${JAR}!/org/springframework/boot`))).toBe(true);
  });

  it("leaves classes of unlisted jars alone", () => {
    expect(revealPath("jar:///elsewhere/x.jar!/p/C.class")).toBe(false);
  });
});

describe("library reveal root selection", () => {
  const GRADLE = "/g/caches/modules-2/files-2.1/org.example/a/1.0";
  let unregister = () => {};
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    unregister();
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  it.each([
    {
      name: "an archive entry inside the project",
      requested: "/p/lib/a.jar!/x/A.class",
      roots: ["/p/lib/a.jar!"],
      expected: "/p/lib/a.jar!/x/A.class",
    },
    {
      name: "a jdtls class inside the project",
      requested: "jdt://contents/a.jar/x/A.class?=p/%5C/p%5C/lib%5C/a.jar%3Cx%28A.class",
      roots: ["/p/lib/a.jar!"],
      expected: "/p/lib/a.jar!/x/A.class",
    },
    {
      name: "a jar URI inside a workspace member",
      requested: "jar:file:///member/lib/a.jar!/x/A.class",
      roots: ["/member/lib/a.jar!"],
      members: ["/member"],
      expected: "/member/lib/a.jar!/x/A.class",
    },
    {
      name: "JDK 8 sources after an unregistered rt.jar under the JDK home",
      requested:
        "jdt://contents/rt.jar/java.lang/String.class?=p/%5C/jdk8%5C/jre%5C/lib%5C/rt.jar%3Cjava.lang%28String.class",
      roots: ["/jdk8", "/jdk8/src.zip!"],
      expected: "/jdk8/src.zip!/java/lang/String.java",
    },
    {
      name: "the first registered archive candidate before JDK 8 sources",
      requested:
        "jdt://contents/rt.jar/java.lang/String.class?=p/%5C/jdk8%5C/jre%5C/lib%5C/rt.jar%3Cjava.lang%28String.class",
      roots: ["/jdk8", "/jdk8/src.zip!", "/jdk8/jre/lib/rt.jar!"],
      expected: "/jdk8/jre/lib/rt.jar!/java/lang/String.class",
    },
    {
      name: "a Gradle sources jar with a different binary hash directory",
      requested: `jar:file://${GRADLE}/sourceHash/a-1.0-sources.jar!/x/A.java`,
      roots: ["/g", `${GRADLE}/binaryHash/a-1.0.jar!`],
      expected: `${GRADLE}/binaryHash/a-1.0.jar!/x/A.class`,
    },
    {
      name: "the exact Gradle sources archive before its binary fallback",
      requested: `jar:file://${GRADLE}/sourceHash/a-1.0-sources.jar!/x/A.java`,
      roots: [`${GRADLE}/binaryHash/a-1.0.jar!`, `${GRADLE}/sourceHash/a-1.0-sources.jar!`],
      expected: `${GRADLE}/sourceHash/a-1.0-sources.jar!/x/A.java`,
    },
    {
      name: "an unregistered archive inside a broader library folder",
      requested: "jar:file:///jdk8/jre/lib/rt.jar!/java/lang/String.class",
      roots: ["/jdk8"],
      expected: null,
    },
  ])("reveals only registered archives: $name", async ({ requested, roots, members, expected }) => {
    setProjectFsForTests(new MemoryFs({ "/p/pom.xml": "x", ...(expected ? { [expected]: "x" } : {}) }, "/p"), "/p");
    initProjectTree("/p", "proj", members);
    unregister = registerProjectViewRoot({
      id: "externalLibraries",
      label: "External Libraries",
      icon: "library",
      readOnly: true,
      children: [
        {
          label: "Libraries",
          icon: "library",
          children: roots.map((path) => ({ label: path, icon: "library", path })),
        },
      ],
    });

    expect(revealPath(requested)).toBe(expected !== null);
    expect(useProjectTree.getState().revealRequest?.path ?? null).toBe(expected);
    if (!expected) return;
    const root = expected.slice(0, expected.indexOf("!/") + 1);
    const rootKey = currentModel().keyOfPath.get(root)!;
    expect(rootKey).not.toBe(root);
    expect(useProjectTree.getState().expanded.has(rootKey)).toBe(true);
    await vi.waitFor(() => {
      const model = currentModel();
      const key = model.keyOfPath.get(expected)!;
      expect(visibleInfo(model, useProjectTree.getState().expanded).visible.has(key)).toBe(true);
    });
  });

  it.each([
    { name: "the project", requested: "jar:file:///p/lib/a.jar!/x/A.class", members: undefined },
    { name: "a workspace member", requested: "/member/lib/a.jar!/x/A.class", members: ["/member"] },
  ])("reveals an unregistered archive inside $name in place, below its folder", ({ requested, members }) => {
    setProjectFsForTests(new MemoryFs({ "/p/pom.xml": "x" }, "/p"), "/p");
    initProjectTree("/p", "proj", members);
    const entry = requested.replace("jar:file://", "");
    const archive = entry.slice(0, entry.indexOf("!/"));
    expect(revealPath(requested)).toBe(true);
    const { expanded, revealRequest } = useProjectTree.getState();
    expect(revealRequest?.path).toBe(entry);
    expect(expanded.has(archive)).toBe(true);
    expect(expanded.has(`${archive}!/x`)).toBe(true);
  });

  it("matches a Windows archive root registered with backslashes", () => {
    setProjectFsForTests(new MemoryFs({ "C:/p/pom.xml": "x" }, "C:/p"), "C:/p");
    initProjectTree("C:/p", "proj");
    const root = "C:\\m2\\a.jar!";
    unregister = registerProjectViewRoot({
      id: "externalLibraries",
      label: "External Libraries",
      icon: "library",
      readOnly: true,
      children: [{ label: "Libraries", icon: "library", children: [{ label: "a.jar", icon: "library", path: root }] }],
    });

    expect(revealPath("jar:file:///C:/m2/a.jar!/x/A.class")).toBe(true);
    expect(useProjectTree.getState().revealRequest?.path).toBe("C:/m2/a.jar!/x/A.class");
  });
});

describe("library files in java-analyzer's cache", () => {
  const CACHE = "/Users/me/Library/Caches/java-analyzer/sources";
  const LIST = `${CACHE}/src/0123456789abcdef/java/util/List.java`;
  const FOO = `${CACHE}/src/fedcba9876543210/org/demo/Foo.java`;
  const BAR = `${CACHE}/stubs/00112233aabbccdd/org/demo/Bar.java`;
  const BAZ = `${CACHE}/stubs/44556677eeff0011/org/demo/Baz.java`;
  // A sources jar attached in Project Structure is listed too; jdtls still selects the class.
  const ROOTS = [
    "/jdk17/lib/src.zip!",
    "/jdk21/lib/src.zip!",
    "/m2/foo-1.0.jar!",
    "/m2/foo-2.0.jar!",
    "/m2/foo-2.0-sources.jar!",
    "/m2/bar-1.0.jar!",
    "/libs/classes",
  ];
  type Origin = { archive: string; entry: string; binaryArchive: string | null; decompiled: boolean };
  const ORIGINS: Record<string, Origin> = {
    [LIST]: {
      archive: "/jdk21/lib/src.zip",
      entry: "java.base/java/util/List.java",
      binaryArchive: "/jdk21/lib/modules",
      decompiled: false,
    },
    [FOO]: {
      archive: "/m2/foo-2.0-sources.jar",
      entry: "org/demo/Foo.java",
      binaryArchive: "/m2/foo-2.0.jar",
      decompiled: false,
    },
    [BAR]: { archive: "/m2/bar-1.0.jar", entry: "org/demo/Bar.class", binaryArchive: null, decompiled: true },
    [BAZ]: { archive: "/libs/classes", entry: "org/demo/Baz.class", binaryArchive: null, decompiled: true },
  };
  let unregister = () => {};
  beforeEach(() => {
    localStorage.clear();
    setProjectFsForTests(new MemoryFs({ "/p/pom.xml": "x" }, "/p"), "/p");
    initProjectTree("/p", "proj");
    unregister = registerProjectViewRoot({
      id: "externalLibraries",
      label: "External Libraries",
      icon: "library",
      readOnly: true,
      children: [
        {
          label: "Libraries",
          icon: "library",
          children: ROOTS.map((path) => ({ label: path, icon: "library", path })),
        },
      ],
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    unregister();
    setProjectFsForTests(null);
    initProjectTree(null);
  });
  const answer = (origin: (path: string) => Promise<Origin | null>) =>
    vi
      .spyOn(commands, "lspLibrarySourceOrigin")
      .mockImplementation(async (path) => ({ status: "ok", data: await origin(path) }));

  it.each([
    ["a JDK class in its own JDK's src.zip", LIST, "/jdk21/lib/src.zip!/java.base/java/util/List.java"],
    ["a dependency class in the binary jar of its version", FOO, "/m2/foo-2.0.jar!/org/demo/Foo.class"],
    ["a generated stub's class in its jar", BAR, "/m2/bar-1.0.jar!/org/demo/Bar.class"],
    ["a generated stub's class in its class directory", BAZ, "/libs/classes/org/demo/Baz.class"],
  ])("selects %s", async (_, path, expected) => {
    const origin = answer(async (p) => ORIGINS[p] ?? null);
    expect(revealPath(path, true)).toBe(false);
    await vi.waitFor(() => expect(useProjectTree.getState().revealRequest?.path).toBe(expected));
    expect(origin).toHaveBeenCalledWith(path);
    expect(useProjectTree.getState().revealRequest?.focus).toBe(true);
  });

  it.each([
    ["has no origin for the file", async () => null],
    ["fails", async () => Promise.reject(new Error("server gone"))],
    [
      "names an archive the Project view does not list",
      async () => ({ ...ORIGINS[FOO]!, archive: "/m2/foo-3.0-sources.jar", binaryArchive: "/m2/foo-3.0.jar" }),
    ],
  ])("leaves the Project view alone when the server %s", async (_, origin) => {
    const asked = answer(origin);
    expect(revealPath(FOO)).toBe(false);
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(useProjectTree.getState().revealRequest).toBeNull();
  });

  it("drops an answer that arrives after another file was revealed", async () => {
    let finish!: (o: Origin) => void;
    answer(() => new Promise((resolve) => (finish = resolve)));
    revealPath(FOO);
    expect(revealPath("/p/pom.xml")).toBe(true);
    finish(ORIGINS[FOO]!);
    await new Promise((r) => setTimeout(r, 0));
    expect(useProjectTree.getState().revealRequest?.path).toBe("/p/pom.xml");
  });

  it("drops an answer that arrives after the project changed", async () => {
    let finish!: (o: Origin) => void;
    answer(() => new Promise((resolve) => (finish = resolve)));
    revealPath(FOO);
    initProjectTree("/p", "proj");
    finish(ORIGINS[FOO]!);
    await new Promise((r) => setTimeout(r, 0));
    expect(useProjectTree.getState().revealRequest).toBeNull();
  });

  it("resolves jdtls and jar URIs without asking", () => {
    const asked = answer(async () => null);
    expect(
      revealPath("jdt://contents/foo-1.0.jar/org.demo/Foo.class?=p/%5C/m2%5C/foo-1.0.jar%3Corg.demo%28Foo.class"),
    ).toBe(true);
    expect(useProjectTree.getState().revealRequest?.path).toBe("/m2/foo-1.0.jar!/org/demo/Foo.class");
    expect(asked).not.toHaveBeenCalled();
  });

  const registerJdkModuleRoot = () => {
    const root = "/jdk21/lib/src.zip!/java.base";
    unregister();
    unregister = registerProjectViewRoot({
      id: "externalLibraries",
      label: "External Libraries",
      icon: "library",
      readOnly: true,
      children: [
        {
          label: "Libraries",
          icon: "library",
          children: [{ label: "java.base", icon: "library", path: root }],
        },
      ],
    });
    return root;
  };

  it("reveals a JDK module source from a jdt URI when src.zip is listed per module", () => {
    const root = registerJdkModuleRoot();
    const asked = answer(async () => null);
    const uri =
      "jdt://contents/java.base/java.lang/String.class?=p/%5C/jdk21%5C/lib%5C/jrt-fs.jar%3Cjava.lang%28String.class";
    expect(revealPath(uri)).toBe(true);
    expect(useProjectTree.getState().revealRequest?.path).toBe(`${root}/java/lang/String.java`);
    expect(asked).not.toHaveBeenCalled();
  });

  it("reveals a materialized JDK source when src.zip is listed per module", async () => {
    const root = registerJdkModuleRoot();
    const materialized = "/Users/me/Caches/java-analyzer/sources/src/abcdef0123456789/java/lang/String.java";
    answer(async (p) =>
      p === materialized
        ? {
            archive: "/jdk21/lib/src.zip",
            entry: "java.base/java/lang/String.java",
            binaryArchive: null,
            decompiled: false,
          }
        : null,
    );
    expect(revealPath(materialized, true)).toBe(false);
    await vi.waitFor(() => expect(useProjectTree.getState().revealRequest?.path).toBe(`${root}/java/lang/String.java`));
  });

  it("does not ask for virtual or untitled .java URIs", () => {
    const asked = answer(async () => null);
    expect(revealPath("jar:///elsewhere/unlisted.jar!/org/demo/Foo.java")).toBe(false);
    expect(revealPath("git-revision:deadbeef/src/Main.java")).toBe(false);
    expect(revealPath("untitled:Scratch.java")).toBe(false);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe("withExtraRoots file leaves", () => {
  const listings = new Map([
    ["/p", [entry("/p/App.csproj"), entry("/p/src", "dir")]],
    ["/p/src", [entry("/p/src/App.csproj"), entry("/p/src/lib.cs")]],
  ]);
  const base = () => buildModel({ path: "/p", name: "proj" }, listings, DEFAULT_TREE_OPTIONS);

  it("shows a contributed file leaf beside the same file in its folder", () => {
    const m = withExtraRoots(
      base(),
      [
        {
          id: "dotnetSolution:/p/App.sln",
          label: "Solution 'App'",
          icon: "project-dotnet",
          beforeProject: true,
          children: [{ label: "App", icon: "project-dotnet", path: "/p/src/App.csproj", file: true }],
        },
      ],
      listings,
      DEFAULT_TREE_OPTIONS,
    );
    // beforeProject lists the group above the project, like a gradle module group.
    expect(m.roots.map((r) => [r.label, r.root, r.group])).toEqual([
      ["Solution 'App'", true, true],
      ["proj", true, undefined],
    ]);
    const leaf = m.children.get(m.roots[0]!.key)![0]!;
    expect([leaf.label, leaf.dir, leaf.path, leaf.entry]).toEqual(["App", false, "/p/src/App.csproj", null]);
    // Namespaced key: the same file shows in its folder and `pathOfKey` resolves the real path.
    expect(isLibKey(leaf.key)).toBe(true);
    expect(pathOfKey(leaf.key)).toBe("/p/src/App.csproj");
    const inFolder = m.byKey.get("/p/src/App.csproj")!;
    expect(inFolder.dir).toBe(false);
    expect(leaf.key).not.toBe(inFolder.key);
    expect(m.children.get("/p/src")!.map((n) => n.label)).toContain("App.csproj");
    expect(m.keyOfPath.get("/p/src/App.csproj")).toBe("/p/src/App.csproj");
  });

  it("shows a standalone file leaf as a root of its own", () => {
    const m = withExtraRoots(
      base(),
      [
        {
          id: "dotnetProject:/p/App.csproj",
          label: "App",
          icon: "project-dotnet",
          path: "/p/App.csproj",
          file: true,
        },
      ],
      listings,
      DEFAULT_TREE_OPTIONS,
    );
    const leaf = m.roots[1]!;
    expect([leaf.label, leaf.dir, leaf.root, leaf.group]).toEqual(["App", false, true, undefined]);
    expect(pathOfKey(leaf.key)).toBe("/p/App.csproj");
    expect(m.children.get("/p")!.map((n) => n.label)).toContain("App.csproj");
    expect(m.keyOfPath.get("/p/App.csproj")).toBe("/p/App.csproj");
  });

  it("resolves a virtual leaf's menu context like a real file node", () => {
    const m = withExtraRoots(
      base(),
      [
        {
          id: "dotnetSolution:/p/App.sln",
          label: "Solution 'App'",
          icon: "project-dotnet",
          children: [{ label: "App", icon: "project-dotnet", path: "/p/src/App.csproj", file: true }],
        },
      ],
      listings,
      DEFAULT_TREE_OPTIONS,
    );
    const leaf = m.children.get(m.roots[1]!.key)![0]!;
    const inFolder = m.byKey.get("/p/src/App.csproj")!;
    // What contributed menu groups (run/debug, build/restore/clean) see.
    expect(menuGroupContext([leaf])).toEqual({ paths: ["/p/src/App.csproj"], dirs: [false] });
    expect(menuGroupContext([leaf])).toEqual(menuGroupContext([inFolder]));
  });
});

describe("project view with a solution group of file leaves", () => {
  let unregister = () => {};
  beforeEach(() => {
    localStorage.clear();
    const fs = new MemoryFs({ "/p/App.sln": "x", "/p/src/App.csproj": "x", "/p/src/Program.cs": "x" }, "/p");
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "proj");
    unregister = registerProjectViewRoot({
      id: "dotnetSolution:/p/App.sln",
      label: "Solution 'App'",
      icon: "project-dotnet",
      beforeProject: true,
      children: [{ label: "App", icon: "project-dotnet", path: "/p/src/App.csproj", file: true }],
    });
  });
  afterEach(() => {
    unregister();
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  it("lists the solution above the project with its leaf resolving like the real file", async () => {
    await loadDir("/p");
    await loadDir("/p/src");
    const model = currentModel();
    expect(model.roots.map((r) => r.label)).toEqual(["Solution 'App'", "proj"]);
    const leaf = model.children.get(model.roots[0]!.key)![0]!;
    expect([leaf.dir, leaf.path]).toEqual([false, "/p/src/App.csproj"]);
    expect(pathOfKey(leaf.key)).toBe("/p/src/App.csproj");
    expect(menuGroupContext([leaf])).toEqual(menuGroupContext([model.byKey.get("/p/src/App.csproj")!]));
    expect(model.keyOfPath.get("/p/src/App.csproj")).toBe("/p/src/App.csproj");
  });
});

describe("solution project folders with Dependencies, bin/obj exclusion, and Select Opened File", () => {
  let unregister = () => {};
  const deps = {
    id: "dependencies",
    label: "Dependencies",
    icon: "library",
    children: [
      {
        id: "packages",
        label: "Packages",
        icon: "package",
        children: [{ label: "Serilog", detail: "4.0.0", icon: "package", leaf: true }],
      },
    ],
  };

  beforeEach(() => {
    localStorage.clear();
    const fs = new MemoryFs(
      {
        "/p/App.sln": "x",
        "/p/README.md": "readme",
        "/p/src/App/App.csproj": "<Project />",
        "/p/src/App/Program.cs": "class Program {}",
        "/p/src/App/Models/Order.cs": "class Order {}",
        "/p/src/App/bin/Debug/App.dll": "bin",
        "/p/src/App/obj/project.assets.json": "obj",
      },
      "/p",
    );
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "proj");
    unregister = registerProjectViewRoot({
      id: "dotnetSolution:/p/App.sln",
      label: "Solution 'App'",
      icon: "project-dotnet",
      menuPath: "/p/App.sln",
      beforeProject: true,
      children: [
        {
          id: "folder:Services",
          label: "Services",
          icon: "folder",
          children: [
            {
              id: "dotnetProject:/p/src/App/App.csproj",
              label: "App",
              icon: "project-dotnet",
              path: "/p/src/App",
              menuPath: "/p/src/App/App.csproj",
              excludeNames: ["bin", "obj"],
              children: [deps],
            },
            { label: "README.md", icon: "file", path: "/p/README.md", file: true },
          ],
        },
      ],
    });
  });

  afterEach(() => {
    setViewMode("project");
    unregister();
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  it("sorts a linked file among the project's files by name, as Rider does", async () => {
    unregister();
    unregister = registerProjectViewRoot({
      id: "dotnetProject:/p/src/App/App.csproj",
      label: "App",
      icon: "project-dotnet",
      path: "/p/src/App",
      menuPath: "/p/src/App/App.csproj",
      beforeProject: true,
      excludeNames: ["bin", "obj"],
      children: [deps, { label: "stylecop.json", icon: "json", path: "/p/stylecop.json", file: true }],
    });
    await loadDir("/p");
    await loadDir("/p/src");
    await loadDir("/p/src/App");
    const model = currentModel();
    const app = model.roots.find((r) => r.label === "App")!;
    expect(model.children.get(app.key)!.map((k) => k.label)).toEqual([
      "Dependencies",
      "Models",
      "App.csproj",
      "Program.cs",
      "stylecop.json",
    ]);
  });

  it("defers loading until expanded, then shows Dependencies first and omits bin and obj", async () => {
    const initial = currentModel();
    const sln = initial.roots[0]!;
    const folder = initial.children.get(sln.key)![0]!;
    const app = initial.children.get(folder.key)![0]!;
    expect([app.label, app.dir, app.path, app.readOnly]).toEqual(["App", true, "/p/src/App", undefined]);
    expect(isLibKey(app.key)).toBe(true);
    expect(pathOfKey(app.key)).toBe("/p/src/App");
    expect(menuGroupContext([app])).toEqual({ paths: ["/p/src/App/App.csproj"], dirs: [false] });
    // Before /p/src/App is loaded, expanding App marks it pending so the folder listing loads.
    expect(initial.children.get(app.key)).toBeUndefined();
    const infoBefore = visibleInfo(initial, new Set([sln.key, folder.key, app.key]));
    expect(infoBefore.pending).toContain("/p/src/App");

    await loadDir("/p");
    await loadDir("/p/src");
    await loadDir("/p/src/App");
    const loaded = currentModel();
    const kids = loaded.children.get(app.key)!;
    expect(kids.map((k) => k.label)).toEqual(["Dependencies", "Models", "App.csproj", "Program.cs"]);
    expect(kids[0]!.group).toBe(true);
    const program = kids.find((k) => k.label === "Program.cs")!;
    expect([program.dir, program.path, program.readOnly]).toEqual([false, "/p/src/App/Program.cs", undefined]);
    expect(isReadOnlyPath(program.key)).toBe(false);
    expect(isReadOnlyPath(program.path)).toBe(false);
    // The plain folder tree below (where `src/App` compacts under key `/p/src`) still lists bin and obj.
    expect(loaded.children.get("/p/src")!.map((k) => k.label)).toContain("bin");
    expect(loaded.children.get("/p/src")!.map((k) => k.label)).toContain("obj");
  });

  it("reveals an opened file inside the solution tree via Select Opened File", async () => {
    expect(revealPath("/p/src/App/Models/Order.cs")).toBe(true);
    await vi.waitFor(() => {
      const model = currentModel();
      const key = model.keyOfPath.get("/p/src/App/Models/Order.cs");
      expect(key).toBeDefined();
      expect(isLibKey(key!)).toBe(true);
      expect(pathOfKey(key!)).toBe("/p/src/App/Models/Order.cs");
      expect(visibleInfo(model, useProjectTree.getState().expanded).visible.has(key!)).toBe(true);
    });
  });

  it("falls back to the folder tree for excluded bin/obj files, non-project files, and Project Files mode", async () => {
    expect(revealPath("/p/src/App/bin/Debug/App.dll")).toBe(true);
    await vi.waitFor(() => {
      const model = currentModel();
      const key = model.keyOfPath.get("/p/src/App/bin/Debug/App.dll");
      expect(key).toBe("/p/src/App/bin/Debug/App.dll");
      expect(visibleInfo(model, useProjectTree.getState().expanded).visible.has(key!)).toBe(true);
    });

    expect(revealPath("/p/README.md")).toBe(true);
    await vi.waitFor(() => {
      const model = currentModel();
      const key = model.keyOfPath.get("/p/README.md");
      expect(key).toBe("/p/README.md");
      expect(visibleInfo(model, useProjectTree.getState().expanded).visible.has(key!)).toBe(true);
    });

    setViewMode("projectFiles");
    expect(revealPath("/p/src/App/Models/Order.cs")).toBe(true);
    await vi.waitFor(() => {
      const model = currentModel();
      const key = model.keyOfPath.get("/p/src/App/Models/Order.cs");
      expect(key).toBe("/p/src/App/Models/Order.cs");
      expect(visibleInfo(model, useProjectTree.getState().expanded).visible.has(key!)).toBe(true);
    });
  });

  it("lists only the names a project includes, and reveals the rest in the project folder", async () => {
    unregister();
    const fs = new MemoryFs(
      {
        "/p/App.csproj": "<Project />",
        "/p/Program.cs": "class P {}",
        "/p/.idea/workspace.xml": "<project />",
      },
      "/p",
    );
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "proj");
    unregister = registerProjectViewRoot({
      id: "dotnetProject:/p/App.csproj",
      label: "App",
      icon: "project-dotnet",
      path: "/p",
      menuPath: "/p/App.csproj",
      beforeProject: true,
      excludeNames: ["bin", "obj"],
      includeNames: ["program.CS"],
    });
    expect(revealPath("/p/Program.cs")).toBe(true);
    await vi.waitFor(() => {
      const key = currentModel().keyOfPath.get("/p/Program.cs");
      expect(key && isLibKey(key)).toBe(true);
    });
    const listed = [...currentModel().byKey.values()].filter((n) => isLibKey(n.key) && !n.root).map((n) => n.label);
    expect(listed).toEqual(["Program.cs"]);
    expect(revealPath("/p/App.csproj")).toBe(true);
    await vi.waitFor(() => expect(currentModel().keyOfPath.get("/p/App.csproj")).toBe("/p/App.csproj"));
  });

  it("filters direct children by includeNames and includePrefixes for scoped roots", async () => {
    unregister();
    const fs = new MemoryFs(
      {
        "/p/README.md": "x",
        "/data/consoles/db/pg/console.sql": "select 1;",
        "/data/consoles/db/pg.sales/console.sql": "select 2;",
        "/data/consoles/db/other/console.sql": "select 3;",
      },
      "/p",
    );
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "proj");
    unregister = registerProjectViewRoot({
      id: "db-consoles",
      label: "Database Consoles",
      icon: "db-consoles",
      path: "/data/consoles/db",
      scope: "scratches",
      includeNames: ["pg"],
      includePrefixes: ["pg."],
    });
    await loadDir("/data/consoles/db");
    const children = (currentModel().children.get("/data/consoles/db") ?? []).map((n) => n.label);
    expect(children).toEqual(["pg", "pg.sales"]);
    expect(revealPath("/data/consoles/db/pg.sales/console.sql")).toBe(true);
    expect(revealPath("/data/consoles/db/other/console.sql")).toBe(false);
  });

  it("reveals files inside a standalone project sitting at the repository root", async () => {
    unregister();
    const fs = new MemoryFs({ "/p/App.csproj": "<Project />", "/p/Program.cs": "class P {}" }, "/p");
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "proj");
    unregister = registerProjectViewRoot({
      id: "dotnetProject:/p/App.csproj",
      label: "App",
      icon: "project-dotnet",
      path: "/p",
      menuPath: "/p/App.csproj",
      beforeProject: true,
      excludeNames: ["bin", "obj"],
    });
    expect(revealPath("/p/Program.cs")).toBe(true);
    await vi.waitFor(() => {
      const model = currentModel();
      const key = model.keyOfPath.get("/p/Program.cs");
      expect(key).toBeDefined();
      expect(isLibKey(key!)).toBe(true);
      expect(visibleInfo(model, useProjectTree.getState().expanded).visible.has(key!)).toBe(true);
    });
  });
});

describe("legacy kotlin-language-server temporary library copies", () => {
  const JDK_LOCAL_DATE = "/jdk21/lib/src.zip!/java.base/java/time/LocalDate.java";
  const JDK8_STRING = "/jdk8/jre/lib/rt.jar!/java/lang/String.class";
  const KOTLIN_COLLECTIONS = "/m2/kotlin-stdlib-2.0.0.jar!/kotlin/collections/CollectionsKt.class";
  const KOTLIN_COLLECTIONS_SRC = "/m2/kotlin-stdlib-2.0.0-sources.jar!/kotlin/collections/Collections.kt";
  const DEMO_A = "/m2/demo-1.0.jar!/org/demo/A.class";
  const DEMO_A1 = "/m2/demo-1.0.jar!/org/demo/A1.class";
  const CLASS_DIR_HELPER = "/libs/classes/org/demo/Helper.class";
  const ROOTS = [
    "/jdk21/lib/src.zip!",
    "/jdk8/jre/lib/rt.jar!",
    "/m2/kotlin-stdlib-2.0.0-sources.jar!",
    "/m2/kotlin-stdlib-2.0.0.jar!",
    "/m2/demo-1.0.jar!",
    "/libs/classes",
  ];
  let unregister = () => {};

  beforeEach(() => {
    localStorage.clear();
    setProjectFsForTests(
      new MemoryFs(
        {
          "/p/build.gradle.kts": "plugins {}",
          "/p/src/LocalDate1643.java": "package app; class LocalDate1643 {}",
          [JDK_LOCAL_DATE]: "package java.time; public final class LocalDate {}",
          [JDK8_STRING]: "class",
          [KOTLIN_COLLECTIONS]: "class",
          [KOTLIN_COLLECTIONS_SRC]: "package kotlin.collections",
          [DEMO_A]: "class",
          [DEMO_A1]: "class",
          [CLASS_DIR_HELPER]: "class",
        },
        "/p",
      ),
      "/p",
    );
    initProjectTree("/p", "proj");
    unregister = registerProjectViewRoot({
      id: "externalLibraries",
      label: "External Libraries",
      icon: "library",
      readOnly: true,
      children: [
        {
          label: "Libraries",
          icon: "library",
          children: ROOTS.map((path) => ({ label: path, icon: "library", path })),
        },
      ],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    unregister();
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  const mockTempFiles = (contents: Record<string, string>) =>
    vi.spyOn(commands, "fsReadText").mockImplementation(async (path) => {
      const text = contents[path];
      if (text !== undefined) return { status: "ok", data: text };
      return { status: "error", error: { kind: "notFound", message: `${path} not found` } };
    });

  it("reveals a macOS temp JDK copy inside modular JDK 9+ src.zip", async () => {
    const temp = "/private/var/folders/gx/T/kotlinlangserver1146/LocalDate1643.java";
    const read = mockTempFiles({ [temp]: "package java.time;\npublic final class LocalDate {}" });
    const origin = vi.spyOn(commands, "lspLibrarySourceOrigin");

    expect(revealPath(temp, true)).toBe(false);
    await vi.waitFor(() => {
      expect(useProjectTree.getState().revealRequest).toMatchObject({ path: JDK_LOCAL_DATE, focus: true });
      const model = currentModel();
      const key = model.keyOfPath.get(JDK_LOCAL_DATE);
      expect(key).toBeDefined();
      expect(visibleInfo(model, useProjectTree.getState().expanded).visible.has(key!)).toBe(true);
    });
    expect(read).toHaveBeenCalledWith(temp);
    expect(origin).not.toHaveBeenCalled();
  });

  it("reveals Linux and Windows temp copies, preferring binary jars over sources jars", async () => {
    const linuxKt = "/tmp/kotlinlangserver9988/Collections1643.kt";
    const winJava = "C:\\Users\\me\\AppData\\Local\\Temp\\kotlinlangserver55\\String42.java";
    mockTempFiles({
      [linuxKt]: '@file:JvmName("CollectionsKt")\npackage kotlin.collections\nfun listOf() = Unit',
      [winJava]: "package java.lang;\npublic final class String {}",
    });

    expect(revealPath(linuxKt)).toBe(false);
    await vi.waitFor(() => expect(useProjectTree.getState().revealRequest?.path).toBe(KOTLIN_COLLECTIONS));

    expect(revealPath(winJava)).toBe(false);
    await vi.waitFor(() => expect(useProjectTree.getState().revealRequest?.path).toBe(JDK8_STRING));
  });

  it("disambiguates numeric-suffix collisions using declared types and finds class-directory libraries", async () => {
    const tempA = "/var/tmp/kotlinlangserver7/A1234.java";
    const tempHelper = "/tmp/kotlinlangserver7/Helper99.java";
    mockTempFiles({
      [tempA]: "package org.demo;\npublic class A {}",
      [tempHelper]: "package org.demo;\npublic class Helper {}",
    });

    expect(revealPath(tempA)).toBe(false);
    await vi.waitFor(() => expect(useProjectTree.getState().revealRequest?.path).toBe(DEMO_A));

    expect(revealPath(tempHelper)).toBe(false);
    await vi.waitFor(() => expect(useProjectTree.getState().revealRequest?.path).toBe(CLASS_DIR_HELPER));
  });

  it("leaves regular project files and non-matching or stale temp copies alone", async () => {
    const read = mockTempFiles({
      "/tmp/kotlinlangserver7/Missing123.java": "package com.unknown;\npublic class Missing {}",
    });
    // Regular project file with trailing digits resolves directly in the project tree without reading temp sources.
    expect(revealPath("/p/src/LocalDate1643.java")).toBe(true);
    expect(useProjectTree.getState().revealRequest?.path).toBe("/p/src/LocalDate1643.java");
    expect(read).not.toHaveBeenCalled();

    // Unlisted package leaves the tree alone.
    initProjectTree("/p", "proj");
    expect(revealPath("/tmp/kotlinlangserver7/Missing123.java")).toBe(false);
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(useProjectTree.getState().revealRequest).toBeNull();

    // Late answer after another reveal is dropped.
    let finish!: (res: { status: "ok"; data: string }) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    revealPath("/tmp/kotlinlangserver7/LocalDate1643.java");
    expect(revealPath("/p/build.gradle.kts")).toBe(true);
    finish({ status: "ok", data: "package java.time;\npublic final class LocalDate {}" });
    await new Promise((r) => setTimeout(r, 0));
    expect(useProjectTree.getState().revealRequest?.path).toBe("/p/build.gradle.kts");
  });
});

const coreRefId = encodeURIComponent("/p/src/Core/Core.csproj");
const stjAnalyzerId = encodeURIComponent("/sdk/System.Text.Json.SourceGeneration.dll");

/** A .NET project's Dependencies node, as the .NET feature registers it. */
const deps: ProjectViewRootEntry & { children: ProjectViewRootEntry[] } = {
  id: "dependencies",
  label: "Dependencies",
  icon: "library",
  children: [
    {
      id: "packages",
      label: "Packages",
      icon: "package",
      children: [
        { label: "Newtonsoft.Json", detail: "13.0.3", icon: "package", leaf: true },
        { label: "System.Text.Json", detail: "9.0.0", icon: "package", leaf: true },
      ],
    },
    {
      id: "projects",
      label: "Projects",
      icon: "project-dotnet",
      children: [{ id: coreRefId, label: "Core", icon: "project-dotnet", leaf: true }],
    },
    {
      id: "frameworks",
      label: "Frameworks",
      icon: "library",
      children: [
        { label: "Microsoft.NETCore.App", icon: "library", leaf: true },
        { label: "Microsoft.AspNetCore.App", icon: "library", leaf: true },
      ],
    },
    {
      id: "analyzers",
      label: "Analyzers",
      icon: "library",
      children: [{ id: stjAnalyzerId, label: "System.Text.Json.SourceGeneration.dll", icon: "library", leaf: true }],
    },
  ],
};

describe("C# decompiled and source-generated URIs in .NET Dependencies", () => {
  let unregister = () => {};
  beforeEach(() => {
    localStorage.clear();
    invalidateVirtualDocuments();
    setProjectFsForTests(
      new MemoryFs(
        {
          "/p/App.sln": "x",
          "/p/src/App/App.csproj": "<Project />",
          "/p/src/App/Program.cs": "class Program {}",
          "/p/src/Core/Core.csproj": "<Project />",
        },
        "/p",
      ),
      "/p",
    );
    initProjectTree("/p", "proj");
    unregister = registerProjectViewRoot({
      id: "dotnetSolution:/p/App.sln",
      label: "Solution 'App'",
      icon: "project-dotnet",
      menuPath: "/p/App.sln",
      beforeProject: true,
      children: [
        {
          id: "folder:Services",
          label: "Services",
          icon: "folder",
          children: [
            {
              id: "dotnetProject:/p/src/App/App.csproj",
              label: "App",
              icon: "project-dotnet",
              path: "/p/src/App",
              menuPath: "/p/src/App/App.csproj",
              excludeNames: ["bin", "obj"],
              children: [deps],
            },
            {
              id: "dotnetProject:/p/src/Core/Core.csproj",
              label: "Core",
              icon: "project-dotnet",
              path: "/p/src/Core",
              menuPath: "/p/src/Core/Core.csproj",
              excludeNames: ["bin", "obj"],
            },
          ],
        },
      ],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    invalidateVirtualDocuments();
    setViewMode("project");
    unregister();
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  it.each([
    [
      "a NuGet package from a modern decompiled URI",
      "csharp:/p/src/App/App.csproj/decompiled/Newtonsoft.Json.JsonConvert.cs",
      "Newtonsoft.Json",
    ],
    [
      "a direct System.* package ahead of Microsoft.NETCore.App",
      "csharp:/p/src/App/App.csproj/decompiled/System.Text.Json.JsonSerializer.cs",
      "System.Text.Json",
    ],
    [
      "a BCL type under Microsoft.NETCore.App",
      "csharp:/p/src/App/App.csproj/decompiled/System.String.cs",
      "Microsoft.NETCore.App",
    ],
    [
      "a legacy metadata URI under Microsoft.NETCore.App",
      "csharp:/metadata/projects/App/assemblies/System.Runtime/symbols/System.String.cs",
      "Microsoft.NETCore.App",
    ],
    ["a referenced project under Projects", "csharp:/p/src/App/App.csproj/decompiled/Core.Helper.cs", "Core"],
    [
      "a source-generated file under Analyzers",
      "csharp:/p/src/App/App.csproj/generated/System.Text.Json.SourceGeneration/JsonSourceGenerator/MyContext.g.cs",
      "System.Text.Json.SourceGeneration.dll",
    ],
    [
      "an unlisted transitive assembly on the Dependencies group",
      "csharp:/p/src/App/App.csproj/decompiled/SomeTransitive.Type.cs",
      "Dependencies",
    ],
  ])("reveals %s", async (_, uri, expectedLabel) => {
    expect(canRevealInProjectTree(uri)).toBe(true);
    expect(revealPath(uri, true)).toBe(true);
    await vi.waitFor(() => {
      const targetKey = useProjectTree.getState().revealRequest?.path;
      expect(targetKey).toBeDefined();
      const model = currentModel();
      const node = model.byKey.get(targetKey!);
      expect(node?.label).toBe(expectedLabel);
      expect(visibleInfo(model, useProjectTree.getState().expanded).visible.has(targetKey!)).toBe(true);
    });
  });

  it("uses the cached csharp/metadata assembly name when the symbol namespace differs", async () => {
    const uri = "csharp:/p/src/App/App.csproj/decompiled/Internal.CustomType.cs";
    vi.spyOn(commands, "lspVirtualDocument").mockResolvedValueOnce({
      status: "ok",
      data: {
        uri,
        text: "namespace Internal { public class CustomType {} }",
        languageId: "csharp",
        title: "Internal.CustomType.cs",
        description: "Core",
        decompiled: true,
        encoding: "utf-8",
        hasBom: false,
        canReloadEncoding: false,
      },
    });
    await virtualDocument(uri);
    expect(revealPath(uri)).toBe(true);
    await vi.waitFor(() => {
      const key = useProjectTree.getState().revealRequest?.path;
      expect(key).toBeDefined();
      expect(currentModel().byKey.get(key!)?.label).toBe("Core");
      expect(visibleInfo(currentModel(), useProjectTree.getState().expanded).visible.has(key!)).toBe(true);
    });
  });

  it("reveals Windows percent-encoded csharp URIs under standalone projects", async () => {
    unregister();
    setProjectFsForTests(
      new MemoryFs({ "D:/My Game/Game.csproj": "<Project />", "D:/My Game/Player.cs": "x" }, "D:/My Game"),
      "D:/My Game",
    );
    initProjectTree("D:/My Game", "My Game");
    unregister = registerProjectViewRoot({
      id: "dotnetProject:D:/My Game/Game.csproj",
      label: "Game",
      icon: "project-dotnet",
      path: "D:/My Game",
      menuPath: "D:/My Game/Game.csproj",
      beforeProject: true,
      excludeNames: ["bin", "obj"],
      children: [
        {
          id: "dependencies",
          label: "Dependencies",
          icon: "library",
          children: [
            {
              id: "packages",
              label: "Packages",
              icon: "package",
              children: [{ label: "UnityEngine.CoreModule", icon: "package", leaf: true }],
            },
          ],
        },
      ],
    });
    const uri = "csharp:/D:/My%20Game/Game.csproj/decompiled/UnityEngine.CoreModule.MonoBehaviour.cs";
    expect(revealPath(uri)).toBe(true);
    await vi.waitFor(() => {
      const key = useProjectTree.getState().revealRequest?.path;
      expect(key).toBeDefined();
      expect(currentModel().byKey.get(key!)?.label).toBe("UnityEngine.CoreModule");
      expect(visibleInfo(currentModel(), useProjectTree.getState().expanded).visible.has(key!)).toBe(true);
    });
  });

  it("returns false for unknown projects, projects without Dependencies, and Project Files mode", () => {
    expect(revealPath("csharp:/elsewhere/Other.csproj/decompiled/System.String.cs")).toBe(false);
    expect(revealPath("csharp:/metadata/projects/Unknown/assemblies/System.Runtime/symbols/System.String.cs")).toBe(
      false,
    );
    // Core has no Dependencies subtree registered.
    expect(revealPath("csharp:/p/src/Core/Core.csproj/decompiled/System.String.cs")).toBe(false);
    // Project Files mode omits solution/Dependencies roots.
    setViewMode("projectFiles");
    expect(revealPath("csharp:/p/src/App/App.csproj/decompiled/System.String.cs")).toBe(false);
    expect(useProjectTree.getState().revealRequest).toBeNull();
  });
});

describe("Select Opened File on a type Roslyn decompiled", () => {
  const ROSLYN = "/private/var/folders/lj/T/MetadataAsSource/ff96/DecompilationMetadataAsSourceFileProvider/540c";
  const NUGET_HEADER =
    "#region Assembly Newtonsoft.Json, Version=13.0.0.0\n// /Users/me/.nuget/packages/newtonsoft.json/13.0.3/lib/net6.0/Newtonsoft.Json.dll\n#endregion\nnamespace Newtonsoft.Json;";
  const csproj = (name: string) => `/p/src/${name}/${name}.csproj`;
  /** A .NET project node with these groups under its Dependencies. */
  const project = (name: string, groups: ProjectViewRootEntry[] = deps.children): ProjectViewRootEntry => ({
    id: `dotnetProject:${csproj(name)}`,
    label: name,
    icon: "project-dotnet",
    path: `/p/src/${name}`,
    menuPath: csproj(name),
    children: [{ ...deps, children: groups }],
  });
  let unregister = () => {};

  beforeEach(() => {
    localStorage.clear();
    setProjectFsForTests(
      new MemoryFs(
        Object.fromEntries(
          ["App.sln", ...["Api", "Web", "Tests", "Infra", "Logging"].map((name) => `src/${name}/${name}.csproj`)].map(
            (file) => [`/p/${file}`, "<Project />"],
          ),
        ),
        "/p",
      ),
      "/p",
    );
    initProjectTree("/p", "proj");
    unregister = registerProjectViewRoot({
      id: "dotnetSolution:/p/App.sln",
      label: "Solution 'App'",
      icon: "project-dotnet",
      menuPath: "/p/App.sln",
      beforeProject: true,
      view: "solution",
      generated: true,
      children: [project("Api"), project("Web")],
    });
    // A .NET project: its projects' Dependencies are in the Solution pane only.
    useProjectTree.setState({ dotnet: true });
  });

  afterEach(() => {
    navigationOrigin.path = null;
    setViewMode("project");
    vi.restoreAllMocks();
    unregister();
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  /** The start of the file on disk, as `fsReadRange` returns it. */
  const header = (text: string) => {
    const bytes = new TextEncoder().encode(text);
    return vi.spyOn(commands, "fsReadRange").mockResolvedValue({
      status: "ok",
      data: { offset: 0, total: bytes.length, data: toBase64(bytes) },
    } as never);
  };

  /** The label of the node Select Opened File selected from the Project pane, and the project it sits in. */
  const revealed = async (path: string, atOnce = false) => {
    useProjectTree.setState({ revealRequest: null });
    setViewMode("project");
    // Read from disk, the header selects the node later; from the open editor, at once.
    expect(selectInProjectView(path, false)).toBe(atOnce);
    expect(useProjectTree.getState().mode).toBe("solution");
    await vi.waitFor(() => expect(useProjectTree.getState().revealRequest).not.toBeNull());
    const key = useProjectTree.getState().revealRequest!.path;
    const model = currentModel();
    expect(visibleInfo(model, useProjectTree.getState().expanded).visible.has(key)).toBe(true);
    const owner = ["Api", "Web"].find((name) => key.includes(`/p/src/${name}/${name}.csproj`));
    return [model.byKey.get(key)?.label, owner];
  };

  it("selects the package its header names, in the first project that lists it", async () => {
    header(NUGET_HEADER);
    expect(await revealed(`${ROSLYN}/JsonConvert.cs`)).toEqual(["Newtonsoft.Json", "Api"]);
  });

  it("selects the package in the project the navigation started from", async () => {
    header(NUGET_HEADER);
    navigationOrigin.path = "/p/src/Web/Startup.cs";
    expect(await revealed(`${ROSLYN}/JsonConvert.cs`)).toEqual(["Newtonsoft.Json", "Web"]);
  });

  it("selects the framework for a type from a NuGet targeting pack", async () => {
    header(
      "#region Assembly System.Runtime, Version=10.0.0.0\n// /Users/me/.nuget/packages/microsoft.netcore.app.ref/10.0.15/ref/net10.0/System.Runtime.dll\n#endregion\nnamespace System;",
    );
    expect(await revealed(`${ROSLYN}/Char.cs`)).toEqual(["Microsoft.NETCore.App", "Api"]);
  });

  it("selects the framework for a type from the SDK's targeting pack", async () => {
    header(
      "#region Assembly System.Runtime, Version=10.0.0.0\n// /usr/local/share/dotnet/packs/Microsoft.NETCore.App.Ref/10.0.0/ref/net10.0/System.Runtime.dll\n#endregion\nnamespace System;",
    );
    expect(await revealed(`${ROSLYN}/String.cs`)).toEqual(["Microsoft.NETCore.App", "Api"]);
  });

  describe("a type of a framework's targeting pack, in projects without that framework", () => {
    // The Rider case: an API project (no ASP.NET Core) gets Microsoft.Extensions.Logging.Abstractions
    // through its Logging project's package; a test project lists Microsoft.Extensions.Logging.
    const ASPNET_HEADER =
      "#region Assembly Microsoft.Extensions.Logging.Abstractions, Version=10.0.0.0\n// /Users/me/.nuget/packages/microsoft.aspnetcore.app.ref/10.0.15/ref/net10.0/Microsoft.Extensions.Logging.Abstractions.dll\n#endregion\nnamespace Microsoft.Extensions.Logging;";
    const group = (id: string, label: string, children: ProjectViewRootEntry[]): ProjectViewRootEntry => ({
      id,
      label,
      icon: "library",
      children,
    });
    const leaf = (label: string, id?: string): ProjectViewRootEntry => ({
      ...(id && { id }),
      label,
      icon: "library",
      leaf: true,
    });
    const projectRef = (name: string) => leaf(name, encodeURIComponent(csproj(name)));
    const netcore = group("frameworks", "Frameworks", [leaf("Microsoft.NETCore.App")]);
    let unregisterSolution = () => {};

    beforeEach(() => {
      unregister();
      unregisterSolution = registerProjectViewRoot({
        id: "dotnetSolution:/p/App.sln",
        label: "Solution 'App'",
        icon: "project-dotnet",
        menuPath: "/p/App.sln",
        beforeProject: true,
        view: "solution",
        generated: true,
        children: [
          project("Tests", [group("packages", "Packages", [leaf("Microsoft.Extensions.Logging")]), netcore]),
          project("Api", [group("projects", "Projects", [projectRef("Infra")]), netcore]),
          project("Infra", [group("projects", "Projects", [projectRef("Logging")]), netcore]),
          project("Logging", [
            group("packages", "Packages", [
              leaf("Microsoft.Extensions.Logging"),
              leaf("Microsoft.Extensions.Logging.Abstractions"),
            ]),
            netcore,
          ]),
          project("Web", [
            group("frameworks", "Frameworks", [leaf("Microsoft.NETCore.App"), leaf("Microsoft.AspNetCore.App")]),
          ]),
        ],
      });
      header(ASPNET_HEADER);
    });

    afterEach(() => unregisterSolution());

    /** The selected node's label and its project. */
    const selected = async (from: string | null) => {
      navigationOrigin.path = from;
      useProjectTree.setState({ revealRequest: null });
      setViewMode("project");
      selectInProjectView(`${ROSLYN}/LoggerMessageAttribute.cs`, false);
      await vi.waitFor(() => expect(useProjectTree.getState().revealRequest).not.toBeNull());
      const key = useProjectTree.getState().revealRequest!.path;
      return [currentModel().byKey.get(key)?.label, /\/p\/src\/(\w+)\//.exec(key)?.[1]];
    };

    it("selects the package that brings the assembly in the navigation's own project", async () => {
      expect(await selected("/p/src/Logging/LoggerMessages.cs")).toEqual([
        "Microsoft.Extensions.Logging.Abstractions",
        "Logging",
      ]);
    });

    it("selects the framework in a project that references it", async () => {
      expect(await selected("/p/src/Web/Program.cs")).toEqual(["Microsoft.AspNetCore.App", "Web"]);
    });

    it("stays in the navigation's project: selects the project reference that brings the assembly", async () => {
      expect(await selected("/p/src/Api/LoggerMessages.cs")).toEqual(["Infra", "Api"]);
    });

    it("without a navigation, selects the surest match, not the first project with a similar name", async () => {
      expect(await selected(null)).toEqual(["Microsoft.AspNetCore.App", "Web"]);
    });
  });

  it("reads the header from the open editor, not the file", async () => {
    const read = vi.spyOn(commands, "fsReadRange");
    const path = `${ROSLYN}/JsonConvert.cs`;
    const previous = maybeEditorService();
    provideEditorService({
      lastTextEditor: () => ({ path, state: EditorState.create({ doc: NUGET_HEADER }) }),
    } as unknown as EditorService);
    try {
      expect(await revealed(path, true)).toEqual(["Newtonsoft.Json", "Api"]);
      expect(read).not.toHaveBeenCalled();
    } finally {
      provideEditorService(previous as EditorService);
    }
  });

  it("reads nothing from disk outside the Solution pane, which alone lists Dependencies", () => {
    const read = header(NUGET_HEADER);
    setViewMode("project");
    expect(revealPath(`${ROSLYN}/JsonConvert.cs`)).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it("is a place Select In can show in a .NET project, so the file does not open in Finder", () => {
    expect(canRevealInProjectTree(`${ROSLYN}/JsonConvert.cs`)).toBe(true);
    // Elsewhere no pane shows it: Select In opens it outside.
    useProjectTree.setState({ dotnet: false });
    expect(canRevealInProjectTree(`${ROSLYN}/JsonConvert.cs`)).toBe(false);
  });
});
