import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { commands, ProjectInfo, WorkspaceSymbol } from "@/platform/ipc";
import { registerAction } from "@/platform/actions";
import { resetNavigationModifier } from "@/platform/navigationModifier";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import { validateProjectStructure } from "@/platform/languageSettings";
import type { ContributedDefinition } from "@/editor/api";
import { registerNavigationProvider } from "@/editor/navigationProviders";

const fsFindPackageDir = vi.hoisted(() => vi.fn<typeof commands.fsFindPackageDir>());
const lspGoto = vi.hoisted(() => vi.fn<typeof commands.lspGoto>());
const lspWorkspaceSymbols = vi.hoisted(() => vi.fn<typeof commands.lspWorkspaceSymbols>());
const openFile = vi.hoisted(() => vi.fn(async (_path: string, _selection: unknown) => {}));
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
      lspWorkspaceSymbols,
    },
  };
});
vi.mock("@/editor/lsp/syntaxFallback", async (orig) => ({
  ...(await orig<object>()),
  indexDefinitions: async () => [],
}));
vi.mock("@/editor/api", async (orig) => ({
  ...(await orig<typeof import("@/editor/api")>()),
  openCodeLocation: (path: string, selection: unknown) => openFile(path, selection),
}));

const { gotoTargets, navigationExtension } = await import("@/editor/lsp/navigation");
const { invalidateConfigurationNavigation } = await import("@/editor/lsp/configurationNavigation");
const { lspDoc } = await import("@/editor/lsp/lsp");
const { useLspPopup } = await import("@/editor/lsp/popupStore");
const { CONTRIBUTED_DEFINITION, editorContributions, registerEditorContribution, setLibraryRoots } =
  await import("@/editor/api");
const { activate } = await import(".");
const { languages } = await import("@codemirror/language-data");
const xml = await languages.find((l) => l.name === "XML")!.load();

/** Each package folder of the fake file system, under the root that has it. */
const PACKAGES: Record<string, string[]> = {
  "/p/app/src/main/java": ["com/acme/web", "com/acme/svc"],
  "/p/core/src/main/java": ["com/acme/svc"],
  "/p/app/src/test/java": ["com/acme/web", "com/acme/testsupport"],
  "/p/app/src/main/resources": ["com/acme/mapper"],
};
const SPRING = "/m2/spring-jdbc.jar!";
const CLASSES: WorkspaceSymbol[] = [
  sym("HomeServlet", "com.acme.web", "/p/app/src/main/java/com/acme/web/HomeServlet.java"),
  sym("Outer", "com.acme.web", "/p/app/src/main/java/com/acme/web/Outer.java"),
  sym("Inner", "com.acme.web.Outer", "/p/app/src/main/java/com/acme/web/Outer.java", 4),
  sym("HomeServlet", "com.other", "/p/app/src/main/java/com/other/HomeServlet.java"),
  sym("Main", "com.acme.web", "/p/app/src/main/java/com/acme/web/Main.java"),
  sym("DriverManagerDataSource", "org.springframework.jdbc.datasource", `${SPRING}/DriverManagerDataSource.class`),
];
function sym(name: string, container: string, path: string, line = 2): WorkspaceSymbol {
  const start = { line, col: 13 };
  return { name, kind: "class", container, location: { path, range: { start, end: start } } } as WorkspaceSymbol;
}

const BEANS = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  "<!-- Spring -->",
  '<beans xmlns="http://www.springframework.org/schema/beans">',
  '  <bean id="home" class="com.acme.web.HomeServlet"/>',
  '  <bean id="inner" class="com.acme.web.Outer$Inner"/>',
  '  <bean id="ds" class="org.springframework.jdbc.datasource.DriverManagerDataSource"/>',
  '  <context:component-scan base-package="com.acme.svc, com.acme.web"/>',
  '  <bean id="missing" class="com.acme.web.Missing"/>',
  '  <bean id="main" class="com.acme.web.Main"/>',
  '  <property name="location" value="db.properties"/>',
  "  <!-- com.acme.web.HomeServlet -->",
  "</beans>",
].join("\n");
const WEB = [
  '<web-app xmlns="https://jakarta.ee/xml/ns/jakartaee">',
  "  <servlet>",
  "    <servlet-class>",
  "      com.acme.web.HomeServlet",
  "    </servlet-class>",
  "  </servlet>",
  "</web-app>",
].join("\n");

describe("Java names in Spring and web.xml files", () => {
  const select = vi.fn();
  let view: EditorView;
  let disposers: (() => void)[];

  const open = (doc: string, path = "/p/app/src/main/resources/beans.xml") => {
    const ctx = { doc: 1, path, language: "xml", uiMode: "XML", readOnly: false };
    return new EditorView({
      state: EditorState.create({
        doc,
        extensions: [
          xml,
          lspDoc.of(ctx),
          navigationExtension(),
          ...editorContributions().map((c) => c.extensions(ctx as never)),
        ],
      }),
      parent: document.body,
    });
  };
  /** An offset inside `segment`, on the line containing `line`. */
  const at = (line: string, segment: string) => {
    const text = view.state.doc.toString();
    const start = text.indexOf(line);
    return text.indexOf(segment, start) + 1;
  };
  const mouse = (type: string, offset: number) => {
    vi.spyOn(view, "posAtCoords").mockReturnValue(offset);
    view.contentDOM.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: offset }),
    );
  };
  const underlined = () => view.dom.querySelector(".cm-lsp-link")?.textContent ?? null;
  const rows = () => {
    const popup = useLspPopup.getState().popup;
    return popup?.kind === "list" ? popup.items.map((item) => item.label) : [];
  };

  beforeEach(() => {
    usePlatform.setState({ os: "windows" });
    resetNavigationModifier();
    invalidateConfigurationNavigation();
    vi.clearAllMocks();
    useLspPopup.setState({ popup: null });
    lspGoto.mockResolvedValue({ status: "ok", data: [] });
    lspWorkspaceSymbols.mockImplementation(async (_, query) => ({
      status: "ok",
      data: CLASSES.filter((s) => s.name.toLowerCase().includes(query.toLowerCase())),
    }));
    fsFindPackageDir.mockImplementation(async (roots, name) => {
      const dir = name.replaceAll(".", "/");
      const root = roots.find((r) =>
        r === SPRING
          ? "org/springframework/jdbc/datasource/".startsWith(`${dir}/`)
          : PACKAGES[r]?.some((p) => `${p}/`.startsWith(`${dir}/`)),
      );
      return { status: "ok", data: root ? `${root}/${dir}` : null };
    });
    useProject.setState({ project: { root: "/p", name: "p" } as ProjectInfo });
    useProjectRoots.setState({
      root: "/p",
      detected: [
        { path: "app/src/main/java", kind: "source", detectedFrom: "app/pom.xml" },
        { path: "app/src/main/resources", kind: "resources", detectedFrom: "app/pom.xml" },
        { path: "app/src/test/java", kind: "test", detectedFrom: "app/pom.xml" },
        { path: "app/src/test/resources", kind: "testResources", detectedFrom: "app/pom.xml" },
        { path: "core/src/main/java", kind: "source", detectedFrom: "core/pom.xml" },
      ],
    });
    disposers = [
      activate(),
      setLibraryRoots("test", [SPRING], [SPRING]),
      registerAction({
        id: "navigate.selectInProjectView",
        title: "Select in Project View",
        run: ({ arg }) => select(arg),
      }),
    ];
    view = open(BEANS);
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
    ["the class", 'id="home"', "HomeServlet", "/p/app/src/main/java/com/acme/web/HomeServlet.java", 2],
    ["a nested class", 'id="inner"', "Inner", "/p/app/src/main/java/com/acme/web/Outer.java", 4],
    ["the outer class of a nested one", 'id="inner"', "Outer", "/p/app/src/main/java/com/acme/web/Outer.java", 2],
    ["a library class", 'id="ds"', "DriverManagerDataSource", `${SPRING}/DriverManagerDataSource.class`, 2],
  ])("underlines and opens %s", async (_, line, segment, path, row) => {
    const offset = at(line, segment);
    mouse("mousemove", offset);
    await vi.waitFor(() => expect(underlined()).toBe(segment));
    mouse("mousedown", offset);
    await vi.waitFor(() => expect(openFile).toHaveBeenCalledWith(path, expect.objectContaining({ line: row })));
    expect(select).not.toHaveBeenCalled();
  });

  it.each([
    ["a class's package", 'id="home"', "web", "/p/app/src/main/java/com/acme/web"],
    ["a library class's package", 'id="ds"', "jdbc", `${SPRING}/org/springframework/jdbc`],
    ["a base-package entry", "base-package", "web", "/p/app/src/main/java/com/acme/web"],
    ["the package of a class that is missing", 'id="missing"', "web", "/p/app/src/main/java/com/acme/web"],
  ])("underlines and selects %s", async (_, line, segment, dir) => {
    const offset = at(line, segment);
    mouse("mousemove", offset);
    await vi.waitFor(() => expect(underlined()).toBe(segment));
    mouse("mousedown", offset);
    await vi.waitFor(() => expect(select).toHaveBeenCalledExactlyOnceWith(dir));
    expect(openFile).not.toHaveBeenCalled();
  });

  it("offers each source root of a package several modules have", async () => {
    await gotoTargets(view, "definition", at("base-package", "svc"));
    expect(select).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(rows()).toEqual(["app/src/main/java/com/acme/svc", "core/src/main/java/com/acme/svc"]),
    );
  });

  it("leaves test sources out of a main file, and keeps them for a test file", async () => {
    await gotoTargets(view, "definition", at("base-package", "web"));
    expect(select).toHaveBeenCalledExactlyOnceWith("/p/app/src/main/java/com/acme/web");
    view.destroy();
    select.mockClear();
    view = open(BEANS, "/p/app/src/test/resources/beans.xml");
    await gotoTargets(view, "definition", at("base-package", "web"));
    expect(select).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
  });

  it.each([
    [
      "a package only the tests have, from a main file",
      "com.acme.testsupport",
      "testsupport",
      "/p/app/src/test/java/com/acme/testsupport",
    ],
    [
      "the resources' package when no source root has it",
      "com.acme.mapper",
      "mapper",
      "/p/app/src/main/resources/com/acme/mapper",
    ],
  ])("selects %s", async (_, pkg, segment, dir) => {
    view.destroy();
    view = open(BEANS.replace("com.acme.svc, com.acme.web", pkg));
    await gotoTargets(view, "definition", at("base-package", segment));
    expect(select).toHaveBeenCalledExactlyOnceWith(dir);
  });

  it("prefers the source root over the resources holding the same package", async () => {
    PACKAGES["/p/app/src/main/resources"]!.push("com/acme/web");
    try {
      await gotoTargets(view, "definition", at("base-package", "web"));
      expect(select).toHaveBeenCalledExactlyOnceWith("/p/app/src/main/java/com/acme/web");
    } finally {
      PACKAGES["/p/app/src/main/resources"]!.pop();
    }
  });

  it("opens an annotation type, which JDT LS reports as a property", async () => {
    lspWorkspaceSymbols.mockResolvedValue({
      status: "ok",
      data: [{ ...sym("Main", "com.acme.web", "/p/app/src/main/java/com/acme/web/Main.java"), kind: "property" }],
    });
    await gotoTargets(view, "definition", at('id="main"', "Main"));
    expect(openFile).toHaveBeenCalledWith("/p/app/src/main/java/com/acme/web/Main.java", expect.anything());
  });

  it("reads a container with the archive first, and opens a declaration two servers report once", async () => {
    const outer = CLASSES.find((s) => s.name === "Outer")!;
    const elsewhere = (path: string) => ({ ...outer.location, path });
    lspWorkspaceSymbols.mockResolvedValue({
      status: "ok",
      data: [
        { ...outer, container: "app.jar com.acme.web" },
        outer,
        { ...outer, container: "app.jar com.acme.webx", location: elsewhere("/p/x/Outer.java") },
        { ...outer, container: "com.acme", location: elsewhere("/p/y/Outer.java") },
      ],
    });
    await gotoTargets(view, "definition", at('id="inner"', "Outer"));
    expect(openFile).toHaveBeenCalledExactlyOnceWith(outer.location.path, expect.anything());
    expect(rows()).toEqual([]);
  });

  it("asks the servers again on the next click, once they have imported the project", async () => {
    const found = lspWorkspaceSymbols.getMockImplementation()!;
    lspWorkspaceSymbols.mockResolvedValue({ status: "ok", data: [] });
    await gotoTargets(view, "definition", at('id="main"', "Main"));
    expect(openFile).not.toHaveBeenCalled();
    lspWorkspaceSymbols.mockImplementation(found);
    await gotoTargets(view, "definition", at('id="main"', "Main"));
    expect(openFile).toHaveBeenCalledWith("/p/app/src/main/java/com/acme/web/Main.java", expect.anything());
  });

  it("selects a package the rest of the name does not reach", async () => {
    view.destroy();
    view = open(BEANS.replace("com.acme.web.Missing", "com.acme.missing.Main"));
    await gotoTargets(view, "definition", at('id="missing"', "acme"));
    await vi.waitFor(() => expect(rows()).toEqual(["app/src/main/java/com/acme", "core/src/main/java/com/acme"]));
  });

  it("says so when the class is nowhere, without guessing a file", async () => {
    await gotoTargets(view, "definition", at('id="missing"', "Missing"));
    expect(openFile).not.toHaveBeenCalled();
    expect(lspGoto).toHaveBeenCalledOnce();
    expect(document.querySelector(".cm-lsp-hint")?.textContent).toBe("Cannot find declaration to go to");
  });

  it("lets a plugin navigation provider answer a class it cannot resolve", async () => {
    const offset = at('id="missing"', "Missing");
    const provide = vi.fn(async () => ({
      from: offset,
      to: offset + "Missing".length,
      targets: [
        {
          path: "/p/plugin/Missing.java",
          uri: null,
          range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
        },
      ],
    }));
    disposers.push(registerNavigationProvider(provide));
    await gotoTargets(view, "definition", offset);
    expect(provide).toHaveBeenCalledOnce();
    expect(openFile).toHaveBeenCalledWith("/p/plugin/Missing.java", expect.anything());
    expect(lspGoto).not.toHaveBeenCalled();
    expect(document.querySelector(".cm-lsp-hint")).toBeNull();
  });

  it("lets a later definition provider answer a package it cannot find", async () => {
    const handled = vi.fn<ContributedDefinition>(() => {
      openFile("/p/later.java", {});
      return true;
    });
    disposers.push(
      registerEditorContribution({
        id: "test.later",
        extensions: () => EditorState.languageData.of(() => [{ [CONTRIBUTED_DEFINITION]: handled }]),
      }),
    );
    view.destroy();
    view = open(BEANS.replace("com.acme.svc, com.acme.web", "com.nope.missingpkg"));
    await gotoTargets(view, "definition", at("base-package", "missingpkg"));
    expect(handled).toHaveBeenCalledOnce();
    expect(openFile).toHaveBeenCalledWith("/p/later.java", {});
  });

  it("keeps a later gesture's chooser over a slower one", async () => {
    lspWorkspaceSymbols.mockResolvedValue({
      status: "ok",
      data: [
        sym("Main", "com.acme.web", "/p/app/src/main/java/com/acme/web/Main.java"),
        sym("Main", "com.acme.web", "/p/core/src/main/java/com/acme/web/Main.java"),
      ],
    });
    let release = () => {};
    const read = vi.spyOn(await import("@/editor/lsp/navigation"), "locationItems");
    read.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return [{ id: "stale", label: "stale" }] as never;
    });
    const first = gotoTargets(view, "definition", at('id="main"', "Main"));
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    await gotoTargets(view, "definition", at("base-package", "svc"));
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    release();
    await first;
    expect(rows()).toEqual(["app/src/main/java/com/acme/svc", "core/src/main/java/com/acme/svc"]);
  });

  it("tells a class from another one with the same name", async () => {
    await gotoTargets(view, "definition", at('id="home"', "HomeServlet"));
    expect(openFile).toHaveBeenCalledExactlyOnceWith(
      "/p/app/src/main/java/com/acme/web/HomeServlet.java",
      expect.anything(),
    );
  });

  it("reads a name in the text of a web.xml element", async () => {
    view.destroy();
    view = open(WEB, "/p/app/src/main/webapp/WEB-INF/web.xml");
    await gotoTargets(view, "definition", at("com.acme", "web"));
    expect(select).toHaveBeenCalledExactlyOnceWith("/p/app/src/main/java/com/acme/web");
    await gotoTargets(view, "definition", at("com.acme", "HomeServlet"));
    expect(openFile).toHaveBeenCalledWith("/p/app/src/main/java/com/acme/web/HomeServlet.java", expect.anything());
  });

  it("opens the class or selects the package a logger is named after", async () => {
    const LOGBACK = [
      "<configuration>",
      '  <logger name="com.acme.web" level="DEBUG"/>',
      '  <logger name="com.acme.web.HomeServlet" level="DEBUG"/>',
      "</configuration>",
    ].join("\n");
    view.destroy();
    view = open(LOGBACK, "/p/app/src/main/resources/logback.xml");
    await gotoTargets(view, "definition", at("com.acme.web", "HomeServlet"));
    expect(openFile).toHaveBeenCalledExactlyOnceWith(
      "/p/app/src/main/java/com/acme/web/HomeServlet.java",
      expect.anything(),
    );
    await gotoTargets(view, "definition", at("com.acme.web", "web"));
    expect(select).toHaveBeenCalledExactlyOnceWith("/p/app/src/main/java/com/acme/web");
  });

  it("reads a logger's name the other way when its capitals mislead", async () => {
    PACKAGES["/p/app/src/main/java"]!.push("com/ACME/web");
    CLASSES.push(sym("iPhone", "com.acme.web", "/p/app/src/main/java/com/acme/web/iPhone.java"));
    try {
      view.destroy();
      view = open(
        '<configuration>\n<logger name="com.acme.web.iPhone"/>\n<logger name="com.ACME.web"/>\n</configuration>',
        "/p/app/src/main/resources/logback.xml",
      );
      await gotoTargets(view, "definition", at("com.acme", "iPhone"));
      expect(openFile).toHaveBeenCalledExactlyOnceWith(
        "/p/app/src/main/java/com/acme/web/iPhone.java",
        expect.anything(),
      );
      expect(select).not.toHaveBeenCalled();
      await gotoTargets(view, "definition", at("com.ACME", "web"));
      expect(select).toHaveBeenCalledExactlyOnceWith("/p/app/src/main/java/com/ACME/web");
    } finally {
      PACKAGES["/p/app/src/main/java"]!.pop();
      CLASSES.pop();
    }
  });

  it.each([
    ["a value that names no package", "db.properties", "db"],
    ["a comment", "<!-- com", "acme"],
    ["an attribute name", 'id="home"', "class"],
  ])("does nothing on %s", async (_, line, segment) => {
    await gotoTargets(view, "definition", at(line, segment));
    expect(select).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });

  it("does nothing on a commented-out bean", async () => {
    view.destroy();
    view = open(
      BEANS.replace(
        '<bean id="home" class="com.acme.web.HomeServlet"/>',
        '<!-- <bean id="home" class="com.acme.web.HomeServlet"/> -->',
      ),
    );
    await gotoTargets(view, "definition", at('id="home"', "web"));
    await gotoTargets(view, "definition", at('id="home"', "HomeServlet"));
    expect(select).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });

  it("looks in the source roots of the attached project holding the file", async () => {
    PACKAGES["/w/core/src/main/java"] = ["com/acme/web"];
    useProjectRoots.setState({
      attached: [
        {
          root: "/w/core",
          name: "core",
          detected: [{ path: "src/main/java", kind: "source", detectedFrom: "pom.xml" }],
          structure: validateProjectStructure(undefined),
        } as never,
      ],
    });
    try {
      view.destroy();
      view = open(BEANS, "/w/core/src/main/resources/beans.xml");
      await gotoTargets(view, "definition", at("base-package", "web"));
      expect(select).toHaveBeenCalledExactlyOnceWith("/w/core/src/main/java/com/acme/web");
    } finally {
      delete PACKAGES["/w/core/src/main/java"];
    }
  });

  it("does not select a package once the user has moved on", async () => {
    const answers: (() => void)[] = [];
    const answer = () => answers.forEach((a) => a());
    const found = fsFindPackageDir.getMockImplementation()!;
    fsFindPackageDir.mockImplementation(
      (...args) => new Promise((resolve) => answers.push(() => resolve(found(...args)))),
    );
    const going = gotoTargets(view, "definition", at("base-package", "web"));
    await vi.waitFor(() => expect(fsFindPackageDir).toHaveBeenCalled());
    view.dispatch({ changes: { from: 0, insert: " " } });
    fsFindPackageDir.mockImplementation(found);
    answer();
    await going;
    expect(select).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
  });

  it("still underlines a URL in a value another definition handles", async () => {
    const other = Object.assign(async () => false, { canHandle: () => true });
    disposers.push(
      registerEditorContribution({
        id: "test.other",
        extensions: () => EditorState.languageData.of(() => [{ [CONTRIBUTED_DEFINITION]: other }]),
      }),
    );
    view.destroy();
    view = open(BEANS.replace("db.properties", "https://example.org/help"));
    mouse("mousemove", at("https://", "example"));
    await vi.waitFor(() => expect(underlined()).toBe("https://example.org/help"));
  });

  it("leaves other XML files alone", async () => {
    view.destroy();
    view = open(BEANS.replaceAll("beans", "project"), "/p/app/pom.xml");
    await gotoTargets(view, "definition", at('id="home"', "acme"));
    await gotoTargets(view, "definition", at('id="home"', "HomeServlet"));
    expect(select).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
    expect(lspWorkspaceSymbols).not.toHaveBeenCalled();
  });
});
