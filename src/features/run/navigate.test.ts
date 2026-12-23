import { afterEach, describe, expect, it, vi } from "vitest";
import { findJvmLoggerLinks, findOutputLinks, jvmFrameTarget } from "./links";
import { useBuildModel } from "@/platform/buildModel";
import { useProject } from "@/platform/project";
import type { MavenModel, MavenProject } from "@/platform/ipc";
import { useRemote } from "@/platform/remote";

const chooser = vi.hoisted(() => ({ openPopup: vi.fn() }));
vi.mock("@/editor/lsp/navigation", () => ({ locationItems: async (items: unknown[]) => items }));
vi.mock("@/editor/lsp/popupStore", () => ({ openPopup: chooser.openPopup }));
vi.mock("@/editor/api", () => ({ openCodeLocation: vi.fn() }));

const files: Record<string, string> = {
  "/p/src/main/java/com/acme/Util.java": "package com.acme;\nclass Util {}",
  "/p/other/Util.java": "package org.other;\nclass Util {}",
  "/p/src/main/kotlin/Orders.kt": "package com.acme.orders\nfun main() {}",
  "/p/aaa/main.py": "print('another main.py')",
  "/p/pkg/main.py": "raise SystemExit(1)",
  "/p/pkg/__init__.py": "",
  "/p/cypress/e2e/cart.cy.ts":
    'describe("cart", () => {\n  it("adds", () => {});\n  context("totals", () => {\n    it("adds", () => {});\n  });\n});',
};
const symbols = vi.hoisted(() => ({ list: [] as unknown[] }));
/** The files read to look for a package declaration. */
const reads = vi.hoisted(() => [] as string[]);

vi.mock("@/platform/ipc", () => ({
  isTauri: () => true,
  nextRequestId: () => 1,
  call: async (v: unknown) => v,
  commands: {
    // A host file at a container path (Homebrew's Python on an Intel Mac has this folder too).
    fsReadDir: async (dir: string) =>
      dir === "/usr/lib/site-packages/requests"
        ? [{ name: "api.py", kind: "file" }]
        : Object.keys(files)
            .filter((path) => path.slice(0, path.lastIndexOf("/")) === dir)
            .map((path) => ({ name: path.split("/").pop(), kind: "file" })),
    fsReadText: async (path: string) => {
      reads.push(path);
      return files[path] ?? "";
    },
    findFilesNamed: async (name: string) => Object.keys(files).filter((p) => p.endsWith(`/${name}`)),
    indexStatus: async () => ({ files: Object.keys(files).length }),
    findFiles: async (name: string, limit: number) =>
      Object.keys(files)
        .filter((p) => p.endsWith(`/${name}`))
        .slice(0, limit)
        .map((path) => ({ path, relPath: path.slice(3) })),
    lspWorkspaceSymbols: async () => symbols.list,
    runContainerPath: async (path: string, target: string) =>
      (target === "web"
        ? {
            "/app/pkg/main.py": "/p/pkg/main.py",
            "/usr/lib/site-packages/requests/api.py": "/snap/fs/usr/lib/site-packages/requests/api.py",
          }
        : {})[path as "/app/pkg/main.py"] ?? null,
  },
}));

const { declarationLine, jvmClassCandidates, nameCandidates, openTarget, resolveJvmLoggerLinks, resolveTarget } = await import("./navigate");

describe("ambiguous paths in console output", () => {
  it("keeps the local name search when neither candidate exists", async () => {
    const [link] = findOutputLinks("at fn (/proj/lib in missing/main.py:10:2)");
    if (link?.kind !== "file") throw new Error("missing link");
    expect(await resolveTarget(link.target, "/p")).toBe("/p/aaa/main.py");
  });

  it.each([
    ["Compiling /proj/lib in src/foo.rs:10", "/p/src/foo.rs"],
    ["Compiling /proj/lib in src/foo.rs:10:2", "/p/src/foo.rs"],
    ["/p/My Project/src/foo.rs:10:2", "/p/My Project/src/foo.rs"],
    ["at tests/My Project/src/foo.rs:10", "/p/tests/My Project/src/foo.rs"],
  ])("opens the existing path in %s before looking up the file name", async (text, expected) => {
    const paths = ["/p/other/foo.rs", "/p/src/foo.rs", "/p/Project/src/foo.rs", expected];
    for (const path of paths) files[path] = "";
    try {
      const [link] = findOutputLinks(text);
      if (link?.kind !== "file") throw new Error(text);
      expect(await resolveTarget(link.target, "/p")).toBe(expected);
    } finally {
      for (const path of paths) delete files[path];
    }
  });
});

describe("JVM frame candidates", () => {
  it("lists every project file a frame can be, for a chooser", async () => {
    const free = "/p/app/src/free/java/com/acme/flavor/Config.kt";
    const paid = "/p/app/src/paid/java/com/acme/flavor/Config.kt";
    const moved = "/p/app/src/main/kotlin/Config.kt";
    files[free] = files[paid] = "package com.acme.flavor\nobject Config";
    files[moved] = "package com.acme.moved\nobject Config";
    const header = "/p/core/src/main/kotlin/Config.kt";
    files[header] = "// Sources: src/main/*.kt\npackage com.acme.header\n/** Configuration. */\nobject Config";
    const commented = "/p/lib/src/main/kotlin/Config.kt";
    files[commented] = "/*\npackage com.acme.flavor\n*/\n// package com.acme.flavor\npackage org.other\nobject Config";
    try {
      expect((await nameCandidates(jvmFrameTarget("com.acme.flavor.Config", "Config.kt", 9))).sort()).toEqual([
        free,
        paid,
      ]);
      // Not under its package directory: the declared package decides.
      expect(await nameCandidates(jvmFrameTarget("com.acme.moved.Config", "Config.kt", 9))).toEqual([moved]);
      // Under its package directory in one source set, outside it in another: both, path first.
      const paidFlat = "/p/app/src/paid/kotlin/Config.kt";
      files[paidFlat] = "package com.acme.flavor\nobject Config";
      delete files[paid];
      try {
        expect(await nameCandidates(jvmFrameTarget("com.acme.flavor.Config", "Config.kt", 9))).toEqual([
          free,
          paidFlat,
        ]);
      } finally {
        delete files[paidFlat];
        files[paid] = files[free];
      }
      // A `/*` inside a line comment does not hide the package line after it.
      expect(await nameCandidates(jvmFrameTarget("com.acme.header.Config", "Config.kt", 9))).toEqual([header]);
      // A framework class the project does not have.
      expect(await nameCandidates(jvmFrameTarget("android.app.Activity", "Activity.java", 1))).toEqual([]);
    } finally {
      delete files[free];
      delete files[paid];
      delete files[moved];
      delete files[commented];
      delete files[header];
    }
  });
});

describe("a project on a network share", () => {
  it("opens the file the output names, not another of the same name", async () => {
    const root = "//?/UNC/nas/work/app";
    const paths = [`${root}/old/src/net.rs`, `${root}/src/net.rs`];
    for (const path of paths) files[path] = "";
    try {
      const [link] = findOutputLinks("  --> src/net.rs:10:2");
      if (link?.kind !== "file") throw new Error("missing link");
      expect(await resolveTarget(link.target, root)).toBe(`${root}/src/net.rs`);
    } finally {
      for (const path of paths) delete files[path];
    }
  });
});


describe("JVM logger class candidates", () => {
  it("matches full and package-abbreviated class names and keeps every match for a chooser", async () => {
    const first = "/p/src/main/java/com/tencent/camera/module/misc/M.java";
    const second = "/p/lib/src/main/java/com/thirdparty/camera/more/misc/M.java";
    const service = "/p/src/main/kotlin/com/acme/OrderService.kt";
    files[first] = "package com.tencent.camera.module.misc;\nclass M {}";
    files[second] = "package com.thirdparty.camera.more.misc;\nclass M {}";
    files[service] = "package com.acme\nclass OrderService";
    try {
      const short = findJvmLoggerLinks("c.t.c.m.m.M.selectDrawingFilesByMbNoList - [debug,143]").find(
        (link) => link.kind === "file" && link.target.jvmClass,
      );
      const full = findJvmLoggerLinks("INFO com.acme.OrderService.save - started").find(
        (link) => link.kind === "file" && link.target.jvmClass,
      );
      expect(short?.kind).toBe("file");
      expect(full?.kind).toBe("file");
      if (short?.kind !== "file" || full?.kind !== "file") throw new Error("missing JVM logger link");
      expect(await jvmClassCandidates(short.target)).toEqual([first, second]);
      expect(await jvmClassCandidates(full.target)).toEqual([service]);
      expect(await resolveTarget(full.target, "/p")).toBe(service);
      expect(await jvmClassCandidates({ ...short.target, className: "c.t.c.m.m.Unknown" })).toEqual([]);
      expect(await resolveJvmLoggerLinks("INFO com.unknown.Missing.save - started")).toEqual([]);
      expect(await resolveJvmLoggerLinks("INFO com.acme.OrderService.save - started")).toEqual([
        expect.objectContaining({ target: expect.objectContaining({ className: "com.acme.OrderService" }) }),
      ]);
    } finally {
      delete files[first];
      delete files[second];
      delete files[service];
    }
  });

  it("opens the standard Choose Target File popup for ambiguous short names", async () => {
    const first = "/p/a/src/main/java/com/acme/OrderService.java";
    const second = "/p/b/src/main/java/com/acme/OrderService.java";
    files[first] = "package com.acme;\nclass OrderService {}";
    files[second] = "package com.acme;\nclass OrderService {}";
    chooser.openPopup.mockClear();
    try {
      const target = findJvmLoggerLinks("INFO c.a.OrderService.save(OrderService.java:42) - started").find(
        (link) => link.kind === "file" && link.target.jvmClass,
      );
      if (target?.kind !== "file") throw new Error("missing JVM logger link");
      await openTarget(target.target, "/p");
      expect(chooser.openPopup).toHaveBeenCalledTimes(1);
      expect(chooser.openPopup).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "list",
          anchor: "center",
          targetKind: "targetFile",
          title: "Choose Target File",
          items: expect.arrayContaining([
            expect.objectContaining({ path: first, range: { start: { line: 41, col: 0 }, end: { line: 41, col: 0 } }, kind: "class" }),
            expect.objectContaining({ path: second, range: { start: { line: 41, col: 0 }, end: { line: 41, col: 0 } }, kind: "class" }),
          ]),
        }),
      );
    } finally {
      delete files[first];
      delete files[second];
    }
  });
});

describe("JS tests without a line", () => {
  it("are found in their file by describe chain and name", async () => {
    expect(await declarationLine("/p/cypress/e2e/cart.cy.ts", ["cart", "totals", "adds"])).toBe(4);
    expect(await declarationLine("/p/cypress/e2e/cart.cy.ts", ["cart", "adds"])).toBe(2);
    expect(await declarationLine("/p/cypress/e2e/cart.cy.ts", ["cart", "gone"])).toBeUndefined();
    // The first call loads the run targets' parsers.
  }, 60_000);
});

describe("Django test modules without a reported file", () => {
  const at = (path: string) => ({ path, resolve: "pythonModule" as const, test: ["ProductPagesTests", "test_detail"] });

  it("resolves the full module and declaration, not a same-named file", async () => {
    const source = "/p/website/shop/tests.py";
    files[source] =
      "from django.test import SimpleTestCase\n\nclass ProductPagesTests(SimpleTestCase):\n    def test_detail(self):\n        pass";
    files["/p/other/tests.py"] = files[source]!;
    files["/p/other/shop/tests.py"] = files[source]!;
    try {
      expect(await resolveTarget(at("shop.tests"), "/p/website")).toBe(source);
      expect(await declarationLine(source, at("shop.tests").test)).toBe(4);
      expect(await resolveTarget(at("shop.tests"), "/p")).toBeNull();
      expect(await resolveTarget(at("missing.tests"), "/p/website")).toBeNull();
    } finally {
      delete files[source];
      delete files["/p/other/tests.py"];
      delete files["/p/other/shop/tests.py"];
    }
  });

  it("finds the package module's __init__.py in a src layout", async () => {
    const source = "/p/src/shop/tests/__init__.py";
    files[source] = "class ProductPagesTests(SimpleTestCase):\n    def test_detail(self):\n        pass";
    try {
      expect(await resolveTarget(at("shop.tests"), "/p")).toBe(source);
      expect(await declarationLine(source, at("shop.tests").test)).toBe(2);
    } finally {
      delete files[source];
    }
  });
});

describe("paths printed in a container", () => {
  const at = (path: string) => ({ path, line: 3, resolve: "path" as const });

  it("tries only an exact project path when the spaced container path cannot be mapped", async () => {
    const previous = useProject.getState().project;
    useProject.setState({ project: { root: "/p" } as NonNullable<typeof previous> });
    files["/p/src/foo.rs"] = files["/outside/foo.rs"] = "";
    try {
      const [link] = findOutputLinks("Compiling /proj/lib in src/foo.rs:10");
      if (link?.kind !== "file") throw new Error("missing link");
      expect(await resolveTarget(link.target, "/p/module", null, "web")).toBe("/p/src/foo.rs");
      expect(await resolveTarget({ ...at("/app/pkg/main.py"), fallbackPath: "src/foo.rs" }, "/p", null, "web")).toBe(
        "/p/pkg/main.py",
      );
      const missing = ["missing/foo.rs", "dir/../../outside/foo.rs", "/outside/foo.rs"];
      const resolved = await Promise.all(
        missing.map((fallbackPath) => resolveTarget({ ...link.target, fallbackPath }, "/p", null, "web")),
      );
      expect(resolved).toEqual([null, null, null]);
    } finally {
      useProject.setState({ project: previous });
      delete files["/p/src/foo.rs"];
      delete files["/outside/foo.rs"];
    }
  });

  it("open the mounted project file or the copied library, not any file of that name", async () => {
    expect(await resolveTarget(at("/app/pkg/main.py"), "/p", null, "web")).toBe("/p/pkg/main.py");
    expect(await resolveTarget(at("/usr/lib/site-packages/requests/api.py"), "/p", null, "web")).toBe(
      "/snap/fs/usr/lib/site-packages/requests/api.py",
    );
  });

  it("never open a host file or a same-named project file instead", async () => {
    // Not copied (the standard library), or another target's run: nothing, not /p/pkg/__init__.py.
    expect(await resolveTarget(at("/usr/local/lib/python3.12/json/__init__.py"), "/p", null, "web")).toBeNull();
    expect(await resolveTarget(at("/app/pkg/main.py"), "/p", null, "worker")).toBeNull();
    // A local run keeps the host file and the name search.
    expect(await resolveTarget(at("/usr/lib/site-packages/requests/api.py"), "/p")).toBe(
      "/usr/lib/site-packages/requests/api.py",
    );
    expect(await resolveTarget(at("/usr/local/lib/python3.12/json/__init__.py"), "/p")).toBe("/p/pkg/__init__.py");
  });
});

describe("JVM stack frame resolution", () => {
  afterEach(() => {
    symbols.list = [];
    useRemote.setState({ session: null });
  });

  it("picks the file of the frame's package, not any file of that name", async () => {
    expect(await resolveTarget(jvmFrameTarget("com.acme.Util", "Util.java", 3), "/p")).toBe(
      "/p/src/main/java/com/acme/Util.java",
    );
    expect(await resolveTarget(jvmFrameTarget("org.other.Util", "Util.java", 3), "/p")).toBe("/p/other/Util.java");
  });

  it("finds Kotlin files outside their package directory by their package declaration", async () => {
    expect(await resolveTarget(jvmFrameTarget("com.acme.orders.OrdersKt", "Orders.kt", 1), "/p")).toBe(
      "/p/src/main/kotlin/Orders.kt",
    );
  });

  it.each(["java", "kt", "scala", "groovy"])("keeps the package in a crowded %s source lookup", async (ext) => {
    const otherPaths = Array.from({ length: 60 }, (_, i) => `/p/module${i}/src/other${i}/AService.${ext}`);
    const source = `/p/service/src/main/${ext}/com/example/AService.${ext}`;
    for (const [i, path] of otherPaths.entries()) files[path] = `package other${i};`;
    files[source] = "package com.example;";
    symbols.list = [
      {
        name: "AService",
        kind: "class",
        container: "com.example",
        location: { path: "jdt://contents/AService.class", uri: "jdt://contents/AService.class" },
      },
    ];
    try {
      reads.length = 0;
      expect(await resolveTarget(jvmFrameTarget("com.example.AService", `AService.${ext}`, 52), "/p")).toBe(source);
      // The file is in its package directory: the others aren't read.
      expect(reads).toEqual([]);
    } finally {
      for (const path of [...otherPaths, source]) delete files[path];
    }
  });

  it.each([false, true])(
    "finds nonstandard package directories beyond the fuzzy limit (old remote: %s)",
    async (legacy) => {
      if (legacy)
        useRemote.setState({
          session: {
            target: { kind: "wsl", distro: "Ubuntu" },
            root: "/p",
            host: "Ubuntu",
            os: "linux",
            commands: ["find_files", "index_status"],
          },
        });
      const others = Array.from({ length: 65 }, (_, i) => `/p/other${i}/Orders.kt`);
      const source = "/p/special/src/Orders.kt";
      for (const [i, path] of others.entries()) files[path] = `package other${i}`;
      files[source] = "package com.example.orders\nfun main() {}";
      try {
        expect(await resolveTarget(jvmFrameTarget("com.example.orders.OrdersKt", "Orders.kt", 1), "/p")).toBe(source);
      } finally {
        for (const path of [...others, source]) delete files[path];
      }
    },
  );

  it("library classes open the language server's source, else nothing", async () => {
    expect(await resolveTarget(jvmFrameTarget("java.util.ArrayList", "ArrayList.java", 427), "/p")).toBeNull();
    symbols.list = [
      {
        name: "ArrayList",
        kind: "class",
        container: "java.util",
        location: { path: "jdt://contents/ArrayList.class", uri: "jdt://contents/ArrayList.class" },
      },
    ];
    expect(await resolveTarget(jvmFrameTarget("java.util.ArrayList", "ArrayList.java", 427), "/p")).toBe(
      "jdt://contents/ArrayList.class",
    );
    // Same simple name in another package isn't it.
    expect(await resolveTarget(jvmFrameTarget("java.awt.List$X", "List.java", 1), "/p")).toBeNull();
  });
});

/** A Maven project of the multi-module fixture: its folder, artifact and the modules it depends on. */
function moduleProject(dir: string, artifactId: string, dependsOn: string[] = []): MavenProject {
  return {
    pom: dir ? `${dir}/pom.xml` : "pom.xml",
    dir,
    groupId: "com.example",
    artifactId,
    version: "1.0",
    packaging: dir ? "jar" : "pom",
    displayName: artifactId,
    parent: null,
    modules: [],
    aggregated: !!dir,
    plugins: [],
    dependencies: dependsOn.map((target) => ({
      groupId: "com.example",
      artifactId: target,
      version: "1.0",
      type: "jar",
      classifier: null,
      scope: "compile",
      optional: false,
      children: [],
    })),
    profiles: [],
    javaVersion: 8,
    sourceEncoding: null,
    command: "mvn",
    options: [],
    env: {},
  };
}

describe("JVM stack frames of a multi-module build", () => {
  afterEach(() => useBuildModel.setState({ root: null, model: null, gradleOffline: false }));

  /** module-a/b/c each hold com.example.task.DoTaskController; app depends on module-c only. */
  const multiModule = (): MavenModel => ({
    projects: [
      moduleProject(
        "",
        "repro-parent",
        ["module-a", "module-b", "module-c", "app"].map((d) => `unused-${d}`),
      ),
      moduleProject("module-a", "module-a"),
      moduleProject("module-b", "module-b"),
      moduleProject("module-c", "module-c"),
      moduleProject("app", "app", ["module-c"]),
    ],
    profiles: [],
    syncedAt: 0,
    stale: false,
    syncError: null,
  });

  it("opens the copy the run's module depends on, not the first one the index lists", async () => {
    const tail = "src/main/java/com/example/task/DoTaskController.java";
    const dirs = ["module-a", "module-b", "module-c"];
    for (const dir of dirs) files[`/p/${dir}/${tail}`] = "package com.example.task;\nclass DoTaskController {}";
    useBuildModel.setState({ root: "/p", model: { maven: multiModule() }, gradleOffline: false });
    try {
      // The frame names module-c's class, whose line 107 throws; module-a's copy is what a
      // name-only lookup finds first.
      expect(
        await resolveTarget(
          jvmFrameTarget("com.example.task.DoTaskController", "DoTaskController.java", 107),
          "/p/app",
          "app",
        ),
      ).toBe(`/p/module-c/${tail}`);
    } finally {
      for (const dir of dirs) delete files[`/p/${dir}/${tail}`];
    }
  });

  it("keeps the name-only lookup when the run's module is unknown", async () => {
    const tail = "src/main/java/com/example/task/DoTaskController.java";
    for (const dir of ["module-a", "module-c"]) files[`/p/${dir}/${tail}`] = "package com.example.task;";
    useBuildModel.setState({ root: "/p", model: { maven: multiModule() }, gradleOffline: false });
    try {
      expect(
        await resolveTarget(jvmFrameTarget("com.example.task.DoTaskController", "DoTaskController.java", 107), "/p"),
      ).toBe(`/p/module-a/${tail}`);
    } finally {
      for (const dir of ["module-a", "module-c"]) delete files[`/p/${dir}/${tail}`];
    }
  });
});
