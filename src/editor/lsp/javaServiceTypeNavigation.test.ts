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

const lspWorkspaceSymbols = vi.hoisted(() => vi.fn<typeof commands.lspWorkspaceSymbols>());
const fsFindPackageDir = vi.hoisted(() => vi.fn<typeof commands.fsFindPackageDir>());
const fsReadText = vi.hoisted(() => vi.fn<typeof commands.fsReadText>());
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
      lspWorkspaceSymbols,
      fsFindPackageDir,
      fsReadText,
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

const { javaServiceTypeAt, javaServiceTypeProbe, javaServiceTypeTarget, splitServiceType } =
  await import("./javaServiceTypeNavigation");
const { javaPackageAt } = await import("./javaPackageNavigation");
const { gotoTargets, navigationExtension } = await import("./navigation");
const { invalidateConfigurationNavigation } = await import("./configurationNavigation");
const { lspDoc } = await import("./lsp");

const APP = "/p/app/src/main/java/module-info.java";
const SYSTEM = "/jdk/lib/src.zip!/java.base/java/lang/System.java";
const JAR = "/m2/acme/lib/1.0/lib-1.0.jar!";
const TEXT = [
  "module com.acme.app {",
  "    uses java.lang.System.LoggerFinder;",
  "    provides com.acme.api.Service with com.acme.impl.FirstImpl, com.acme.alt.SecondImpl;",
  "    requires java.base;",
  "}",
].join("\n");

describe("module-info service types", () => {
  const view = (text: string) =>
    new EditorView({
      state: EditorState.create({
        doc: text,
        extensions: [lspDoc.of({ doc: 1, path: APP, language: "java", uiMode: "Java", readOnly: false })],
      }),
      parent: document.body,
    });
  const typeAt = (text: string, segment: string) => {
    const ed = view(text);
    const found = javaServiceTypeAt(ed, text.indexOf(segment) + 1);
    ed.destroy();
    return found ? { name: found.name, text: text.slice(found.from, found.to) } : null;
  };

  afterEach(() => document.body.replaceChildren());

  it("names the full qualified type including nested types", () => {
    expect(typeAt(TEXT, "System.LoggerFinder")).toEqual({
      name: "java.lang.System.LoggerFinder",
      text: "java.lang.System.LoggerFinder",
    });
    expect(typeAt(TEXT, "LoggerFinder")).toEqual({
      name: "java.lang.System.LoggerFinder",
      text: "java.lang.System.LoggerFinder",
    });
    expect(typeAt(TEXT, "Service with")).toEqual({
      name: "com.acme.api.Service",
      text: "com.acme.api.Service",
    });
    expect(typeAt(TEXT, "FirstImpl")).toEqual({
      name: "com.acme.impl.FirstImpl",
      text: "com.acme.impl.FirstImpl",
    });
    expect(typeAt(TEXT, "SecondImpl")).toEqual({
      name: "com.acme.alt.SecondImpl",
      text: "com.acme.alt.SecondImpl",
    });
  });

  it("lets package navigation take package segments first and ignores other directives", () => {
    const ed = view(TEXT);
    expect(javaPackageAt(ed, TEXT.indexOf("lang.System") + 1)?.name).toBe("java.lang");
    expect(javaPackageAt(ed, TEXT.indexOf("impl.FirstImpl") + 1)?.name).toBe("com.acme.impl");
    ed.destroy();
    expect(typeAt(TEXT, "java.base;")).toBeNull();
    expect(typeAt("exports com.acme.api;", "com.acme.api")).toBeNull();
  });

  it("splits package, top-level type and nested types", () => {
    expect(splitServiceType("java.lang.System.LoggerFinder")).toEqual({
      pkg: "java.lang",
      top: "System",
      nested: ["LoggerFinder"],
    });
    expect(splitServiceType("com.acme.api.Service")).toEqual({
      pkg: "com.acme.api",
      top: "Service",
      nested: [],
    });
    expect(splitServiceType("Service")).toEqual({ pkg: "", top: "Service", nested: [] });
  });
});

describe("Go to Declaration on a module-info service type", () => {
  let view: EditorView;
  let disposers: (() => void)[];
  let open: ReturnType<typeof vi.spyOn>;

  const offsetOf = (segment: string) => TEXT.indexOf(segment) + 2;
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
    api.setJavaRuntimeMajor(11);
    vi.clearAllMocks();
    lspGoto.mockResolvedValue({ status: "ok", data: [] });
    indexDefinitions.mockResolvedValue([]);
    lspWorkspaceSymbols.mockImplementation(async (_request, query) => ({
      status: "ok",
      data:
        query === "LoggerFinder"
          ? [
              {
                name: "LoggerFinder",
                kind: "interface",
                container: "java.lang.System",
                location: {
                  path: SYSTEM,
                  range: { start: { line: 123, col: 18 }, end: { line: 123, col: 30 } },
                },
              },
            ]
          : [],
    }));
    fsFindPackageDir.mockResolvedValue({ status: "ok", data: "/jdk/lib/src.zip!/java.base/java/lang" });
    fsReadText.mockResolvedValue({
      status: "ok",
      data: "public class System {\n    public interface LoggerFinder {}\n}",
    });
    fsProbe.mockImplementation(async (path) =>
      path === `${JAR}/com/acme/api/Service.class` || path === `${JAR}/java/lang/System$LoggerFinder.class`
        ? { status: "ok", data: { size: 100, binary: true, tooLarge: false } as never }
        : { status: "error", error: { kind: "notFound", message: "not found" } as never },
    );
    useProject.setState({ project: { root: "/p", name: "p" } as ProjectInfo });
    useProjectRoots.setState({
      root: "/p",
      detected: [{ path: "app/src/main/java", kind: "source", detectedFrom: "app/pom.xml" }],
    });
    open = vi.spyOn(api, "openCodeLocation").mockResolvedValue();
    disposers = [
      api.setLibraryRoots("test", [JAR]),
      registerAction({
        id: "navigate.selectInProjectView",
        title: "Select in Project View",
        run: () => {},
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
    api.setJavaRuntimeMajor(null);
    vi.restoreAllMocks();
  });

  it("underlines and opens java.lang.System.LoggerFinder by ⌘-click and by keyboard", async () => {
    const offset = offsetOf("LoggerFinder");
    mouse("mousemove", offset);
    await vi.waitFor(() => expect(underlined()).toBe("java.lang.System.LoggerFinder"));
    mouse("mousedown", offset);
    await vi.waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith(SYSTEM, { line: 123, col: 18 }));

    open.mockClear();
    view.dispatch({ selection: { anchor: offset } });
    await gotoTargets(view, "definition");
    expect(open).toHaveBeenCalledExactlyOnceWith(SYSTEM, { line: 123, col: 18 });
  });

  it.each(["Outer.Inner", "Outer$Inner"])("distinguishes the service in %s from namesakes", async (owner) => {
    const name = "com.acme.api.Outer.Inner.Service";
    const path = "/p/com/acme/api/Outer.java";
    const symbol = (container: string, line: number) => ({
      name: "Service",
      kind: "interface" as const,
      container,
      location: { path, range: { start: { line, col: 12 }, end: { line, col: 19 } } },
    });
    lspWorkspaceSymbols.mockResolvedValue({
      status: "ok",
      data: [symbol("com.acme.api", 1), symbol("com.acme.api.Outer", 3), symbol(`com.acme.api.${owner}`, 5)],
    });
    const target = await javaServiceTypeTarget(view, APP, { name, from: 0, to: name.length });
    expect(target).toEqual({ path, line: 5, col: 12 });
  });

  it("falls back to the package's source file when workspace symbols have no answer", async () => {
    lspWorkspaceSymbols.mockResolvedValue({ status: "ok", data: [] });
    await gotoTargets(view, "definition", offsetOf("System.LoggerFinder"));
    expect(open).toHaveBeenCalledExactlyOnceWith(SYSTEM, { line: 1, col: 0 });
  });

  it("opens a top-level service class from a dependency jar when no source is available", async () => {
    lspWorkspaceSymbols.mockResolvedValue({ status: "ok", data: [] });
    fsFindPackageDir.mockResolvedValue({ status: "ok", data: null });
    const doc = "module com.acme.app {\n    uses com.acme.api.Service;\n}";
    view.destroy();
    view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [
          lspDoc.of({ doc: 1, path: APP, language: "java", uiMode: "Java", readOnly: false }),
          navigationExtension(),
        ],
      }),
      parent: document.body,
    });
    await gotoTargets(view, "definition", doc.indexOf("Service") + 2);
    expect(open).toHaveBeenCalledExactlyOnceWith(`${JAR}/com/acme/api/Service.class`);
  });

  it("opens a nested service class by its $ binary name from a dependency jar", async () => {
    lspWorkspaceSymbols.mockResolvedValue({ status: "ok", data: [] });
    fsFindPackageDir.mockResolvedValue({ status: "ok", data: null });
    fsReadText.mockResolvedValue({ status: "error", error: { kind: "notFound", message: "not found" } as never });
    await gotoTargets(view, "definition", offsetOf("LoggerFinder"));
    expect(open).toHaveBeenCalledExactlyOnceWith(`${JAR}/java/lang/System$LoggerFinder.class`);
  });

  it("probes ⌘-hover with a package lookup only, without LSP symbols or JAR scans", async () => {
    const ref = javaServiceTypeAt(view, offsetOf("LoggerFinder"))!;
    expect(await javaServiceTypeProbe(view, APP, ref)).toBe(true);
    expect(lspWorkspaceSymbols).not.toHaveBeenCalled();
    expect(fsProbe).not.toHaveBeenCalled();
  });
});
