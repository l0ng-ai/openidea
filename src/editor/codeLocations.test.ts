import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const openFile = vi.fn(async () => {});
const activePath = vi.fn((): string | null => null);
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  maybeEditorService: () => ({ openFile, activePath }),
}));

import {
  isLibraryPath,
  isLibrarySource,
  libraryNavigationOrigin,
  markLibraryFile,
  openCodeLocation,
  setLibraryRoots,
} from "./api";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";

describe("openCodeLocation", () => {
  beforeEach(() => {
    openFile.mockClear();
    useProject.setState({ project: { root: "/work/app" } as never });
  });

  // Where language servers keep the library sources they answer with, outside the project.
  it.each([
    ["Java (java-analyzer cache)", "/Users/me/Library/Caches/java-analyzer/sources/src/fe1e/java/util/ArrayList.java"],
    ["Java (java-analyzer debugger, temp copy on Windows)", "C:/Users/me/AppData/Local/Temp/.tmpA1b2/Thread.java"],
    ["TypeScript (global typescript lib)", "/opt/homebrew/lib/node_modules/typescript/lib/lib.dom.d.ts"],
    [
      "PHP (Intelephense stubs)",
      "/Users/me/Library/Application Support/ide/tools/node_modules/intelephense/lib/stub/standard/standard_2.php",
    ],
    ["Kotlin (kotlin-language-server temp copy)", "/private/var/folders/gx/T/kotlinlangserver1146/LocalDate1643.java"],
    ["Python (interpreter stdlib)", "/Users/me/.pyenv/versions/3.11.5/lib/python3.11/argparse.py"],
    [
      "C# (Roslyn decompiled source)",
      "/var/folders/gx/T/MetadataAsSource/3e65/DecompilationMetadataAsSourceFileProvider/d216/JsonConvert.cs",
    ],
  ])("opens a %s target outside the project as a read-only library source", async (_, path) => {
    expect(isLibraryPath(path)).toBe(false);
    await openCodeLocation(path, { line: 3, col: 1 });
    expect(openFile).toHaveBeenCalledWith(path, { selection: { line: 3, col: 1 }, focus: true });
    expect(isLibraryPath(path)).toBe(true);
    expect(isLibrarySource({ path, virtual: false })).toBe(true);
  });

  it("remembers the project file a navigation into a library file started from", async () => {
    const dir = "/var/folders/gx/T/MetadataAsSource/3e65/DecompilationMetadataAsSourceFileProvider";
    activePath.mockReturnValue("/work/app/src/Api/Program.cs");
    await openCodeLocation(`${dir}/d216/JsonConvert.cs`, { line: 3, col: 1 });
    expect(libraryNavigationOrigin(`${dir}/d216/JsonConvert.cs`)).toBe("/work/app/src/Api/Program.cs");
    // On from that library file, the navigation still started in Program.cs.
    activePath.mockReturnValue(`${dir}/d216/JsonConvert.cs`);
    await openCodeLocation(`${dir}/a1b2/JsonSerializer.cs`);
    expect(libraryNavigationOrigin(`${dir}/a1b2/JsonSerializer.cs`)).toBe("/work/app/src/Api/Program.cs");
    // A project file opened by navigation is no library file and keeps no origin.
    await openCodeLocation("/work/app/src/Core/Util.cs");
    expect(libraryNavigationOrigin("/work/app/src/Core/Util.cs")).toBeNull();
    activePath.mockReturnValue(null);
  });

  it("forgets where navigations started when another project opens, and never starts one in a virtual document", async () => {
    const file = "/var/folders/gx/T/MetadataAsSource/3e65/DecompilationMetadataAsSourceFileProvider/d216/Log.cs";
    activePath.mockReturnValue("/work/app/src/Api/Program.cs");
    await openCodeLocation(file);
    expect(libraryNavigationOrigin(file)).toBe("/work/app/src/Api/Program.cs");
    const project = useProject.getState().project!;
    useProject.setState({ project: { ...project, root: "/work/other" } });
    expect(libraryNavigationOrigin(file)).toBeNull();
    useProject.setState({ project });
    const next = file.replace("Log.cs", "ILogger.cs");
    activePath.mockReturnValue("csharp:/work/app/src/Api/Api.csproj/decompiled/Serilog.Log.cs");
    await openCodeLocation(next);
    expect(libraryNavigationOrigin(next)).toBeNull();
    activePath.mockReturnValue(null);
  });

  it("leaves project files and virtual documents editable", async () => {
    await Promise.all(
      ["/work/app/src/Main.java", "jdt://contents/rt.jar/java.util/ArrayList.class"].map(async (path) => {
        await openCodeLocation(path, { line: 0, col: 0 });
        expect(isLibraryPath(path)).toBe(false);
      }),
    );
  });

  it("does not mark files without an open project", async () => {
    useProject.setState({ project: null });
    await openCodeLocation("/tmp/elsewhere/notes.txt");
    expect(isLibraryPath("/tmp/elsewhere/notes.txt")).toBe(false);
  });

  it("keeps a workspace's other projects editable", async () => {
    useProject.setState({
      project: { root: "/work/app", workspace: { projects: ["/work/app", "/work/lib"] } } as never,
    });
    await openCodeLocation("/work/lib/src/Util.java");
    expect(isLibraryPath("/work/lib/src/Util.java")).toBe(false);
  });

  describe("with folders outside the project linked to it", () => {
    const own = (path: string) => !isLibraryPath(path) && !isLibrarySource({ path, virtual: false });
    const link = (root: string, linkedModules: string[], detected: unknown[] = []) => {
      useProject.setState({ project: { root } as never });
      const sources = linkedModules.map((m) => ({
        path: m.replace(/^\//, ""),
        kind: "source",
        detectedFrom: `${m}/pom.xml`,
      }));
      useProjectRoots.setState({
        root,
        librariesListed: true,
        linkedModules,
        detected: [...sources, ...detected] as never,
      });
    };
    afterEach(() => useProjectRoots.setState({ root: null, librariesListed: false, linkedModules: [], detected: [] }));

    it.each([
      ["/work/app", "/work/linked", "/work/linked/src/main/java/demo/Foo.java"],
      ["C:/work/app", "C:/work/linked", "C:\\work\\linked\\src\\main\\java\\demo\\Foo.java"],
    ])("keeps a linked module's file editable (%s)", async (root, linked, path) => {
      link(root, [linked]);
      await openCodeLocation(path);
      expect(own(path)).toBe(true);
      expect(own(`${linked}er/src/Foo.java`)).toBe(false);
    });

    it("releases a file opened before its module was linked, and leaves it so when unlinked", async () => {
      const path = "/work/linked/src/Late.java";
      link("/work/app", []);
      activePath.mockReturnValue("/work/app/src/App.java");
      await openCodeLocation(path);
      expect(isLibraryPath(path)).toBe(true);
      expect(libraryNavigationOrigin(path)).toBe("/work/app/src/App.java");
      link("/work/app", ["/work/linked"]);
      expect(own(path)).toBe(true);
      expect(libraryNavigationOrigin(path)).toBeNull();
      link("/work/app", []);
      expect(isLibraryPath(path)).toBe(false);
      // Opened again by a navigation, it is a library source.
      await openCodeLocation(path);
      expect(isLibraryPath(path)).toBe(true);
      activePath.mockReturnValue(null);
    });

    it("doesn't take a tab an earlier session saved as a library source for one", () => {
      const path = "/work/linked/src/Restored.java";
      link("/work/app", ["/work/linked"]);
      markLibraryFile(path);
      expect(own(path)).toBe(true);
    });

    it("ignores the folders of the project open before", async () => {
      useProjectRoots.setState({ root: "/work/before", librariesListed: true, linkedModules: ["/work/linked"] });
      await openCodeLocation("/work/linked/src/Before.java");
      expect(isLibraryPath("/work/linked/src/Before.java")).toBe(true);
    });

    it.each([
      ["an archive in the module", "/work/linked/lib/dep-sources.jar!/dep/Dep.java"],
      [
        "the Java server's copy of a library source",
        "/work/linked/java-analyzer/sources/src/0123456789abcdef/java/util/List.java",
      ],
      ["a JDK's sources below the folder", "/work/linked/jdk/src/java.base/java/util/List.java"],
    ])("keeps %s read-only", async (_, path) => {
      const dispose = setLibraryRoots("test", ["/work/linked/jdk/src"]);
      link("/work/app", []);
      await openCodeLocation(path);
      link("/work/app", ["/work/linked"]);
      expect(isLibraryPath(path)).toBe(true);
      dispose();
    });

    it("takes no file out of the libraries before they are listed", async () => {
      const path = "/work/linked/src/Early.java";
      link("/work/app", ["/work/linked"]);
      useProjectRoots.setState({ librariesListed: false });
      await openCodeLocation(path);
      expect(isLibraryPath(path)).toBe(true);
      expect(isLibrarySource({ path, virtual: false })).toBe(true);
      useProjectRoots.setState({ librariesListed: true });
      expect(own(path)).toBe(true);
    });

    it("knows a library in the module in a Windows path of either form", async () => {
      const dispose = setLibraryRoots("test", ["C:/linked/vendor"]);
      link("C:/work/app", ["C:/linked"]);
      const path = "C:\\linked\\vendor\\Foo.java";
      await openCodeLocation(path);
      expect(isLibraryPath(path)).toBe(true);
      dispose();
    });

    it("starts a new origin at a file its module took out of the libraries", async () => {
      link("/work/app", []);
      activePath.mockReturnValue("/work/app/Api/A.cs");
      await openCodeLocation("/work/linked/Web/B.cs");
      link("/work/app", ["/work/linked"]);
      activePath.mockReturnValue("/work/linked/Web/B.cs");
      await openCodeLocation("/tmp/MetadataAsSource/C.cs");
      expect(libraryNavigationOrigin("/tmp/MetadataAsSource/C.cs")).toBe("/work/linked/Web/B.cs");
      activePath.mockReturnValue(null);
    });

    it("takes a file for a library source again when its folder is listed as a library later", async () => {
      const path = "/work/linked/vendor/Vendor.java";
      link("/work/app", ["/work/linked"]);
      markLibraryFile(path);
      expect(own(path)).toBe(true);
      const dispose = setLibraryRoots("test", ["/work/linked/vendor"]);
      expect(isLibraryPath(path)).toBe(true);
      expect(isLibrarySource({ path, virtual: false })).toBe(true);
      activePath.mockReturnValue("/work/app/src/App.java");
      await openCodeLocation(path);
      expect(libraryNavigationOrigin(path)).toBe("/work/app/src/App.java");
      activePath.mockReturnValue(null);
      dispose();
    });

    it.each([
      ["build output", "/work/linked/target/classes/Proxy.java"],
      ["generated sources the build adds", "/work/linked/target/generated-sources/gen/Proxy.java"],
      ["an installed package", "/work/linked/src/main/resources/web/node_modules/react/index.d.ts"],
      ["an environment made since the folders were detected", "/work/linked/py/.venv/lib/site.py"],
      ["another build's source folder", "/work/linked/web/src/index.ts"],
    ])("keeps %s of the module read-only", async (_, path) => {
      useProject.setState({ project: { root: "/work/app" } as never });
      const root = (sub: string, kind: string, from = "pom.xml") => ({
        path: `work/linked/${sub}`,
        kind,
        detectedFrom: `/work/linked/${from}`,
      });
      useProjectRoots.setState({
        root: "/work/app",
        librariesListed: true,
        linkedModules: ["/work/linked"],
        detected: [
          root("src/main/java", "source"),
          root("src/main/resources", "resources"),
          root("target", "excluded"),
          root("target/generated-sources/gen", "source"),
          root("web/src", "source", "web/package.json"),
        ] as never,
      });
      await openCodeLocation(path);
      expect(isLibraryPath(path)).toBe(true);
      expect(isLibrarySource({ path, virtual: false })).toBe(true);
      const source = "/work/linked/src/main/java/A.java";
      await openCodeLocation(source);
      expect(own(source)).toBe(true);
    });

    it("counts a linked module's file as where a navigation into a library started", async () => {
      link("/work/app", ["/work/linked"]);
      activePath.mockReturnValue("/work/linked/src/From.java");
      await openCodeLocation("/sdk/src/String.java");
      expect(libraryNavigationOrigin("/sdk/src/String.java")).toBe("/work/linked/src/From.java");
      activePath.mockReturnValue(null);
    });
  });
});
