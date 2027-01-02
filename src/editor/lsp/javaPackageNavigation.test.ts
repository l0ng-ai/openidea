import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { commands, ProjectInfo } from "@/platform/ipc";
import { registerAction } from "@/platform/actions";
import { resetNavigationModifier } from "@/platform/navigationModifier";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";

const fsFindPackageDir = vi.hoisted(() => vi.fn<typeof commands.fsFindPackageDir>());
const lspGoto = vi.hoisted(() => vi.fn<typeof commands.lspGoto>());
const indexDefinitions = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      fsFindPackageDir,
      lspGoto,
      lspGotoDefinition: async (
        doc: Parameters<typeof lspGoto>[0],
        pos: Parameters<typeof lspGoto>[1],
        exact: Parameters<typeof lspGoto>[3],
      ) => {
        const answer = await lspGoto(doc, pos, "definition", exact);
        if (answer.status !== "ok") return answer;
        return { status: "ok" as const, data: { targets: answer.data, origin: null } };
      },
    },
  };
});
vi.mock("./syntaxFallback", async (orig) => ({
  ...(await orig<object>()),
  indexDefinitions,
}));

const { packageRoots, packageSegmentAt } = await import("./javaPackageNavigation");
const { gotoTargets, navigationExtension } = await import("./navigation");
const { invalidateConfigurationNavigation } = await import("./configurationNavigation");
const { lspDoc } = await import("./lsp");
const { setLibraryRoots } = await import("@/editor/api");

// #9071: ⌘-click on a package segment selects the package in the Project view, as in IDEA.
describe("Java package segments", () => {
  const pkg = "package ruiseki.okcore.client.model.unbaked;";
  const imp = "import ruiseki.okcore.client.model.unbaked.CableModel;";
  const at = (line: string, col: number) => packageSegmentAt(line, col)?.name ?? null;

  it("names the package up to the clicked segment", () => {
    expect(at(pkg, pkg.indexOf("unbaked") + 2)).toBe("ruiseki.okcore.client.model.unbaked");
    expect(at(pkg, pkg.indexOf("okcore"))).toBe("ruiseki.okcore");
    expect(at(imp, imp.indexOf("client") + 6)).toBe("ruiseki.okcore.client");
    expect(at("import static a.b.Util.max;", 16)).toBe("a.b");
    expect(at("import java.util.*;", 13)).toBe("java.util");
  });

  it("tells the whole package of the line, to find the library it comes from", () => {
    const within = (line: string, col: number) => packageSegmentAt(line, col)?.within;
    expect(within(imp, imp.indexOf("ruiseki"))).toBe("ruiseki.okcore.client.model.unbaked");
    expect(within(pkg, pkg.indexOf("ruiseki"))).toBe("ruiseki.okcore.client.model.unbaked");
    expect(within("import java.util.Map.Entry;", 8)).toBe("java.util");
    expect(within("import java.util.*;", 8)).toBe("java.util");
    expect(within("import static a.b.Util.max;", 14)).toBe("a.b");
  });

  it("keeps Unicode segments in declarations, imports and module directives", () => {
    for (const line of [
      "package com.示例.服务;",
      "import static com.示例.服务.Service.id;",
      "import com.示例.服务.*;",
      "exports com.示例.服务 to consumer;",
      "provides org.api.Service with org.impl.First, com.示例.服务.Second;",
    ]) {
      expect(packageSegmentAt(line, line.indexOf("示例") + 1)).toEqual({ name: "com.示例", within: "com.示例.服务" });
    }
    const line = "import org.café.$tools.Service;";
    expect(at(line, line.indexOf("tools"))).toBe("org.café.$tools");
    expect(at(line, line.indexOf("Service"))).toBeNull();
  });

  it("infers the source root from a Unicode package declaration", () => {
    expect(packageRoots("/p/src/main/java/com/示例/服务/Service.java", "package com.示例.服务;")).toEqual([
      "/p/src/main/java",
      "/p/src/test/java",
    ]);
  });

  it("leaves types and other lines to the server", () => {
    expect(at(imp, imp.indexOf("CableModel") + 1)).toBeNull();
    expect(at("import static a.b.Util.max;", 20)).toBeNull();
    expect(at("import static a.b.Util.inner.max;", 25)).toBeNull();
    expect(at("String unbaked = model;", 3)).toBeNull();
    expect(at(pkg, 2)).toBeNull();
  });

  it("finds the source root from the file's package line, with the main / test counterpart", () => {
    const text = `${pkg}\nclass A {}`;
    expect(packageRoots("/p/src/main/java/ruiseki/okcore/client/model/unbaked/A.java", text)).toEqual([
      "/p/src/main/java",
      "/p/src/test/java",
    ]);
    expect(packageRoots("/p/src/A.java", "class A {}")).toEqual(["/p/src"]);
    expect(packageRoots("/p/elsewhere/A.java", text)).toEqual([]);
    expect(packageRoots("/p/src/main/java/module-info.java", "module com.acme.app {}")).toEqual([
      "/p/src/main/java",
      "/p/src/test/java",
    ]);
  });

  it("names package segments of module-info directives, leaving types and module names alone", () => {
    const exports = "    exports com.acme.api to com.acme.client;";
    expect(at(exports, exports.indexOf("acme"))).toBe("com.acme");
    expect(at(exports, exports.indexOf("api") + 3)).toBe("com.acme.api");
    expect(at(exports, exports.indexOf("client"))).toBeNull();
    const opens = "    opens com.acme.internal;";
    expect(at(opens, opens.indexOf("internal"))).toBe("com.acme.internal");
    expect(at("    uses com.acme.api.Service;", "    uses com.acme.api.Service;".indexOf("api") + 1)).toBe(
      "com.acme.api",
    );
    expect(at("    uses com.acme.api.Service;", "    uses com.acme.api.Service;".indexOf("Service"))).toBeNull();
    const provides = "    provides com.acme.api.Service with com.acme.impl.FirstImpl, com.acme.alt.SecondImpl;";
    expect(at(provides, provides.indexOf("api"))).toBe("com.acme.api");
    expect(at(provides, provides.indexOf("impl") + 1)).toBe("com.acme.impl");
    expect(at(provides, provides.indexOf("alt") + 1)).toBe("com.acme.alt");
    expect(at(provides, provides.indexOf("FirstImpl"))).toBeNull();
    expect(at(provides, provides.indexOf("SecondImpl"))).toBeNull();
    expect(at("module com.acme.app {", 8)).toBeNull();
    expect(at("    requires java.base;", 16)).toBeNull();
  });

  it("tells the whole package of a module-info directive", () => {
    const exports = "    exports com.acme.api to com.acme.client;";
    expect(packageSegmentAt(exports, exports.indexOf("com"))?.within).toBe("com.acme.api");
    const provides = "    provides com.acme.api.Service with com.acme.impl.FirstImpl, com.acme.alt.SecondImpl;";
    expect(packageSegmentAt(provides, provides.indexOf("impl"))?.within).toBe("com.acme.impl");
    expect(packageSegmentAt(provides, provides.indexOf("alt"))?.within).toBe("com.acme.alt");
  });
});

describe("Go to Declaration on a Java package", () => {
  const JDK = "/jdk/lib/src.zip!";
  const GUAVA = "/m2/guava.jar!";
  /** The deepest package folder of each root, and where it starts (a module folder of the JDK's sources). */
  const PACKAGES: Record<string, { base: string; path: string }> = {
    "/p/app/src/main/java": { base: "", path: "com/acme/app" },
    "/p/core/src/main/java": { base: "", path: "com/acme/core" },
    "/p/services/src/main/java": { base: "", path: "com/示例/服务" },
    [JDK]: { base: "/java.base", path: "java/util" },
    [GUAVA]: { base: "", path: "com/google/common/collect" },
  };
  const TEXT = [
    "package com.acme.app;",
    "import java.util.Collections;",
    "import com.google.common.collect.*;",
    "import static com.acme.core.Util.max;",
    "import com.示例.服务.Service;",
    "import org.missing.Type;",
    "class Main {}",
  ].join("\n");
  const select = vi.fn();
  let view: EditorView;
  let disposers: (() => void)[];

  const open = (path = "/p/app/src/main/java/com/acme/app/Main.java", language = "java") =>
    new EditorView({
      state: EditorState.create({
        doc: TEXT,
        extensions: [lspDoc.of({ doc: 1, path, language, uiMode: "Java", readOnly: false }), navigationExtension()],
      }),
      parent: document.body,
    });
  /** The offset inside `segment` of the line starting with `line`. */
  const offsetOf = (line: string, segment: string) => TEXT.indexOf(segment, TEXT.indexOf(line)) + 1;
  const mouse = (type: string, offset: number) => {
    vi.spyOn(view, "posAtCoords").mockReturnValue(offset);
    view.contentDOM.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: offset }),
    );
  };
  const underlined = () => view.dom.querySelector(".cm-lsp-link")?.textContent ?? null;

  beforeEach(() => {
    usePlatform.setState({ os: "windows" });
    resetNavigationModifier();
    invalidateConfigurationNavigation();
    vi.clearAllMocks();
    lspGoto.mockResolvedValue({ status: "ok", data: [] });
    fsFindPackageDir.mockImplementation(async (roots, name, within) => {
      const dir = (pkg: string) => pkg.replaceAll(".", "/");
      const has = (root: string, pkg: string) => `${PACKAGES[root]?.path}/`.startsWith(`${dir(pkg)}/`);
      const root = roots.find((r) => within && has(r, within)) ?? roots.find((r) => has(r, name));
      return { status: "ok", data: root ? `${root}${PACKAGES[root]!.base}/${dir(name)}` : null };
    });
    useProject.setState({ project: { root: "/p", name: "p" } as ProjectInfo });
    useProjectRoots.setState({
      root: "/p",
      detected: [
        { path: "app/src/main/java", kind: "source", detectedFrom: "app/pom.xml" },
        { path: "core/src/main/java", kind: "source", detectedFrom: "core/pom.xml" },
        { path: "services/src/main/java", kind: "source", detectedFrom: "services/pom.xml" },
        { path: "core/src/main/resources", kind: "resources", detectedFrom: "core/pom.xml" },
      ],
    });
    disposers = [
      setLibraryRoots("test", [JDK, GUAVA], [JDK, GUAVA]),
      registerAction({
        id: "navigate.selectInProjectView",
        title: "Select in Project View",
        run: ({ arg }) => select(arg),
      }),
    ];
    view = open();
  });
  afterEach(() => {
    view.destroy();
    for (const dispose of disposers) dispose();
    document.body.replaceChildren();
    useProject.setState({ project: null });
    useProjectRoots.setState({ root: null, detected: [] });
    resetNavigationModifier();
    usePlatform.setState({ os: "macos" });
    vi.restoreAllMocks();
  });

  it.each([
    ["the JDK", "import java", "util", `${JDK}/java.base/java/util`],
    ["the JDK, first segment", "import java", "java", `${JDK}/java.base/java`],
    ["a dependency jar", "import com.google", "collect", `${GUAVA}/com/google/common/collect`],
    ["a dependency jar, middle segment", "import com.google", "google", `${GUAVA}/com/google`],
    ["the file's own module", "package", "acme", "/p/app/src/main/java/com/acme"],
    ["another module, static import", "import static", "core", "/p/core/src/main/java/com/acme/core"],
    ["a module with Chinese package names", "import com.示例", "服务", "/p/services/src/main/java/com/示例/服务"],
  ])("selects and underlines a package of %s", async (_, line, segment, dir) => {
    const offset = offsetOf(line, segment);
    mouse("mousemove", offset);
    await vi.waitFor(() => expect(underlined()).toBe(segment));
    expect(select).not.toHaveBeenCalled();

    mouse("mousedown", offset);
    await vi.waitFor(() => expect(select).toHaveBeenCalledExactlyOnceWith(dir));

    // Declaration or Usages from the keyboard.
    select.mockClear();
    view.dispatch({ selection: { anchor: offset } });
    await gotoTargets(view, "definition");
    expect(select).toHaveBeenCalledExactlyOnceWith(dir);
  });

  it("neither underlines nor follows a package nothing has, even when a symbol has its name", async () => {
    indexDefinitions.mockResolvedValue([{ path: "/p/A.java", name: "missing" }]);
    mouse("mousemove", offsetOf("import org", "missing"));
    await vi.waitFor(() => expect(lspGoto).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(underlined()).toBeNull();
    await gotoTargets(view, "definition", offsetOf("import org", "missing"));
    expect(select).not.toHaveBeenCalled();
    expect(indexDefinitions).not.toHaveBeenCalled();
    expect(document.querySelector(".cm-lsp-hint")?.textContent).toContain("Cannot find declaration");
  });

  it("finds a package while the language server is unavailable", async () => {
    lspGoto.mockResolvedValue({ status: "error", error: { kind: "unsupported", message: "no server" } as never });
    await gotoTargets(view, "definition", offsetOf("import java", "util"));
    expect(select).toHaveBeenCalledExactlyOnceWith(`${JDK}/java.base/java/util`);
  });

  it("looks a package of an unpacked library class up in the libraries, not next to the file", async () => {
    view.destroy();
    view = open("/cache/com/acme/app/Main.java");
    await gotoTargets(view, "definition", offsetOf("import java", "util"));
    expect(fsFindPackageDir.mock.calls.flatMap(([roots]) => roots)).not.toContain("/cache");
    expect(select).toHaveBeenCalledExactlyOnceWith(`${JDK}/java.base/java/util`);
  });
});

describe("Go to Declaration in module-info.java", () => {
  const JDK = "/jdk/lib/src.zip!";
  const APP = "/p/app/src/main/java";
  const DIRS: Record<string, { base: string; paths: string[] }> = {
    [APP]: { base: "", paths: ["com/acme/api", "com/acme/internal", "com/acme/impl", "com/acme/alt"] },
    [JDK]: { base: "java.base", paths: ["java/util"] },
  };
  const TEXT = [
    "module com.acme.app {",
    "    requires java.base;",
    "    exports com.acme.api to com.acme.client;",
    "    opens com.acme.internal;",
    "    uses com.acme.api.Service;",
    "    provides com.acme.api.Service with com.acme.impl.FirstImpl, com.acme.alt.SecondImpl;",
    "}",
  ].join("\n");
  const select = vi.fn();
  let view: EditorView;
  let disposers: (() => void)[];

  const open = (path = `${APP}/module-info.java`, doc = TEXT) =>
    new EditorView({
      state: EditorState.create({
        doc,
        extensions: [
          lspDoc.of({ doc: 1, path, language: "java", uiMode: "Java", readOnly: false }),
          navigationExtension(),
        ],
      }),
      parent: document.body,
    });
  const offsetOf = (line: string, segment: string) => TEXT.indexOf(segment, TEXT.indexOf(line)) + 1;
  const mouse = (type: string, offset: number) => {
    vi.spyOn(view, "posAtCoords").mockReturnValue(offset);
    view.contentDOM.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: offset }),
    );
  };
  const underlined = () => view.dom.querySelector(".cm-lsp-link")?.textContent ?? null;

  beforeEach(() => {
    usePlatform.setState({ os: "windows" });
    resetNavigationModifier();
    invalidateConfigurationNavigation();
    vi.clearAllMocks();
    lspGoto.mockResolvedValue({ status: "ok", data: [] });
    indexDefinitions.mockResolvedValue([]);
    fsFindPackageDir.mockImplementation(async (roots, name) => {
      const dir = name.replaceAll(".", "/");
      for (const root of roots) {
        const entry = DIRS[root];
        if (!entry) continue;
        const found = entry.paths.find((p) => p === dir || p.startsWith(`${dir}/`));
        if (found) return { status: "ok", data: `${root}/${entry.base ? `${entry.base}/` : ""}${found}` };
      }
      return { status: "ok", data: null };
    });
    useProject.setState({ project: { root: "/p", name: "p" } as ProjectInfo });
    useProjectRoots.setState({
      root: "/p",
      detected: [{ path: "app/src/main/java", kind: "source", detectedFrom: "app/pom.xml" }],
    });
    disposers = [
      setLibraryRoots("test", [JDK], [JDK]),
      registerAction({
        id: "navigate.selectInProjectView",
        title: "Select in Project View",
        run: ({ arg }) => select(arg),
      }),
    ];
    view = open();
  });
  afterEach(() => {
    view.destroy();
    for (const dispose of disposers) dispose();
    document.body.replaceChildren();
    useProject.setState({ project: null });
    useProjectRoots.setState({ root: null, detected: [] });
    resetNavigationModifier();
    usePlatform.setState({ os: "macos" });
    vi.restoreAllMocks();
  });

  it.each([
    ["exports", "api", `${APP}/com/acme/api`],
    ["opens", "internal", `${APP}/com/acme/internal`],
    ["uses", "api", `${APP}/com/acme/api`],
    ["provides", "impl", `${APP}/com/acme/impl`],
    ["provides", "alt", `${APP}/com/acme/alt`],
  ])("selects the package of %s's %s by ⌘-click and by keyboard", async (line, segment, dir) => {
    const offset = offsetOf(`    ${line}`, segment);
    mouse("mousemove", offset);
    await vi.waitFor(() => expect(underlined()).toBe(segment));
    expect(select).not.toHaveBeenCalled();

    mouse("mousedown", offset);
    await vi.waitFor(() => expect(select).toHaveBeenCalledExactlyOnceWith(dir));

    select.mockClear();
    view.dispatch({ selection: { anchor: offset } });
    await gotoTargets(view, "definition");
    expect(select).toHaveBeenCalledExactlyOnceWith(dir);
  });

  it.each([
    ["requires", "base"],
    ["exports", "client"],
    ["uses", "Service"],
    ["provides", "SecondImpl"],
  ])("does not follow %s's %s as a package", async (line, segment) => {
    await gotoTargets(view, "definition", offsetOf(`    ${line}`, segment));
    expect(select).not.toHaveBeenCalled();
  });

  it("finds a JDK package from its module-info.java", async () => {
    view.destroy();
    const jdkText = "module java.base {\n    exports java.util;\n}";
    view = open(`${JDK}/java.base/module-info.java`, jdkText);
    await gotoTargets(view, "definition", jdkText.indexOf("util", jdkText.indexOf("exports")) + 1);
    expect(select).toHaveBeenCalledExactlyOnceWith(`${JDK}/java.base/java/util`);
  });
});
