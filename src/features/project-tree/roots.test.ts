import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RootFolder } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import { useBuildPresentation } from "@/platform/projectPresentation";
import { useProjectRoots } from "@/platform/projectRoots";
import type { MenuItem } from "@/ui";
import { newMenuItems } from "./contextMenu";
import { folderKind } from "./folderKind";
import { MemoryFs, setProjectFsForTests } from "./fs";
import { beginNewPackage, checkEditingName, commitEditing } from "./operations";
import { packageKindAt } from "./packages";
import { packageSegments } from "./paths";
import { initProjectTree, loadDir, selectModel, useProjectTree } from "./store";

const root = (path: string, kind: RootFolder["kind"], detectedFrom: string | null): RootFolder => ({
  path,
  kind,
  detectedFrom,
});

const MAVEN: RootFolder[] = [
  root("src/main/java", "source", "pom.xml"),
  root("src/test/java", "test", "pom.xml"),
  root("src/test/resources", "testResources", "pom.xml"),
  root("target", "excluded", "pom.xml"),
];

describe("folder icons", () => {
  it("follow detected and marked roots", () => {
    const kind = (rel: string, excluded = false) => folderKind({ path: `/p/${rel}`, excluded }, MAVEN, "/p");
    expect(kind("src/main/java")).toBe("source");
    expect(kind("src/test/java")).toBe("test");
    expect(kind("src/test/resources")).toBe("testResources");
    expect(kind("target")).toBe("excluded");
    expect(kind("src")).toBe("plain");
    expect(kind("docs", true)).toBe("excluded");
    expect(kind(".github")).toBe("github");
  });
});

describe("New › Package", () => {
  it("is offered inside JVM source roots and Python modules", () => {
    const py = [root("py/src", "source", "py/pyproject.toml")];
    expect(packageKindAt("src/main/java/com", MAVEN)).toBe("jvm");
    expect(packageKindAt("src/test/java", MAVEN)).toBe("jvm");
    expect(packageKindAt("src/test/resources", MAVEN)).toBeNull();
    expect(packageKindAt("target", MAVEN)).toBeNull();
    expect(packageKindAt("gen/kotlin/x", [root("gen/kotlin", "source", null)])).toBe("jvm");
    // Source sets reported by a Gradle sync, including ones outside `src/*/java`.
    expect(packageKindAt("src/gen/com", [root("src/gen", "source", "Gradle")])).toBe("jvm");
    expect(packageKindAt("lib/src/gen/com", [root("lib/src/gen", "source", "lib/Gradle")])).toBe("jvm");
    expect(packageKindAt("app/source/com", [root("app/source", "source", "app/.classpath")])).toBe("jvm");
    expect(packageKindAt("py/src/app", py)).toBe("python");
    expect(packageKindAt("py", py)).toBe("python");
    expect(packageKindAt("web", py)).toBeNull();
    // An unmarked Python root still leaves the module a Python module.
    expect(packageKindAt("py/src", [], py)).toBe("python");
  });

  it("is offered inside a root marked by hand in a Maven or Gradle module", () => {
    const marked = [...MAVEN, root("src", "source", null), root("tools/gen", "test", null)];
    expect(packageKindAt("src/com", marked)).toBe("jvm");
    try {
      useBuildPresentation.setState({ modules: new Map([["", "maven"]]) });
      expect(packageKindAt("src", marked)).toBe("jvm");
      expect(packageKindAt("src/com/wyh", marked)).toBe("jvm");
      expect(packageKindAt("tools/gen", marked)).toBe("jvm");
      useBuildPresentation.setState({ modules: new Map([["app", "gradle"]]) });
      expect(packageKindAt("src", marked)).toBe("jvm");
      expect(packageKindAt("app/src", [root("app/src", "source", null)])).toBe("jvm");
      // Resources roots stay plain directories.
      expect(packageKindAt("app/res", [root("app/res", "resources", null)])).toBeNull();
    } finally {
      useBuildPresentation.setState({ modules: new Map() });
    }
  });

  it("keeps the default layout a Gradle sync reports", () => {
    // Package in java roots, Directory in resources, as before.
    const synced = [
      root("src/main/java", "source", "Gradle"),
      root("src/main/resources", "resources", "Gradle"),
      root("src/test/java", "test", "Gradle"),
      root("src/test/resources", "testResources", "Gradle"),
      root("build", "excluded", "Gradle"),
    ];
    expect(packageKindAt("src/main/java/com", synced)).toBe("jvm");
    expect(packageKindAt("src/test/java/com", synced)).toBe("jvm");
    expect(packageKindAt("src/main/resources/com", synced)).toBeNull();
    expect(packageKindAt("src/test/resources/com", synced)).toBeNull();
    expect(packageKindAt("build/classes", synced)).toBeNull();
  });

  it("offers packages in the marked src of an empty project without claiming other languages", () => {
    expect(packageKindAt("src", [root("src", "source", null)])).toBe("jvm");
    expect(packageKindAt("src/com/example", [root("src", "source", null)])).toBe("jvm");
    expect(packageKindAt("src", [root("src", "resources", null)])).toBeNull();
    expect(packageKindAt("src", [root("src", "source", "Cargo.toml")])).toBeNull();
    expect(packageKindAt("src", [root("src", "source", null)], [root("src", "source", "package.json")])).toBeNull();
    expect(packageKindAt("src", [root("src", "source", null)], [root("src", "source", "pyproject.toml")])).toBe(
      "python",
    );
  });

  it("keeps a nested non-Python module out of a root-level Python project", () => {
    // The roots detection reports for a root `pyproject.toml` next to `frontend/package.json`.
    const mixed = [
      root("src", "source", "pyproject.toml"),
      root("frontend/src", "source", "frontend/package.json"),
      root("frontend/node_modules", "excluded", "frontend/package.json"),
    ];
    expect(packageKindAt("frontend/src/components", mixed)).toBeNull();
    expect(packageKindAt("src/app", mixed)).toBe("python");
    expect(packageKindAt("scripts", mixed)).toBe("python");
  });

  it("keeps Python packages next to a nested package.json outside its roots", () => {
    // A Django app folder with its own `package.json` for front-end tooling.
    const django = [root("", "source", "pyproject.toml"), root("web/node_modules", "excluded", "web/package.json")];
    expect(packageKindAt("web/blog", django)).toBe("python");
    expect(packageKindAt("web", django)).toBe("python");
  });

  it("keeps a nested Gradle module's other folders out of a root-level Python project", () => {
    const mixed = [
      root("src", "source", "pyproject.toml"),
      root("app/src/main/java", "source", "app/Gradle"),
      root("app/src/main/resources", "resources", "app/Gradle"),
      root("app/build", "excluded", "app/Gradle"),
    ];
    expect(packageKindAt("app", mixed)).toBeNull();
    expect(packageKindAt("app/docs", mixed)).toBeNull();
    expect(packageKindAt("app/src/main/resources/static", mixed)).toBeNull();
    expect(packageKindAt("app/src/main/java/com", mixed)).toBe("jvm");
    expect(packageKindAt("app/docs", [], mixed)).toBeNull();
    expect(packageKindAt("scripts", mixed)).toBe("python");
    // A Python module nested inside the Gradle module is still Python.
    const tools = [...mixed, root("app/tools/src", "source", "app/tools/pyproject.toml")];
    expect(packageKindAt("app/tools/scripts", tools)).toBe("python");
    // Before a sync only the module's build output may be detected; the build model knows the module.
    const unsynced = [root("src", "source", "pyproject.toml"), root("app/build", "excluded", "app/build.gradle.kts")];
    expect(packageKindAt("app/docs", unsynced)).toBeNull();
    const eclipse = [root("src", "source", "pyproject.toml"), root("legacy/src", "source", "legacy/.classpath")];
    expect(packageKindAt("legacy/docs", eclipse)).toBeNull();
    const plain = [root("src", "source", "pyproject.toml")];
    expect(packageKindAt("app/docs", plain, [], new Map([["app", "gradle"]]))).toBeNull();
    expect(packageKindAt("app/docs", plain, [], new Map([["", "maven"]]))).toBe("python");
  });

  it("leaves non-JVM nested projects and hand-marked JVM roots as they were", () => {
    const sameDir = [root("src", "source", "pyproject.toml"), root("public", "resources", "package.json")];
    expect(packageKindAt("public/icons", sameDir)).toBeNull();
    const unity = [
      root("src", "source", "pyproject.toml"),
      root("game/Assets", "source", "game/ProjectSettings/ProjectVersion.txt"),
    ];
    expect(packageKindAt("game/Assets/Scripts", unity)).toBeNull();
    const django = [
      root("", "source", "pyproject.toml"),
      root("web/public", "resources", "web/package.json"),
      root("web/node_modules", "excluded", "web/package.json"),
    ];
    expect(packageKindAt("web/blog", django)).toBe("python");
    // A root marked by hand in a Maven module before its sync still offers Package.
    expect(packageKindAt("tools/gen", [...MAVEN, root("tools/gen", "test", null)])).toBe("jvm");
  });

  it("validates dotted package names", () => {
    expect(packageSegments("com.acme.util", "jvm")).toEqual({ segments: ["com", "acme", "util"], error: null });
    expect(packageSegments("com..x", "jvm").error).toMatch(/Not a valid package name/);
    expect(packageSegments("com.class", "jvm").error).toMatch(/Not a valid package name/);
    expect(packageSegments("my-app", "python").error).toMatch(/Not a valid package name/);
    expect(packageSegments("lambda", "python").error).toMatch(/Not a valid package name/);
    expect(packageSegments(" ", "python").error).toBe("Name cannot be empty");
  });
});

describe("creating packages", () => {
  let fs: MemoryFs;
  beforeEach(() => {
    fs = new MemoryFs({ "/p/src/main/java/App.java": "x", "/p/pkg/__init__.py": "" }, "/p");
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "p");
    useProject.setState({
      project: { name: "p", root: "/p", trusted: true, isGit: false, settings: {} } as never,
      settings: {} as never,
    });
    useProjectRoots.setState({ root: "/p", detected: MAVEN });
  });
  afterEach(() => {
    setProjectFsForTests(null);
    initProjectTree(null);
    useProject.setState({ project: null, settings: null });
    useProjectRoots.setState({ root: null, detected: [] });
  });

  it("New menu shows Package instead of Directory in a Java source root", () => {
    const labels = (items: MenuItem[]) => items.map((i) => ("label" in i ? i.label : "-"));
    expect(labels(newMenuItems("/p/src/main/java")).slice(0, 2)).toEqual(["File", "Package"]);
    expect(labels(newMenuItems("/p")).slice(0, 2)).toEqual(["File", "Directory"]);
  });

  it("a dotted JVM package creates nested folders", async () => {
    await loadDir("/p/src/main/java");
    await beginNewPackage("jvm", "/p/src/main/java");
    expect(checkEditingName("com.class").error).toMatch(/Not a valid package name/);
    expect(await commitEditing("com.acme")).toBe(true);
    expect(fs.nodes.get("/p/src/main/java/com/acme")?.kind).toBe("dir");
  });

  it("creates a dotted package from the New menu of an empty project's marked src", async () => {
    useProjectRoots.setState({ detected: [] });
    useProject.setState({ settings: { projectStructure: { sourceRoots: ["src"] } } as never });
    await loadDir("/p/src");
    const item = newMenuItems("/p/src").find((i) => "id" in i && i.id === "new.package");
    expect(item).toBeDefined();
    if (item && "run" in item) item.run?.();
    await vi.waitFor(() => expect(useProjectTree.getState().editing?.kind).toBe("new"));
    expect(await commitEditing("com.example")).toBe(true);
    expect(fs.nodes.get("/p/src/com/example")?.kind).toBe("dir");
  });

  it("a Python package gets an __init__.py in every new folder", async () => {
    await loadDir("/p/pkg");
    await beginNewPackage("python", "/p/pkg");
    expect(await commitEditing("api.v1")).toBe(true);
    expect(fs.nodes.has("/p/pkg/api/__init__.py")).toBe(true);
    expect(fs.nodes.has("/p/pkg/api/v1/__init__.py")).toBe(true);
  });
});

it("shows manifest members in name order in workspace Project and Project Files views", () => {
  for (const mode of ["project", "projectFiles"] as const) {
    initProjectTree("/workspace", "Workspace", ["/z", "/a"]);
    useProjectTree.setState({ mode });
    const model = selectModel(useProjectTree.getState());
    expect(model.roots.map((r) => r.path)).toEqual(["/a", "/z"]);
    expect(useProjectTree.getState().members).toEqual(["/z", "/a"]);
    expect(model.byKey.has("/workspace")).toBe(false);
    initProjectTree("/workspace", "Workspace", ["/a"]);
    expect(selectModel(useProjectTree.getState()).roots.map((r) => r.path)).toEqual(["/a"]);
    initProjectTree("/workspace", "Workspace", []);
    expect(selectModel(useProjectTree.getState()).roots).toEqual([]);
  }
  initProjectTree("/a", "A");
  expect(selectModel(useProjectTree.getState()).roots.map((r) => r.path)).toEqual(["/a"]);
  initProjectTree(null);
});
