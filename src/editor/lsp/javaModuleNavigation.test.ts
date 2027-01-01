import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { commands, ProjectInfo } from "@/platform/ipc";
import { registerAction } from "@/platform/actions";
import * as api from "@/editor/api";
import { resetNavigationModifier } from "@/platform/navigationModifier";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";

const findFilesNamed = vi.hoisted(() => vi.fn<typeof commands.findFilesNamed>());
const fsReadTexts = vi.hoisted(() => vi.fn<typeof commands.fsReadTexts>());
const fsReadText = vi.hoisted(() => vi.fn<typeof commands.fsReadText>());
const fsReadRange = vi.hoisted(() => vi.fn<typeof commands.fsReadRange>());
const fsFindPackageDir = vi.hoisted(() => vi.fn<typeof commands.fsFindPackageDir>());
const fsReadDir = vi.hoisted(() => vi.fn<typeof commands.fsReadDir>());
const fsProbe = vi.hoisted(() => vi.fn<typeof commands.fsProbe>());
const lspGoto = vi.hoisted(() => vi.fn<typeof commands.lspGoto>());
const indexDefinitions = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      findFilesNamed,
      fsReadTexts,
      fsReadText,
      fsReadRange,
      fsReadDir,
      fsFindPackageDir,
      fsProbe,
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
vi.mock("./syntaxFallback", async (orig) => ({ ...(await orig<object>()), indexDefinitions }));

const { javaModuleNameAt, javaModuleTargetCached, warmJavaModuleNavigation, invalidateJavaModuleNavigation } =
  await import("./javaModuleNavigation");
const { javaPackageAt } = await import("./javaPackageNavigation");
const { gotoTargets, navigationExtension } = await import("./navigation");
const { invalidateConfigurationNavigation } = await import("./configurationNavigation");
const { lspDoc } = await import("./lsp");
const { setLibraryRoots } = api;

const JDK = "/jdk/lib/src.zip!";
const NAMED_JAR = "/m2/guava/32/guava-32.jar!";
const MANIFEST_JAR = "/m2/javax/annotation/1.3.2/javax.annotation-api-1.3.2.jar!";
const DERIVED_JAR = "/m2/demo/core/1.0/demo-core-1.0.jar!";
const MULTI_JAR = "/m2/acme/multi/1.0/multi-1.0.jar!";
const DUAL_JAR = "/m2/acme/dual/1.0/dual-1.0.jar!";
const APP = "/p/app/src/main/java/module-info.java";
const TEXT = [
  "module com.acme.app {",
  "    requires java.base;",
  "    requires static java.logging;",
  "    requires transitive com.acme.core;",
  "    requires com.google.guava;",
  "    requires java.annotation;",
  "    requires demo.core;",
  "    requires com.acme.multi;",
  "    requires com.acme.future;",
  "    requires com.acme.dual;",
  "    exports com.acme.api to com.acme.client, com.acme.tools;",
  "    opens com.acme.internal to com.acme.tools;",
  "    uses com.acme.api.Service;",
  "}",
].join("\n");
/** A `module-info.class` declaring `module` in its constant pool. */
const classWithModule = (module: string) => {
  const name = [...new TextEncoder().encode(module)];
  const bytes = [0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 65, 0, 4, 1, name.length >> 8, name.length & 0xff, ...name, 19, 0, 1];
  bytes.push(1, 0, 6, ...new TextEncoder().encode("Module"));
  // Flags, this and super class, no interfaces / fields / methods, then the Module attribute.
  bytes.push(0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 3, 0, 0, 0, 2, 0, 2);
  return btoa(String.fromCharCode(...bytes));
};
const GUAVA_CLASS = classWithModule("com.google.guava");
const MODULES: Record<string, string> = {
  [APP]: TEXT,
  "/p/core/src/main/java/module-info.java": "module com.acme.core {}",
  "/p/client/src/main/java/module-info.java": "module com.acme.client {}",
  "/p/tools/src/main/java/module-info.java": "open module com.acme.tools {}",
};

describe("module-info module names", () => {
  const view = (text: string, path = APP) =>
    new EditorView({
      state: EditorState.create({
        doc: text,
        extensions: [lspDoc.of({ doc: 1, path, language: "java", uiMode: "Java", readOnly: false })],
      }),
      parent: document.body,
    });
  const nameAt = (text: string, segment: string) => {
    const ed = view(text);
    const offset = text.indexOf(segment) + 1;
    const found = javaModuleNameAt(ed, offset);
    ed.destroy();
    return found ? { name: found.name, text: text.slice(found.from, found.to) } : null;
  };

  afterEach(() => document.body.replaceChildren());

  it("names the whole module reference in requires and to clauses", () => {
    expect(nameAt(TEXT, "java.base")).toEqual({ name: "java.base", text: "java.base" });
    expect(nameAt(TEXT, "java.logging")).toEqual({ name: "java.logging", text: "java.logging" });
    expect(nameAt(TEXT, "com.acme.core")).toEqual({ name: "com.acme.core", text: "com.acme.core" });
    expect(nameAt(TEXT, "com.acme.client")).toEqual({ name: "com.acme.client", text: "com.acme.client" });
    expect(nameAt(TEXT, "com.acme.tools")).toEqual({ name: "com.acme.tools", text: "com.acme.tools" });
  });

  it("names module references across line breaks", () => {
    const multiline = [
      "module com.acme.app {",
      "    requires",
      "        static java.logging;",
      "    exports com.acme.api to",
      "        com.acme.client,",
      "        com.acme.tools;",
      "}",
    ].join("\n");
    expect(nameAt(multiline, "java.logging")).toEqual({ name: "java.logging", text: "java.logging" });
    expect(nameAt(multiline, "com.acme.client")).toEqual({ name: "com.acme.client", text: "com.acme.client" });
    expect(nameAt(multiline, "com.acme.tools")).toEqual({ name: "com.acme.tools", text: "com.acme.tools" });
  });

  it("finds package segments in a multi-line provides ... with", () => {
    const multiline = [
      "module com.acme.app {",
      "    provides com.acme.api.Service with",
      "        com.acme.impl.FirstImpl,",
      "        com.acme.alt.SecondImpl;",
      "}",
    ].join("\n");
    const ed = view(multiline);
    const expected: [string, string][] = [
      ["api", "com.acme.api"],
      ["impl", "com.acme.impl"],
      ["alt", "com.acme.alt"],
    ];
    for (const [segment, pkg] of expected) {
      expect(javaPackageAt(ed, multiline.indexOf(segment) + 1)?.name).toBe(pkg);
    }
    ed.destroy();
  });

  it("ignores comments and module annotations when locating the directive", () => {
    const commented = [
      "/* Copyright; module fake { } */",
      '@SuppressWarnings({"unchecked"})',
      "module com.acme.app {",
      "    // requires java.base; // stale",
      "    requires java.logging;",
      "    exports com.acme.api to com.acme.client;",
      "}",
    ].join("\n");
    expect(nameAt(commented, "java.logging")).toEqual({ name: "java.logging", text: "java.logging" });
    expect(nameAt(commented, "com.acme.client")).toEqual({ name: "com.acme.client", text: "com.acme.client" });
  });

  it("leaves the module declaration, packages, types and other files alone", () => {
    expect(nameAt(TEXT, "com.acme.app {")).toBeNull();
    expect(nameAt(TEXT, "com.acme.api to")).toBeNull();
    expect(nameAt(TEXT, "com.acme.api.Service")).toBeNull();
    expect(nameAt("import java.util.List;", "java.util")).toBeNull();
  });
});

describe("Go to Declaration on a Java module name", () => {
  let view: EditorView;
  let disposers: (() => void)[];
  let open: ReturnType<typeof vi.spyOn>;
  const select = vi.fn();

  const offsetOf = (line: string, segment: string) => TEXT.indexOf(segment, TEXT.indexOf(line)) + 2;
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
    invalidateJavaModuleNavigation();
    api.setJavaRuntimeMajor(11);
    api.setJavaRuntimeForPath(null);
    vi.clearAllMocks();
    lspGoto.mockResolvedValue({ status: "ok", data: [] });
    indexDefinitions.mockResolvedValue([]);
    findFilesNamed.mockImplementation(async (name) => ({
      status: "ok",
      data: name === "module-info.java" ? Object.keys(MODULES) : [],
    }));
    fsReadTexts.mockImplementation(async (paths) => ({
      status: "ok",
      data: paths.map((p) => MODULES[p] ?? null),
    }));
    const CLASSES: Record<string, string> = {
      [`${NAMED_JAR}/module-info.class`]: GUAVA_CLASS,
      [`${MULTI_JAR}/META-INF/versions/11/module-info.class`]: classWithModule("com.acme.multi"),
      [`${MULTI_JAR}/META-INF/versions/17/module-info.class`]: classWithModule("com.acme.future"),
      [`${MULTI_JAR}/module-info.class`]: classWithModule("com.acme.legacy"),
      [`${DUAL_JAR}/META-INF/versions/11/module-info.class`]: classWithModule("com.acme.dual"),
      [`${DUAL_JAR}/META-INF/versions/17/module-info.class`]: classWithModule("com.acme.dual"),
    };
    fsReadRange.mockImplementation(async (path) =>
      CLASSES[String(path)]
        ? { status: "ok", data: { offset: 0, data: CLASSES[String(path)]!, total: 32 } as never }
        : { status: "error", error: { kind: "notFound", message: "not found" } as never },
    );
    const MANIFESTS: Record<string, string> = {
      [`${MANIFEST_JAR}/META-INF/MANIFEST.MF`]: "Manifest-Version: 1.0\nAutomatic-Module-Name: java.annotation\n",
      [`${MULTI_JAR}/META-INF/MANIFEST.MF`]: "Manifest-Version: 1.0\nMulti-Release: true\n",
      [`${DUAL_JAR}/META-INF/MANIFEST.MF`]: "Manifest-Version: 1.0\nMulti-Release: true\n",
    };
    fsReadText.mockImplementation(async (path) =>
      MANIFESTS[String(path)]
        ? { status: "ok", data: MANIFESTS[String(path)]! }
        : { status: "error", error: { kind: "notFound", message: "not found" } as never },
    );
    fsReadDir.mockImplementation(async (path) =>
      path === `${MULTI_JAR}/META-INF/versions` || path === `${DUAL_JAR}/META-INF/versions`
        ? {
            status: "ok",
            data: ["8", "9", "11", "17"].map((name) => ({ name, kind: "dir", path: `${path}/${name}` })) as never,
          }
        : { status: "error", error: { kind: "notFound", message: "not found" } as never },
    );
    fsFindPackageDir.mockImplementation(async (roots, name) => {
      const dir = name.replaceAll(".", "/");
      const found = ["com/acme/api", "com/acme/internal", "com/acme/impl", "com/acme/alt"].find(
        (p) => p === dir || p.startsWith(`${dir}/`),
      );
      return {
        status: "ok",
        data: found && roots.includes("/p/app/src/main/java") ? `/p/app/src/main/java/${found}` : null,
      };
    });
    const JDK_MODULES = [`${JDK}/java.base/module-info.java`, `${JDK}/java.logging/module-info.java`];
    fsProbe.mockImplementation(async (path) =>
      JDK_MODULES.includes(String(path))
        ? { status: "ok", data: { size: 1, binary: false, tooLarge: false } as never }
        : { status: "error", error: { kind: "notFound", message: "not found" } as never },
    );
    useProject.setState({ project: { root: "/p", name: "p" } as ProjectInfo });
    useProjectRoots.setState({
      root: "/p",
      detected: [{ path: "app/src/main/java", kind: "source", detectedFrom: "app/pom.xml" }],
    });
    open = vi.spyOn(api, "openCodeLocation").mockResolvedValue();
    disposers = [
      setLibraryRoots(
        "test",
        [JDK, `${JDK}/java.base`, `${JDK}/java.logging`, NAMED_JAR, MANIFEST_JAR, DERIVED_JAR, MULTI_JAR, DUAL_JAR],
        [`${JDK}/java.base`, `${JDK}/java.logging`],
      ),
      registerAction({
        id: "navigate.selectInProjectView",
        title: "Select in Project View",
        run: ({ arg }) => select(arg),
      }),
    ];
    view = new EditorView({
      state: EditorState.create({
        doc: TEXT,
        extensions: [
          lspDoc.of({ doc: 1, path: APP, language: "java", uiMode: "Java", readOnly: false }),
          navigationExtension(),
        ],
      }),
      parent: document.body,
    });
  });
  afterEach(() => {
    view.destroy();
    for (const dispose of disposers) dispose();
    document.body.replaceChildren();
    useProject.setState({ project: null });
    useProjectRoots.setState({ root: null, detected: [] });
    resetNavigationModifier();
    usePlatform.setState({ os: "macos" });
    api.setJavaRuntimeMajor(null);
    api.setJavaRuntimeForPath(null);
    vi.restoreAllMocks();
    invalidateJavaModuleNavigation();
  });

  it.each([
    ["    requires java.base;", "java.base", `${JDK}/java.base/module-info.java`],
    ["    requires static java.logging;", "java.logging", `${JDK}/java.logging/module-info.java`],
    ["    requires transitive com.acme.core;", "com.acme.core", "/p/core/src/main/java/module-info.java"],
    [
      "    exports com.acme.api to com.acme.client, com.acme.tools;",
      "com.acme.client",
      "/p/client/src/main/java/module-info.java",
    ],
    ["    opens com.acme.internal to com.acme.tools;", "com.acme.tools", "/p/tools/src/main/java/module-info.java"],
  ])("opens the descriptor of %s's %s by ⌘-click and by keyboard", async (line, moduleName, target) => {
    const offset = offsetOf(line, moduleName);
    mouse("mousemove", offset);
    await vi.waitFor(() => expect(underlined()).toBe(moduleName));
    expect(open).not.toHaveBeenCalled();

    mouse("mousedown", offset);
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith(target));

    open.mockClear();
    view.dispatch({ selection: { anchor: offset } });
    await gotoTargets(view, "definition");
    expect(open).toHaveBeenCalledExactlyOnceWith(target);
    expect(select).not.toHaveBeenCalled();
  });

  it("opens module-info.class of a named dependency JAR", async () => {
    const offset = offsetOf("    requires com.google.guava;", "com.google.guava");
    mouse("mousemove", offset);
    await vi.waitFor(() => expect(underlined()).toBe("com.google.guava"));
    mouse("mousedown", offset);
    await vi.waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith(`${NAMED_JAR}/module-info.class`));
    expect(select).not.toHaveBeenCalled();
  });

  it("opens the Automatic-Module-Name header of an automatic module", async () => {
    const offset = offsetOf("    requires java.annotation;", "java.annotation");
    mouse("mousemove", offset);
    await vi.waitFor(() => expect(underlined()).toBe("java.annotation"));
    mouse("mousedown", offset);
    await vi.waitFor(() =>
      expect(open).toHaveBeenCalledExactlyOnceWith(`${MANIFEST_JAR}/META-INF/MANIFEST.MF`, { line: 1, col: 0 }),
    );
  });

  it("selects the library node of an automatic module named after its JAR", async () => {
    const offset = offsetOf("    requires demo.core;", "demo.core");
    mouse("mousemove", offset);
    await vi.waitFor(() => expect(underlined()).toBe("demo.core"));
    mouse("mousedown", offset);
    await vi.waitFor(() => expect(select).toHaveBeenCalledExactlyOnceWith(DERIVED_JAR));
    expect(open).not.toHaveBeenCalled();
  });

  it("prefers the highest versioned module-info.class of a multi-release JAR", async () => {
    const offset = offsetOf("    requires com.acme.multi;", "com.acme.multi");
    mouse("mousemove", offset);
    await vi.waitFor(() => expect(underlined()).toBe("com.acme.multi"));
    mouse("mousedown", offset);
    await vi.waitFor(() =>
      expect(open).toHaveBeenCalledExactlyOnceWith(`${MULTI_JAR}/META-INF/versions/11/module-info.class`),
    );
  });

  it("ignores descriptors newer than the runtime JDK", async () => {
    await gotoTargets(view, "definition", offsetOf("    requires com.acme.future;", "com.acme.future"));
    expect(open).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    await gotoTargets(view, "definition", offsetOf("    requires com.acme.multi;", "com.acme.multi"));
    expect(open).toHaveBeenCalledExactlyOnceWith(`${MULTI_JAR}/META-INF/versions/11/module-info.class`);
  });

  it("navigates across line breaks in requires, exports ... to and provides ... with", async () => {
    view.destroy();
    const multiline = [
      "module com.acme.app {",
      "    requires",
      "        static java.base;",
      "    exports com.acme.api to",
      "        com.acme.client,",
      "        com.acme.tools;",
      "    provides com.acme.api.Service with",
      "        com.acme.impl.FirstImpl,",
      "        com.acme.alt.SecondImpl;",
      "}",
    ].join("\n");
    view = new EditorView({
      state: EditorState.create({
        doc: multiline,
        extensions: [
          lspDoc.of({ doc: 1, path: APP, language: "java", uiMode: "Java", readOnly: false }),
          navigationExtension(),
        ],
      }),
      parent: document.body,
    });
    const at = (segment: string) => multiline.indexOf(segment) + 1;

    mouse("mousemove", at("java.base"));
    await vi.waitFor(() => expect(underlined()).toBe("java.base"));
    mouse("mousedown", at("java.base"));
    await vi.waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith(`${JDK}/java.base/module-info.java`));
    open.mockClear();

    await gotoTargets(view, "definition", at("com.acme.client"));
    expect(open).toHaveBeenCalledExactlyOnceWith("/p/client/src/main/java/module-info.java");
    open.mockClear();

    await gotoTargets(view, "definition", at("impl"));
    expect(select).toHaveBeenCalledExactlyOnceWith("/p/app/src/main/java/com/acme/impl");
  });

  it("resolves the applicable descriptor per module's runtime JDK", async () => {
    api.setJavaRuntimeForPath((path) => (path.includes("/legacy/") ? 11 : 17));
    const doc = "module com.acme.app {\n    requires com.acme.dual;\n}";
    const offset = doc.indexOf("com.acme.dual") + 2;
    const openFor = (path: string) => {
      view.destroy();
      view = new EditorView({
        state: EditorState.create({
          doc,
          extensions: [
            lspDoc.of({ doc: 1, path, language: "java", uiMode: "Java", readOnly: false }),
            navigationExtension(),
          ],
        }),
        parent: document.body,
      });
    };

    openFor("/p/legacy/src/main/java/module-info.java");
    await gotoTargets(view, "definition", offset);
    expect(open).toHaveBeenCalledExactlyOnceWith(`${DUAL_JAR}/META-INF/versions/11/module-info.class`);
    open.mockClear();

    openFor("/p/modern/src/main/java/module-info.java");
    await gotoTargets(view, "definition", offset);
    expect(open).toHaveBeenCalledExactlyOnceWith(`${DUAL_JAR}/META-INF/versions/17/module-info.class`);
  });

  it("does not open a descriptor for an unknown module", async () => {
    await gotoTargets(view, "definition", offsetOf("    requires java.base;", "java.base"));
    expect(open).toHaveBeenCalledExactlyOnceWith(`${JDK}/java.base/module-info.java`);
    open.mockClear();
    fsProbe.mockResolvedValue({ status: "error", error: { kind: "notFound", message: "not found" } as never });
    invalidateJavaModuleNavigation();
    await gotoTargets(view, "definition", offsetOf("    requires java.base;", "java.base"));
    expect(open).not.toHaveBeenCalled();
  });

  it("keeps ⌘-hover off the JAR scan path until the index is warmed", async () => {
    expect(await javaModuleTargetCached("com.google.guava", APP)).toBeNull();
    expect(fsReadRange).not.toHaveBeenCalled();
    expect(findFilesNamed).not.toHaveBeenCalled();

    warmJavaModuleNavigation(APP);
    await vi.waitFor(async () => {
      expect(await javaModuleTargetCached("com.google.guava", APP)).toEqual({ path: `${NAMED_JAR}/module-info.class` });
    });
  });
});
