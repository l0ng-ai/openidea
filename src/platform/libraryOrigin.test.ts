import { afterEach, describe, expect, it, vi } from "vitest";
import { emitLocalIdeEvent } from "./ipc";
import { classFileBreakpointReason } from "./classFiles";
import {
  invalidateLibrarySourceOriginsForJar,
  isDecompiledLibraryStub,
  isExtractedJdkSource,
  isJavaAnalyzerCachePath,
  isJavaAnalyzerStubCachePath,
  javaAnalyzerCacheFallbackPackage,
  materializedLibraryContainer,
  requestLibrarySourceOrigin,
  resetLibrarySourceOrigins,
  sourceOriginArchiveName,
  sourceOriginArchiveRoot,
  sourceOriginBinaryJar,
  sourceOriginContainer,
  sourceOriginPackage,
  useLibrarySourceOrigins,
} from "./libraryOrigin";

afterEach(() => {
  resetLibrarySourceOrigins();
  vi.restoreAllMocks();
});

describe("libraryOrigin formatting", () => {
  it("formats JDK 9+ src.zip origins as module › package", () => {
    const origin = {
      archive: "/jdk-21/lib/src.zip",
      entry: "java.base/java/util/ArrayList.java",
      binaryArchive: "/jdk-21/lib/modules",
      decompiled: false,
    };
    expect(sourceOriginArchiveName(origin)).toBe("java.base");
    expect(sourceOriginPackage(origin)).toBe("java.util");
    expect(sourceOriginContainer(origin)).toBe("java.base › java.util");
    expect(sourceOriginArchiveRoot(origin)).toBe("/jdk-21/lib/src.zip!");
    expect(sourceOriginBinaryJar(origin)).toBeNull();
  });

  it("prefers the binary jar name for Maven/Gradle dependency sources", () => {
    const origin = {
      archive: "/m2/org/springframework/boot/spring-boot/4.1.1/spring-boot-4.1.1-sources.jar",
      entry: "org/springframework/boot/SpringApplication.java",
      binaryArchive: "/m2/org/springframework/boot/spring-boot/4.1.1/spring-boot-4.1.1.jar",
      decompiled: false,
    };
    expect(sourceOriginArchiveName(origin)).toBe("spring-boot-4.1.1.jar");
    expect(sourceOriginPackage(origin)).toBe("org.springframework.boot");
    expect(sourceOriginContainer(origin)).toBe("spring-boot-4.1.1.jar › org.springframework.boot");
    expect(sourceOriginArchiveRoot(origin)).toBe(
      "/m2/org/springframework/boot/spring-boot/4.1.1/spring-boot-4.1.1.jar!",
    );
    expect(sourceOriginBinaryJar(origin)).toBe("/m2/org/springframework/boot/spring-boot/4.1.1/spring-boot-4.1.1.jar");
  });

  it("handles decompiled jar stubs and class directory libraries", () => {
    const stub = {
      archive: "/m2/org/demo/demo-1.0.jar",
      entry: "org/demo/Bar.class",
      binaryArchive: null,
      decompiled: true,
    };
    expect(sourceOriginArchiveName(stub)).toBe("demo-1.0.jar");
    expect(sourceOriginContainer(stub)).toBe("demo-1.0.jar › org.demo");
    expect(sourceOriginBinaryJar(stub)).toBe("/m2/org/demo/demo-1.0.jar");

    const dir = {
      archive: "/libs/classes",
      entry: "org/demo/Local.class",
      binaryArchive: null,
      decompiled: true,
    };
    expect(sourceOriginArchiveRoot(dir)).toBeNull();
    expect(sourceOriginBinaryJar(dir)).toBeNull();
    expect(sourceOriginContainer(dir)).toBe("classes › org.demo");
  });
});

describe("java-analyzer cache paths and stub breakpoint guard", () => {
  const srcPath = "/Users/u/Library/Caches/java-analyzer/sources/src/0123456789abcdef/java/util/ArrayList.java";
  const stubPath = "/Users/u/Library/Caches/java-analyzer/sources/stubs/fedcba9876543210/org/demo/Bar.java";
  const siblingStub = "/Users/u/Library/Caches/java-analyzer/sources/stubs/fedcba9876543210/org/demo/Baz.java";

  it("detects default cache paths and extracts fallback package names", () => {
    expect(isJavaAnalyzerCachePath(srcPath)).toBe(true);
    expect(isJavaAnalyzerStubCachePath(srcPath)).toBe(false);
    expect(isJavaAnalyzerStubCachePath(stubPath)).toBe(true);
    expect(javaAnalyzerCacheFallbackPackage(srcPath)).toBe("java.util");
    expect(javaAnalyzerCacheFallbackPackage(stubPath)).toBe("org.demo");
    expect(isJavaAnalyzerCachePath("/workspace/src/Main.java")).toBe(false);
  });

  it("tells the JDK's extracted java.* sources, which never change, from the rest of the cache", () => {
    expect(isExtractedJdkSource(srcPath)).toBe(true);
    expect(isExtractedJdkSource(srcPath.replaceAll("/", "\\"))).toBe(true);
    expect(isExtractedJdkSource(srcPath.replace("/src/", "/stubs/"))).toBe(false);
    expect(isExtractedJdkSource(srcPath.replace("/java/util/", "/javax/util/"))).toBe(false);
    expect(isExtractedJdkSource(srcPath.replace("/java/util/", "/org/java/"))).toBe(false);
    expect(isExtractedJdkSource("/workspace/src/java/util/ArrayList.java")).toBe(false);
  });

  it("guards breakpoints on decompiled stubs and unlocks them once sources replace the stub in place", () => {
    // Before sourceOrigin arrives, a file under sources/stubs/ is conservatively guarded.
    expect(isDecompiledLibraryStub(stubPath)).toBe(true);
    expect(classFileBreakpointReason(stubPath)).toContain("decompiled stubs");

    // Once sourceOrigin reports decompiled: false (after attachSources replaced the stub in place),
    // the exact same cache path is allowed for breakpoints.
    useLibrarySourceOrigins.setState({
      byPath: {
        [stubPath]: {
          archive: "/m2/demo-1.0-sources.jar",
          entry: "org/demo/Bar.java",
          binaryArchive: "/m2/demo-1.0.jar",
          decompiled: false,
        },
      },
      version: 1,
    });
    expect(isDecompiledLibraryStub(stubPath)).toBe(false);
    expect(classFileBreakpointReason(stubPath)).toBeNull();
    expect(materializedLibraryContainer(stubPath)).toBe("demo-1.0.jar › org.demo");
  });

  it("invalidates all cached paths belonging to the same jar when sources are attached", () => {
    useLibrarySourceOrigins.setState({
      byPath: {
        [stubPath]: { archive: "/m2/demo-1.0.jar", entry: "org/demo/Bar.class", binaryArchive: null, decompiled: true },
        [siblingStub]: {
          archive: "/m2/demo-1.0.jar",
          entry: "org/demo/Baz.class",
          binaryArchive: null,
          decompiled: true,
        },
        [srcPath]: {
          archive: "/jdk/lib/src.zip",
          entry: "java.base/java/util/ArrayList.java",
          binaryArchive: "/jdk/lib/modules",
          decompiled: false,
        },
      },
      version: 1,
    });
    const others = invalidateLibrarySourceOriginsForJar("/m2/demo-1.0.jar", stubPath);
    expect(others).toEqual([siblingStub]);
    expect(useLibrarySourceOrigins.getState().byPath[stubPath]).toBeUndefined();
    expect(useLibrarySourceOrigins.getState().byPath[siblingStub]).toBeUndefined();
    expect(useLibrarySourceOrigins.getState().byPath[srcPath]).toBeDefined();
  });

  it("drops cached misses and decompiled entries when a language server becomes ready", async () => {
    await requestLibrarySourceOrigin(stubPath);
    useLibrarySourceOrigins.setState({
      byPath: {
        [stubPath]: { archive: "/m2/demo-1.0.jar", entry: "org/demo/Bar.class", binaryArchive: null, decompiled: true },
        [siblingStub]: null,
        [srcPath]: {
          archive: "/jdk/lib/src.zip",
          entry: "java.base/java/util/ArrayList.java",
          binaryArchive: "/jdk/lib/modules",
          decompiled: false,
        },
      },
      version: 1,
    });
    emitLocalIdeEvent({ type: "languageServer", server: 1, name: "java-analyzer", status: "ready", message: null });
    const state = useLibrarySourceOrigins.getState();
    expect(state.byPath[stubPath]).toBeUndefined();
    expect(state.byPath[siblingStub]).toBeUndefined();
    expect(state.byPath[srcPath]).toBeDefined();
    expect(state.version).toBe(2);
  });
});
