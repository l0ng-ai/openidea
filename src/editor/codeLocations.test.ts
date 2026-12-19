import { beforeEach, describe, expect, it, vi } from "vitest";

const openFile = vi.fn(async () => {});
const activePath = vi.fn((): string | null => null);
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  maybeEditorService: () => ({ openFile, activePath }),
}));

import { isLibraryPath, isLibrarySource, libraryNavigationOrigin, openCodeLocation } from "./api";
import { useProject } from "@/platform/project";

describe("openCodeLocation", () => {
  beforeEach(() => {
    openFile.mockClear();
    useProject.setState({ project: { root: "/work/app" } as never });
  });

  // Where language servers keep the library sources they answer with, outside the project.
  it.each([
    ["Java (java-analyzer cache)", "/Users/me/Library/Caches/java-analyzer/sources/src/fe1e/java/util/ArrayList.java"],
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
});
