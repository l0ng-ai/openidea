import { describe, expect, it, vi } from "vitest";
import {
  cachedVirtualDescription,
  effectivePomOf,
  effectivePomUri,
  gitRevisionOf,
  invalidateEffectivePomDocuments,
  invalidateVirtualDocument,
  invalidateVirtualDocuments,
  isVirtualUri,
  libraryArchiveRoot,
  libraryEntryPaths,
  matchDotnetDependency,
  matchKotlinTempEntry,
  parseCSharpVirtualUri,
  parseJvmSourceHeader,
  parseKotlinTempLibraryPath,
  parseRoslynMetadataAsSource,
  sourceOriginEntryPaths,
  virtualContainer,
  virtualName,
  virtualDocument,
  virtualParent,
  type DotnetDependencyNode,
} from "./virtualDocs";
import { commands } from "./ipc";
import { basename, dirname, relativeDir, relativePath } from "./project";

const JDT =
  "jdt://contents/spring-boot-4.1.1.jar/org.springframework.boot/SpringApplication.class?=demo/%5C/m2%5C/spring-boot-4.1.1.jar%3Corg.springframework.boot%28SpringApplication.class";

describe("virtual document URIs", () => {
  it("tells URIs from file paths", () => {
    expect(isVirtualUri(JDT)).toBe(true);
    expect(isVirtualUri("untitled:Untitled-1")).toBe(true);
    expect(isVirtualUri("/Users/me/a.java")).toBe(false);
    expect(isVirtualUri("C:\\src\\a.java")).toBe(false);
    expect(isVirtualUri("file:///a.java")).toBe(false);
    expect(isVirtualUri(null)).toBe(false);
  });

  it("names and locates library classes", () => {
    expect(virtualName(JDT)).toBe("SpringApplication.class");
    expect(virtualParent(JDT)).toBe("jdt://contents/spring-boot-4.1.1.jar/org.springframework.boot");
    expect(virtualContainer(JDT)).toBe("spring-boot-4.1.1.jar › org.springframework.boot");
    // `jar:` targets (official Kotlin LSP, sources jars), in both URI forms.
    for (const prefix of ["jar:///", "jar:file:///"])
      expect(
        virtualContainer(
          `${prefix}home/me/.m2/repository/spring-boot-3.5.16-sources.jar!/org/springframework/boot/SpringApplicationExtensions.kt`,
        ),
      ).toBe("spring-boot-3.5.16-sources.jar › org.springframework.boot");
    expect(virtualContainer("jar:///tmp/my%20libs/a.jar!/Root.class")).toBe("a.jar");
    expect(virtualName("jar:///tmp/a.jar!/org/x/Y.class")).toBe("Y.class");
  });

  it("makes path helpers URI-aware", () => {
    expect(basename(JDT)).toBe("SpringApplication.class");
    expect(basename(dirname(JDT))).toBe("org.springframework.boot");
    expect(relativePath("/p", JDT)).toBe("spring-boot-4.1.1.jar › org.springframework.boot › SpringApplication.class");
    expect(relativeDir("/p", JDT)).toBe("spring-boot-4.1.1.jar › org.springframework.boot");
    expect(relativePath("/p", "/p/src/A.java")).toBe("src/A.java");
  });
});

describe("libraryEntryPaths", () => {
  const M2 = "/Users/me/.m2/repository/org/springframework/boot/spring-boot/4.1.1";
  it.each([
    // The reported case: Go to Declaration into a Maven jar through jdtls.
    [
      "jdtls class in a Maven jar",
      `jdt://contents/spring-boot-4.1.1.jar/org.springframework.boot/SpringApplication.class?=demo/${encodeURIComponent(
        `${M2}/spring-boot-4.1.1.jar`.replace(/\//g, "\\/"),
      )}%3Corg.springframework.boot%28SpringApplication.class`,
      [`${M2}/spring-boot-4.1.1.jar!/org/springframework/boot/SpringApplication.class`],
    ],
    [
      "jdtls class in a Gradle jar, default package",
      "jdt://contents/a.jar//C.class?=p/%5C/g%5C/files-2.1%5C/a.jar%3C%28C.class",
      ["/g/files-2.1/a.jar!/C.class"],
    ],
    [
      "jdtls JDK class (module in lib/src.zip)",
      "jdt://contents/java.base/java.lang/String.class?=p/%5C/jdk%5C/lib%5C/jrt-fs.jar%60java.base=/javadoc_location=/x=/%3Cjava.lang%28String.class",
      ["/jdk/lib/src.zip!/java.base/java/lang/String.java"],
    ],
    [
      "jdtls JDK 8 class (rt.jar, src.zip in the home)",
      "jdt://contents/rt.jar/java.lang/String.class?=p/%5C/jdk8%5C/jre%5C/lib%5C/rt.jar%3Cjava.lang%28String.class",
      ["/jdk8/jre/lib/rt.jar!/java/lang/String.class", "/jdk8/src.zip!/java/lang/String.java"],
    ],
    [
      "jdtls class on Windows",
      "jdt://contents/a.jar/p/C.class?=x/%5C/C:%5C/m2%5C/a.jar%3Cp%28C.class",
      ["C:/m2/a.jar!/p/C.class"],
    ],
    [
      "Kotlin LSP class (jar:///)",
      "jar:///home/me/.gradle/a-1.0.jar!/org/x/Y.class",
      ["/home/me/.gradle/a-1.0.jar!/org/x/Y.class"],
    ],
    [
      "sources jar entry (jar:file:///), binary jar listed instead",
      "jar:file:///m2/my%20lib/a-1.0-sources.jar!/org/x/Y.kt",
      ["/m2/my lib/a-1.0-sources.jar!/org/x/Y.kt", "/m2/my lib/a-1.0.jar!/org/x/Y.class"],
    ],
    ["decompiled class on disk", "file:///lib/classes/p/C.class", ["/lib/classes/p/C.class"]],
    // Plain paths (src.zip entries, Go modules, node_modules, crates, site-packages) are revealed as they are.
    ["archive entry path", "/jdk/lib/src.zip!/java.base/java/lang/String.java", []],
    ["Go module file", "/Users/me/go/pkg/mod/github.com/x/y@v1.0.0/y.go", []],
    ["node_modules file", "/p/node_modules/react/index.js", []],
    ["Cargo crate file", "/Users/me/.cargo/registry/src/index.crates.io-1/serde-1.0.200/src/lib.rs", []],
    ["site-packages file", "/p/.venv/lib/python3.12/site-packages/requests/api.py", []],
    ["other virtual document", "untitled:Untitled-1", []],
  ])("%s", (_, uri, expected) => {
    expect(libraryEntryPaths(uri)).toEqual(expected);
  });

  const GRADLE = "/home/me/.gradle/caches/modules-2/files-2.1/org.example/a/1.0";
  const SOURCES = `${GRADLE}/sourceHash/a-1.0-sources.jar`;
  const BINARY = `${GRADLE}/binaryHash/a-1.0.jar!`;

  it.each([
    `jar:file://${SOURCES}!/org/x/Y.java`,
    `jdt://contents/a-1.0-sources.jar/org.x/Y.class?=p/${encodeURIComponent(SOURCES)}%3Corg.x%28Y.class`,
  ])("finds a Gradle binary jar in a different hash directory for %s", (uri) => {
    expect(libraryEntryPaths(uri, [BINARY])).toEqual([
      ...(uri.startsWith("jar:") ? [`${SOURCES}!/org/x/Y.java`] : []),
      `${GRADLE}/sourceHash/a-1.0.jar!/org/x/Y.class`,
      `${BINARY}/org/x/Y.class`,
    ]);
  });

  it("keeps the direct Gradle binary match ahead of other hash directories", () => {
    expect(
      libraryEntryPaths(`jar:file://${SOURCES}!/org/x/Y.java`, [BINARY, `${GRADLE}/sourceHash/a-1.0.jar!`]),
    ).toEqual([`${SOURCES}!/org/x/Y.java`, `${GRADLE}/sourceHash/a-1.0.jar!/org/x/Y.class`]);
  });

  it("does not match Gradle jars from another version, artifact or file name", () => {
    expect(
      libraryEntryPaths(`jar:file://${SOURCES}!/org/x/Y.java`, [
        BINARY.replace("/1.0/", "/2.0/"),
        BINARY.replace("/a/", "/b/"),
        `${GRADLE}/binaryHash/b-1.0.jar!`,
        `${GRADLE}/binaryHash/a-1.0.jar`,
      ]),
    ).toEqual([`${SOURCES}!/org/x/Y.java`, `${GRADLE}/sourceHash/a-1.0.jar!/org/x/Y.class`]);
  });

  it("names the archive that contains a library document", () => {
    expect(libraryArchiveRoot(JDT)).toBe("/m2/spring-boot-4.1.1.jar!");
    expect(libraryArchiveRoot("untitled:Untitled-1")).toBeNull();
  });
});

describe("sourceOriginEntryPaths", () => {
  const origin = (archive: string, entry: string, binaryArchive: string | null = null) => ({
    archive,
    entry,
    binaryArchive,
  });

  it("keeps a JDK 9+ module entry in its own JDK's src.zip, not the binary image", () => {
    expect(
      sourceOriginEntryPaths(origin("/jdk21/lib/src.zip", "java.base/java/util/List.java", "/jdk21/lib/modules")),
    ).toEqual(["/jdk21/lib/src.zip!/java.base/java/util/List.java"]);
  });

  it("puts the class in the reported binary jar before the sources entry, as jdtls does", () => {
    expect(sourceOriginEntryPaths(origin("/g/s1/a-1.0-sources.jar", "org/x/Y.java", "/g/b2/a-1.0.jar"))).toEqual([
      "/g/b2/a-1.0.jar!/org/x/Y.class",
      "/g/s1/a-1.0-sources.jar!/org/x/Y.java",
    ]);
    expect(sourceOriginEntryPaths(origin("/jdk8/src.zip", "java/lang/String.java", "/jdk8/jre/lib/rt.jar"))).toEqual([
      "/jdk8/jre/lib/rt.jar!/java/lang/String.class",
      "/jdk8/src.zip!/java/lang/String.java",
    ]);
  });

  it("names a generated stub's class entry in its jar", () => {
    expect(sourceOriginEntryPaths(origin("/m2/a-1.0.jar", "org/x/Y.class"))).toEqual(["/m2/a-1.0.jar!/org/x/Y.class"]);
  });

  it("names a stub's class inside a class directory library as a file", () => {
    expect(sourceOriginEntryPaths(origin("/p/lib/classes", "org/x/Y.class"))).toEqual(["/p/lib/classes/org/x/Y.class"]);
    expect(sourceOriginEntryPaths(origin("C:\\p\\lib\\classes\\", "/org/x/Y.class"))).toEqual([
      "C:/p/lib/classes/org/x/Y.class",
    ]);
  });

  it("uses the UI's form of Windows paths", () => {
    expect(sourceOriginEntryPaths(origin("C:\\m2\\a-sources.jar", "x/Y.java", "C:\\m2\\a.jar"))).toEqual([
      "C:/m2/a.jar!/x/Y.class",
      "C:/m2/a-sources.jar!/x/Y.java",
    ]);
  });
});

describe("Git revision URIs", () => {
  const hex = (s: string) => Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, "0")).join("");
  const target = { repo: "/p", revision: "c74989a1b5d1a53d357a9eee0cf16c599dc6e0a7", path: "web/src/app.ts" };
  const uri = `git-revision:${hex(JSON.stringify(target))}/app.ts`;

  it("shows the revision and folders instead of the encoded target", () => {
    expect(gitRevisionOf(uri)).toEqual(target);
    expect(virtualContainer(uri)).toBe("c74989a1 › web › src");
    expect(virtualName(uri)).toBe("app.ts");
    expect(gitRevisionOf("git-revision:zz/app.ts")).toBeNull();
    expect(gitRevisionOf("jdt://contents/x.jar/a/B.class")).toBeNull();
  });
});

describe("Effective POM URIs", () => {
  it("round-trips the POM path and shows the module in the container", () => {
    const uri = effectivePomUri("app/pom.xml");
    expect(uri.startsWith("effective-pom:")).toBe(true);
    expect(uri.endsWith("/effective-pom.xml")).toBe(true);
    expect(effectivePomOf(uri)).toEqual({ pom: "app/pom.xml" });
    expect(virtualContainer(uri)).toBe("Effective POM › app/pom.xml");
    expect(virtualName(uri)).toBe("effective-pom.xml");
    expect(effectivePomOf("effective-pom:zz/effective-pom.xml")).toBeNull();
  });
});

describe("virtualDocument cache", () => {
  it("keeps the most recently used documents and fetches an evicted one again", async () => {
    invalidateVirtualDocuments();
    const fetch = vi
      .spyOn(commands, "lspVirtualDocument")
      .mockImplementation(
        async (uri) => ({ status: "ok", data: { uri, text: uri, description: `asm:${uri}` } }) as never,
      );
    const uris = Array.from({ length: 33 }, (_, i) => `jdt://contents/a${i}.class`);
    await virtualDocument(uris[0]!);
    expect(cachedVirtualDescription(uris[0]!)).toBe(`asm:${uris[0]!}`);
    // oxlint-disable-next-line no-await-in-loop -- the order of use is what the test checks
    for (const uri of uris.slice(1, 32)) await virtualDocument(uri);
    await virtualDocument(uris[0]!);
    expect(fetch).toHaveBeenCalledTimes(32);
    await virtualDocument(uris[32]!);
    expect(cachedVirtualDescription(uris[1]!)).toBeNull();
    await virtualDocument(uris[0]!);
    expect(fetch).toHaveBeenCalledTimes(33);
    await virtualDocument(uris[1]!);
    expect(fetch).toHaveBeenCalledTimes(34);
    invalidateVirtualDocument(uris[0]!);
    expect(cachedVirtualDescription(uris[0]!)).toBeNull();
    invalidateVirtualDocuments();
    expect(cachedVirtualDescription(uris[1]!)).toBeNull();
    fetch.mockRestore();
  });

  it("invalidates only Effective POM documents after a Maven reload", async () => {
    invalidateVirtualDocuments();
    const fetch = vi
      .spyOn(commands, "lspVirtualDocument")
      .mockImplementation(
        async (uri) => ({ status: "ok", data: { uri, text: uri, description: `asm:${uri}` } }) as never,
      );
    const pom = effectivePomUri("app/pom.xml");
    const jdt = "jdt://contents/lib.jar/p/Lib.class";
    await virtualDocument(pom);
    await virtualDocument(jdt);
    expect(fetch).toHaveBeenCalledTimes(2);
    invalidateEffectivePomDocuments();
    expect(cachedVirtualDescription(pom)).toBeNull();
    expect(cachedVirtualDescription(jdt)).toBe(`asm:${jdt}`);
    await virtualDocument(pom);
    expect(fetch).toHaveBeenCalledTimes(3);
    await virtualDocument(jdt);
    expect(fetch).toHaveBeenCalledTimes(3);
    fetch.mockRestore();
  });
});

describe("kotlin-language-server temp library copies", () => {
  it.each([
    [
      "macOS /private/var/folders",
      "/private/var/folders/gx/T/kotlinlangserver1146/LocalDate1643.java",
      "LocalDate1643",
      "java",
    ],
    [
      "macOS two-level var/folders",
      "/private/var/folders/gx/ab12cd34ef56/T/kotlinlangserver987654/CollectionsKt12345.kt",
      "CollectionsKt12345",
      "kt",
    ],
    ["macOS /var/folders", "/var/folders/gx/ab12/T/kotlinlangserver42/String99.java", "String99", "java"],
    ["macOS /private/tmp", "/private/tmp/kotlinlangserver7/Foo12.kt", "Foo12", "kt"],
    ["Linux /tmp", "/tmp/kotlinlangserver123456/LocalDate1643.java", "LocalDate1643", "java"],
    ["Linux /var/tmp", "/var/tmp/kotlinlangserver123456/CollectionsKt789.kt", "CollectionsKt789", "kt"],
    ["Linux /run/user", "/run/user/1000/kotlinlangserver55/Bar42.class", "Bar42", "class"],
    [
      "Windows AppData Local Temp (backslashes)",
      "C:\\Users\\me\\AppData\\Local\\Temp\\kotlinlangserver123456\\LocalDate1643.java",
      "LocalDate1643",
      "java",
    ],
    [
      "Windows AppData Local Temp (forward slashes)",
      "C:/Users/me/AppData/Local/Temp/kotlinlangserver123456/LocalDate1643.kt",
      "LocalDate1643",
      "kt",
    ],
    [
      "Windows session subfolder under Temp",
      "C:/Users/me/AppData/Local/Temp/2/kotlinlangserver123456/LocalDate1643.java",
      "LocalDate1643",
      "java",
    ],
    ["Windows extended path prefix", "\\\\?\\C:\\Windows\\Temp\\kotlinlangserver99\\Foo12.java", "Foo12", "java"],
    ["Windows drive Temp", "D:/Temp/kotlinlangserver99/Foo12.kt", "Foo12", "kt"],
  ])("parses %s", (_, path, stem, ext) => {
    expect(parseKotlinTempLibraryPath(path)).toEqual({ stem, ext });
  });

  it.each([
    ["regular project file", "/p/src/main/kotlin/LocalDate1643.java"],
    ["project folder mimicking temp name", "/Users/me/projects/kotlinlangserver1146/LocalDate1643.java"],
    ["user home tmp folder", "/home/me/tmp/kotlinlangserver1146/LocalDate1643.java"],
    ["other temp directory", "/tmp/other123/LocalDate1643.java"],
    ["kotlinlangserver folder without digits", "/tmp/kotlinlangserver/LocalDate1643.java"],
    ["unsupported extension", "/tmp/kotlinlangserver123/readme123.txt"],
    ["purely numeric filename", "/tmp/kotlinlangserver123/12345.java"],
    ["virtual URI", "jar:///tmp/kotlinlangserver123/a.jar!/LocalDate1643.java"],
  ])("ignores %s", (_, path) => {
    expect(parseKotlinTempLibraryPath(path)).toBeNull();
  });

  it("extracts package and top-level type declarations from Java and Kotlin headers", () => {
    expect(
      parseJvmSourceHeader(`/*
       * Copyright (c) 2012, Oracle.
       * package fake.comment;
       * class FakeClass {}
       */
      // package also.fake;
      package java.time;

      import java.io.Serializable;

      public final class LocalDate implements Serializable {}`),
    ).toEqual({ pkg: "java.time", types: ["LocalDate"] });

    expect(
      parseJvmSourceHeader(`@file:JvmName("CollectionsKt")
      @file:Suppress("NOTHING_TO_INLINE")

      package kotlin.collections

      public fun <T> listOf(): List<T> = emptyList()`),
    ).toEqual({ pkg: "kotlin.collections", types: ["CollectionsKt"] });

    expect(
      parseJvmSourceHeader(`package com.example.\`in\`.util
      public sealed interface Function2<in P1, in P2, out R>`),
    ).toEqual({ pkg: "com.example.in.util", types: ["Function2"] });

    expect(parseJvmSourceHeader("import java.util.List;\npublic record Point(int x, int y) {}")).toEqual({
      pkg: "",
      types: ["Point"],
    });
  });

  it("matches archive entries with numeric disambiguators, Kotlin facades and declared types", () => {
    const file = (name: string) => ({ name, kind: "file" });
    const dir = (name: string) => ({ name, kind: "dir" });

    expect(
      matchKotlinTempEntry([dir("LocalDate"), file("LocalDate.java"), file("LocalDateTime.java")], {
        stem: "LocalDate1643",
        ext: "java",
      }),
    ).toBe("LocalDate.java");

    // Prefers longest matching stem when class name ends in digits (`Function2` over `Function`).
    expect(
      matchKotlinTempEntry([file("Function.class"), file("Function2.class"), file("Function20.class")], {
        stem: "Function2819234",
        ext: "kt",
      }),
    ).toBe("Function2.class");

    // Declared type resolves ambiguity when random suffix digits collide with a sibling (`A` vs `A1`).
    expect(matchKotlinTempEntry([file("A.class"), file("A1.class")], { stem: "A1234", ext: "java" }, ["A"])).toBe(
      "A.class",
    );

    // Kotlin source file maps to its `<Name>Kt.class` facade in a binary jar.
    expect(
      matchKotlinTempEntry([file("CollectionsKt.class"), file("MapsKt.class")], {
        stem: "Collections1643",
        ext: "kt",
      }),
    ).toBe("CollectionsKt.class");

    // Prefers `.class` over `.java` when both appear in the same listing.
    expect(
      matchKotlinTempEntry([file("LocalDate.java"), file("LocalDate.class")], {
        stem: "LocalDate1643",
        ext: "java",
      }),
    ).toBe("LocalDate.class");

    // Ignores non-matching and unrelated extensions.
    expect(
      matchKotlinTempEntry([file("LocalDate.properties"), file("Other.java")], {
        stem: "LocalDate1643",
        ext: "java",
      }),
    ).toBeNull();
  });
});

describe("C# virtual URIs and .NET dependency matching", () => {
  it.each([
    [
      "modern decompiled POSIX",
      "csharp:/home/me/%E9%A1%B9%E7%9B%AE/App.csproj/decompiled/System.String.cs",
      {
        projectPath: "/home/me/项目/App.csproj",
        projectName: "App",
        kind: "decompiled",
        assemblyName: null,
        generatorName: null,
        symbolName: "System.String",
      },
    ],
    [
      "modern decompiled Windows with spaces and generic arity",
      "csharp:/D:/My%20Game/Game.csproj/decompiled/System.Collections.Generic.List%601.cs",
      {
        projectPath: "D:/My Game/Game.csproj",
        projectName: "Game",
        kind: "decompiled",
        assemblyName: null,
        generatorName: null,
        symbolName: "System.Collections.Generic.List`1",
      },
    ],
    [
      "modern generated with generator folder",
      "csharp:/work/App.csproj/generated/System.Text.Json.SourceGeneration/System.Text.Json.SourceGeneration.JsonSourceGenerator/MyContext.g.cs",
      {
        projectPath: "/work/App.csproj",
        projectName: "App",
        kind: "generated",
        assemblyName: null,
        generatorName: "System.Text.Json.SourceGeneration",
        symbolName: "MyContext",
      },
    ],
    [
      "generated under directory named decompiled or metadata",
      "csharp:/metadata/decompiled/App.csproj/generated/Generator/Player.g.cs",
      {
        projectPath: "/metadata/decompiled/App.csproj",
        projectName: "App",
        kind: "generated",
        assemblyName: null,
        generatorName: "Generator",
        symbolName: "Player",
      },
    ],
    [
      "legacy metadata URI with symbols",
      "csharp:/metadata/projects/App/assemblies/System.Runtime/symbols/System.String.cs",
      {
        projectPath: null,
        projectName: "App",
        kind: "decompiled",
        assemblyName: "System.Runtime",
        generatorName: null,
        symbolName: "System.String",
      },
    ],
    [
      "legacy metadata URI without symbols segment",
      "csharp:/metadata/projects/My%20App/assemblies/Newtonsoft.Json/Newtonsoft.Json.JsonConvert.cs",
      {
        projectPath: null,
        projectName: "My App",
        kind: "decompiled",
        assemblyName: "Newtonsoft.Json",
        generatorName: null,
        symbolName: "Newtonsoft.Json.JsonConvert",
      },
    ],
    [
      "legacy metadata URI without project",
      "csharp:/metadata/assemblies/Serilog/symbols/Serilog.Log.cs",
      {
        projectPath: null,
        projectName: null,
        kind: "decompiled",
        assemblyName: "Serilog",
        generatorName: null,
        symbolName: "Serilog.Log",
      },
    ],
  ])("parses %s", (_, uri, expected) => {
    expect(parseCSharpVirtualUri(uri)).toEqual(expected);
  });

  it("ignores non-csharp URIs", () => {
    expect(parseCSharpVirtualUri("file:///work/App.csproj/decompiled/Player.cs")).toBeNull();
    expect(parseCSharpVirtualUri("jdt://contents/a.jar/p/C.class")).toBeNull();
    expect(parseCSharpVirtualUri("csharp:/work/App.csproj/other/Foo.cs")).toBeNull();
  });

  const ROSLYN_DIR = "/private/var/folders/lj/T/MetadataAsSource/ff96/DecompilationMetadataAsSourceFileProvider/540c";
  it.each([
    [
      "a NuGet package, the header in English",
      `${ROSLYN_DIR}/IArrayPool.cs`,
      "#region Assembly Newtonsoft.Json, Version=13.0.0.0, Culture=neutral\n// /Users/me/.nuget/packages/newtonsoft.json/13.0.4/lib/net6.0/Newtonsoft.Json.dll\n// Decompiled with ICSharpCode.Decompiler\n#endregion\n\nnamespace Newtonsoft.Json;\n\npublic interface IArrayPool<T> {}",
      { assemblyName: "newtonsoft.json", symbolName: "Newtonsoft.Json.IArrayPool" },
    ],
    [
      "a NuGet package, the header localized, CRLF",
      `${ROSLYN_DIR}/JsonConvert.cs`,
      "#region сборка Newtonsoft.Json, Version=13.0.0.0\r\n// C:\\Users\\me\\.nuget\\packages\\newtonsoft.json\\13.0.4\\lib\\net6.0\\Newtonsoft.Json.dll\r\n#endregion\r\nnamespace Newtonsoft.Json\r\n{\r\n}",
      { assemblyName: "newtonsoft.json", symbolName: "Newtonsoft.Json.JsonConvert" },
    ],
    [
      "a framework reference assembly",
      `${ROSLYN_DIR}/String.cs`,
      "#region Assembly System.Runtime, Version=10.0.0.0\n// /usr/local/share/dotnet/packs/Microsoft.NETCore.App.Ref/10.0.0/ref/net10.0/System.Runtime.dll\n#endregion\nnamespace System;",
      { assemblyName: "System.Runtime", framework: "Microsoft.NETCore.App", symbolName: "System.String" },
    ],
    [
      "a framework reference assembly from a NuGet targeting pack",
      `${ROSLYN_DIR}/Char.cs`,
      "#region Assembly System.Runtime, Version=10.0.0.0\n// /Users/me/.nuget/packages/microsoft.netcore.app.ref/10.0.15/ref/net10.0/System.Runtime.dll\n#endregion\nnamespace System\n{",
      { assemblyName: "System.Runtime", framework: "microsoft.netcore.app", symbolName: "System.Char" },
    ],
    [
      "a project's own assembly under a folder named packs",
      `${ROSLYN_DIR}/Util.cs`,
      "#region Assembly Shared.Core, Version=1.0.0.0\n// /w/src/packs/Shared/bin/Debug/net10.0/Shared.Core.dll\n#endregion\nnamespace Shared.Core;",
      { assemblyName: "Shared.Core", symbolName: "Shared.Core.Util" },
    ],
    [
      "a NuGet package whose id ends in .App, no targeting pack",
      `${ROSLYN_DIR}/WebHost.cs`,
      "#region Assembly Microsoft.AspNetCore, Version=2.1.0.0\n// /Users/me/.nuget/packages/microsoft.aspnetcore.app/2.1.1/lib/netcoreapp2.1/Microsoft.AspNetCore.dll\n#endregion\nnamespace Microsoft.AspNetCore;",
      { assemblyName: "microsoft.aspnetcore.app", symbolName: "Microsoft.AspNetCore.WebHost" },
    ],
    [
      "a header without the .dll line",
      `${ROSLYN_DIR}/Log.cs`,
      "#region Assembly Serilog, Version=4.0.0.0, Culture=neutral\n#endregion\nnamespace Serilog;",
      { assemblyName: "Serilog", symbolName: "Serilog.Log" },
    ],
  ])("reads the assembly of a Roslyn metadata-as-source file: %s", (_, path, text, expected) => {
    expect(parseRoslynMetadataAsSource(path, text)).toEqual({
      projectPath: null,
      projectName: null,
      kind: "decompiled",
      generatorName: null,
      ...expected,
    });
  });

  it("selects the framework, not a package of the same prefix, for a NuGet targeting pack", () => {
    const parsed = parseRoslynMetadataAsSource(
      `${ROSLYN_DIR}/Char.cs`,
      "#region Assembly System.Runtime\n// /Users/me/.nuget/packages/microsoft.netcore.app.ref/10.0.15/ref/net10.0/System.Runtime.dll\nnamespace System;",
    )!;
    const node: DotnetDependencyNode = {
      id: "dependencies",
      label: "Dependencies",
      children: [
        { id: "packages", label: "Packages", children: [{ label: "Microsoft.NETCore" }] },
        { id: "frameworks", label: "Frameworks", children: [{ label: "Microsoft.NETCore.App" }] },
      ],
    };
    expect(matchDotnetDependency(node, parsed).segs).toEqual(["dependencies", "frameworks", "Microsoft.NETCore.App"]);
  });

  it("ignores files outside Roslyn's MetadataAsSource folder and files without a header", () => {
    const header = "#region Assembly Serilog, Version=4.0.0.0\nnamespace Serilog;";
    expect(parseRoslynMetadataAsSource("/w/acme/App/Log.cs", header)).toBeNull();
    expect(parseRoslynMetadataAsSource(`${ROSLYN_DIR}/Log.cs`, "namespace Serilog;")).toBeNull();
  });

  const coreId = encodeURIComponent("/p/src/Core/Core.csproj");
  const stjAnalyzerId = encodeURIComponent("/sdk/System.Text.Json.SourceGeneration.dll");
  const deps: DotnetDependencyNode = {
    id: "dependencies",
    label: "Dependencies",
    children: [
      {
        id: "packages",
        label: "Packages",
        children: [
          { label: "Newtonsoft.Json" },
          { label: "Serilog" },
          { label: "Serilog.Sinks.Console" },
          { label: "System.Text.Json" },
        ],
      },
      {
        id: "projects",
        label: "Projects",
        children: [{ id: coreId, label: "Core" }],
      },
      {
        id: "frameworks",
        label: "Frameworks",
        children: [
          { label: "Microsoft.NETCore.App" },
          { label: "Microsoft.AspNetCore.App" },
          { label: "Microsoft.WindowsDesktop.App" },
        ],
      },
      {
        id: "analyzers",
        label: "Analyzers",
        children: [{ id: stjAnalyzerId, label: "System.Text.Json.SourceGeneration.dll" }],
      },
    ],
  };

  it.each([
    [
      "NuGet package by symbol namespace",
      "csharp:/p/App.csproj/decompiled/Newtonsoft.Json.JsonConvert.cs",
      null,
      ["dependencies", "packages", "Newtonsoft.Json"],
    ],
    [
      "most specific NuGet package prefix",
      "csharp:/p/App.csproj/decompiled/Serilog.Sinks.Console.ConsoleLoggerExtensions.cs",
      null,
      ["dependencies", "packages", "Serilog.Sinks.Console"],
    ],
    [
      "direct System.* NuGet package ahead of Microsoft.NETCore.App",
      "csharp:/p/App.csproj/decompiled/System.Text.Json.JsonSerializer.cs",
      null,
      ["dependencies", "packages", "System.Text.Json"],
    ],
    [
      "project reference by symbol namespace",
      "csharp:/p/App.csproj/decompiled/Core.Helper.cs",
      null,
      ["dependencies", "projects", coreId],
    ],
    [
      "project reference by cached assemblyName when namespace differs",
      "csharp:/p/App.csproj/decompiled/Acme.Internal.Helper.cs",
      "Core",
      ["dependencies", "projects", coreId],
    ],
    [
      "BCL symbol to Microsoft.NETCore.App",
      "csharp:/p/App.csproj/decompiled/System.String.cs",
      null,
      ["dependencies", "frameworks", "Microsoft.NETCore.App"],
    ],
    [
      "legacy metadata System.Runtime assembly to Microsoft.NETCore.App",
      "csharp:/metadata/projects/App/assemblies/System.Runtime/symbols/System.String.cs",
      null,
      ["dependencies", "frameworks", "Microsoft.NETCore.App"],
    ],
    [
      "ASP.NET Core symbol to Microsoft.AspNetCore.App",
      "csharp:/p/App.csproj/decompiled/Microsoft.AspNetCore.Builder.WebApplication.cs",
      null,
      ["dependencies", "frameworks", "Microsoft.AspNetCore.App"],
    ],
    [
      "WPF assembly to Microsoft.WindowsDesktop.App",
      "csharp:/metadata/projects/App/assemblies/PresentationCore/symbols/System.Windows.Media.Brush.cs",
      null,
      ["dependencies", "frameworks", "Microsoft.WindowsDesktop.App"],
    ],
    [
      "source-generated file to matching analyzer",
      "csharp:/p/App.csproj/generated/System.Text.Json.SourceGeneration/JsonSourceGenerator/MyContext.g.cs",
      null,
      ["dependencies", "analyzers", stjAnalyzerId],
    ],
    [
      "source-generated file with unknown generator falls back to Analyzers group",
      "csharp:/p/App.csproj/generated/OtherGenerator/Generated.g.cs",
      null,
      ["dependencies", "analyzers"],
    ],
    [
      "unlisted transitive dependency falls back to Dependencies",
      "csharp:/p/App.csproj/decompiled/UnityEngine.MonoBehaviour.cs",
      "UnityEngine.CoreModule",
      ["dependencies"],
    ],
  ])("maps %s", (_, uri, cachedAssembly, expected) => {
    const parsed = parseCSharpVirtualUri(uri)!;
    expect(matchDotnetDependency(deps, parsed, cachedAssembly).segs).toEqual(expected);
  });
});
