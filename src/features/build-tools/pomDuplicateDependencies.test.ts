import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

const ipc = vi.hoisted(() => ({
  tauri: true,
  mavenDuplicateDependencies: vi.fn(),
  cancelRequest: vi.fn(),
  ideListeners: new Map<string, Set<(event: unknown) => void>>(),
  editorListeners: new Set<(event: unknown) => void>(),
  nextId: 100,
}));

vi.mock("@/platform/ipc", () => ({
  isTauri: () => ipc.tauri,
  isCancelled: (e: unknown) => typeof e === "object" && e !== null && (e as { kind?: string }).kind === "cancelled",
  nextRequestId: () => ipc.nextId++,
  onIdeEvent: (type: string, fn: (event: unknown) => void) => {
    let set = ipc.ideListeners.get(type);
    if (!set) {
      set = new Set();
      ipc.ideListeners.set(type, set);
    }
    set.add(fn);
    return () => set!.delete(fn);
  },
  call: async (p: Promise<{ status: string; data?: unknown; error?: unknown }>) => {
    const r = await p;
    if (r.status !== "ok") throw r.error;
    return r.data;
  },
  commands: {
    mavenDuplicateDependencies: ipc.mavenDuplicateDependencies,
    cancelRequest: ipc.cancelRequest,
  },
}));

vi.mock("@/editor/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/api")>()),
  whenSynced: () => Promise.resolve(),
  onEditorEvent: (fn: (event: unknown) => void) => {
    ipc.editorListeners.add(fn);
    return () => ipc.editorListeners.delete(fn);
  },
}));

import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import {
  applyProfile,
  BUILTIN_INSPECTIONS,
  diagnosticInspection,
  MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION,
  MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER,
} from "@/platform/inspections";
import type { PomDuplicateDependency } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  dependencyRemovalRange,
  isPomTarget,
  pomDuplicateDependenciesExtension,
  pomDuplicateDiagnostics,
} from "./pomDuplicateDependencies";
import { useBuild } from "./store";

const views: EditorView[] = [];

const duplicatePom = `<project>
  <dependencies>
    <dependency>
      <groupId>org.projectlombok</groupId>
      <artifactId>lombok</artifactId>
      <version>1.18.30</version>
    </dependency>
    <dependency>
      <groupId>org.projectlombok</groupId>
      <artifactId>lombok</artifactId>
      <version>1.18.34</version>
    </dependency>
  </dependencies>
</project>`;

const duplicateFindings: PomDuplicateDependency[] = [
  {
    openTag: { start: { line: 2, col: 4 }, end: { line: 2, col: 16 } },
    element: { start: { line: 2, col: 4 }, end: { line: 6, col: 17 } },
    coordinate: "org.projectlombok:lombok",
    otherLines: [8],
    extraOtherLines: 0,
  },
  {
    openTag: { start: { line: 7, col: 4 }, end: { line: 7, col: 16 } },
    element: { start: { line: 7, col: 4 }, end: { line: 11, col: 17 } },
    coordinate: "org.projectlombok:lombok",
    otherLines: [3],
    extraOtherLines: 0,
  },
];

function flushMicrotasks(turns = 6): Promise<void> {
  return turns <= 0 ? Promise.resolve() : Promise.resolve().then(() => flushMicrotasks(turns - 1));
}

function mountPom(source: string, path = "/p/app/pom.xml", extra: Partial<EditorDocContext> = {}): EditorView {
  const ctx: EditorDocContext = {
    doc: 1,
    path,
    language: "xml",
    uiMode: "XML",
    readOnly: false,
    ...extra,
  };
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: source,
      extensions: [pomDuplicateDependenciesExtension(ctx)],
    }),
  });
  views.push(view);
  return view;
}

beforeEach(() => {
  vi.useFakeTimers();
  ipc.tauri = true;
  ipc.nextId = 100;
  ipc.ideListeners.clear();
  ipc.editorListeners.clear();
  ipc.mavenDuplicateDependencies.mockReset();
  ipc.cancelRequest.mockReset();
  ipc.mavenDuplicateDependencies.mockResolvedValue({ status: "ok", data: duplicateFindings });
  useProject.setState({
    project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never,
    settings: {} as never,
  });
  useBuild.setState({ model: null, root: "/p" } as never);
});

afterEach(() => {
  while (views.length) views.pop()!.destroy();
  setFileDiagnostics("/p/app/pom.xml", MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER, []);
  setFileDiagnostics("/p/app/pom-xc.xml", MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER, []);
  setFileDiagnostics("/p/app/custom-build.xml", MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER, []);
  vi.useRealTimers();
});

describe("pomDuplicateDiagnostics & dependencyRemovalRange", () => {
  it("formats singular, plural, and capped duplicate messages cleanly", () => {
    const diags = pomDuplicateDiagnostics([
      duplicateFindings[0]!,
      {
        openTag: { start: { line: 2, col: 4 }, end: { line: 2, col: 16 } },
        element: { start: { line: 2, col: 4 }, end: { line: 2, col: 60 } },
        coordinate: "g:a",
        otherLines: [4, 5],
        extraOtherLines: 0,
      },
      {
        openTag: { start: { line: 2, col: 4 }, end: { line: 2, col: 16 } },
        element: { start: { line: 2, col: 4 }, end: { line: 2, col: 60 } },
        coordinate: "g:a",
        otherLines: [4, 5, 6, 7, 8],
        extraOtherLines: 2994,
      },
    ]);
    expect(diags.map((d) => d.message)).toEqual([
      "Duplicate dependency 'org.projectlombok:lombok' (also declared on line 8)",
      "Duplicate dependency 'g:a' (also declared on lines 4, 5)",
      "Duplicate dependency 'g:a' (also declared on lines 4, 5, 6, 7, 8, and 2994 more)",
    ]);
    expect(diags[0]!.range).toEqual(duplicateFindings[0]!.openTag);
    expect(diags[0]!.source).toBe("Maven");
  });

  it("computes clean line-aligned, EOF, and inline removal ranges", () => {
    const multi = `<project>\n  <dependencies>\n    <dependency>\n      <groupId>g</groupId>\n    </dependency>\n  </dependencies>\n</project>`;
    const doc = Text.of(multi.split("\n"));
    const from = multi.indexOf("<dependency>");
    const to = multi.indexOf("</dependency>") + "</dependency>".length;
    const range = dependencyRemovalRange(doc, from, to);
    expect(multi.slice(0, range.from) + multi.slice(range.to)).toBe(
      `<project>\n  <dependencies>\n  </dependencies>\n</project>`,
    );

    const eof = `<project>\n  <dependency>x</dependency>`;
    const eofDoc = Text.of(eof.split("\n"));
    const eofRange = dependencyRemovalRange(eofDoc, eof.indexOf("<dependency>"), eof.length);
    expect(eof.slice(0, eofRange.from) + eof.slice(eofRange.to)).toBe(`<project>`);

    const inline = `<dependencies><dependency>a</dependency><dependency>b</dependency></dependencies>`;
    const inlineDoc = Text.of([inline]);
    const r2 = dependencyRemovalRange(
      inlineDoc,
      inline.indexOf("<dependency>b"),
      inline.indexOf("b</dependency>") + "b</dependency>".length,
    );
    expect(inline.slice(0, r2.from) + inline.slice(r2.to)).toBe(
      `<dependencies><dependency>a</dependency></dependencies>`,
    );
  });
});

describe("pomDuplicateDependenciesExtension", () => {
  it("registers in BUILTIN_INSPECTIONS under Maven and reports diagnostics with Remove duplicate dependency quick fix", async () => {
    expect(BUILTIN_INSPECTIONS.find((b) => b.id === MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION)).toMatchObject({
      producer: MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER,
      name: "Duplicate dependencies",
      group: "Maven",
      defaultLevel: "warning",
    });

    const view = mountPom(duplicatePom);
    await flushMicrotasks();

    expect(ipc.mavenDuplicateDependencies).toHaveBeenCalledWith("/p/app/pom.xml", 100);
    const diags = diagnosticsFor("/p/app/pom.xml");
    expect(diags).toHaveLength(2);
    expect(diags[0]!.severity).toBe("warning");
    expect(diagnosticInspection(MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER, diags[0]!)).toEqual({
      id: MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION,
      name: "Duplicate dependencies",
    });

    // Quick fix matches the diagnostic range on the second <dependency> tag.
    const secondStart = duplicatePom.lastIndexOf("<dependency>");
    const fixes = contributedQuickFixes(view, secondStart, secondStart + "<dependency>".length);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]!.label).toBe("Remove duplicate dependency");

    // Caret anywhere inside the duplicate <dependency> block also offers the intention.
    const insideSecond = duplicatePom.indexOf("1.18.34");
    view.dispatch({ selection: { anchor: insideSecond } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Remove duplicate dependency"]);

    // Running the quick fix deletes the duplicate block cleanly and re-queries the backend to clear diagnostics.
    ipc.mavenDuplicateDependencies.mockResolvedValue({ status: "ok", data: [] });
    fixes[0]!.run();
    expect(view.state.doc.toString()).toBe(`<project>
  <dependencies>
    <dependency>
      <groupId>org.projectlombok</groupId>
      <artifactId>lombok</artifactId>
      <version>1.18.30</version>
    </dependency>
  </dependencies>
</project>`);
    vi.advanceTimersByTime(250);
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);
  });

  it("cancels in-flight requests on document edits and drops stale responses", async () => {
    let resolveFirst!: (value: unknown) => void;
    ipc.mavenDuplicateDependencies.mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)));
    const view = mountPom(duplicatePom);
    await flushMicrotasks();
    expect(ipc.mavenDuplicateDependencies).toHaveBeenCalledWith("/p/app/pom.xml", 100);

    // Edit while request 100 is still in flight -> cancels 100 and ignores its late response.
    ipc.mavenDuplicateDependencies.mockResolvedValueOnce({ status: "ok", data: [] });
    view.dispatch({ changes: { from: 0, insert: " " } });
    expect(ipc.cancelRequest).toHaveBeenCalledWith(100);
    resolveFirst({ status: "ok", data: duplicateFindings });
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);

    vi.advanceTimersByTime(250);
    await flushMicrotasks();
    expect(ipc.mavenDuplicateDependencies).toHaveBeenCalledWith("/p/app/pom.xml", 101);
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);
  });

  it("refreshes when a parent POM changes, fsChanged hits a POM, Java settings change, or Maven model updates", async () => {
    mountPom(duplicatePom);
    await flushMicrotasks();
    expect(ipc.mavenDuplicateDependencies).toHaveBeenCalledTimes(1);

    // Saving a parent POM triggers a refresh.
    for (const fn of ipc.editorListeners) fn({ type: "docSaved", path: "/p/pom.xml" });
    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(ipc.mavenDuplicateDependencies).toHaveBeenCalledTimes(2);

    // External fsChanged on a POM triggers a refresh.
    for (const fn of ipc.ideListeners.get("fsChanged") ?? []) {
      fn({ created: [], modified: ["/p/pom.xml"], removed: [] });
    }
    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(ipc.mavenDuplicateDependencies).toHaveBeenCalledTimes(3);

    // Java/Maven settings change triggers a refresh; unrelated settings do not.
    for (const fn of ipc.ideListeners.get("settingsChanged") ?? []) fn({ key: "editor.fontSize" });
    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(ipc.mavenDuplicateDependencies).toHaveBeenCalledTimes(3);

    for (const fn of ipc.ideListeners.get("settingsChanged") ?? []) fn({ key: "languages.java.maven.profiles" });
    vi.advanceTimersByTime(300);
    await flushMicrotasks();
    expect(ipc.mavenDuplicateDependencies).toHaveBeenCalledTimes(4);

    // Updating the Maven model (e.g. profile toggle / reload) triggers a refresh.
    useBuild.setState({ model: { maven: { projects: [] } }, root: "/p" } as never);
    vi.advanceTimersByTime(300);
    await flushMicrotasks();
    expect(ipc.mavenDuplicateDependencies).toHaveBeenCalledTimes(5);
  });

  it("clears diagnostics cleanly when the backend returns a non-cancelled error (e.g. untrusted project)", async () => {
    const view = mountPom(duplicatePom);
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/pom.xml")).toHaveLength(2);

    ipc.mavenDuplicateDependencies.mockResolvedValueOnce({
      status: "error",
      error: { kind: "untrusted", message: "Project is not trusted" },
    });
    view.dispatch({ changes: { from: 0, insert: " " } });
    vi.advanceTimersByTime(250);
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);
  });

  it("supports alternate POMs (pom-*.xml) and respects inspection profile enablement & severity overrides", async () => {
    expect(isPomTarget("/p/app/pom.xml")).toBe(true);
    expect(isPomTarget("/p/app/pom-xc.xml")).toBe(true);
    expect(isPomTarget("/p/app/demo.pom")).toBe(true);
    expect(isPomTarget("/p/app/other.xml")).toBe(false);

    const view = mountPom(duplicatePom, "/p/app/pom-xc.xml");
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/pom-xc.xml")).toHaveLength(2);

    const raw = pomDuplicateDiagnostics(duplicateFindings);
    expect(
      applyProfile(
        { [MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION]: { severity: "error" } },
        MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER,
        raw,
      )[0]!.severity,
    ).toBe("error");

    // Disabling the inspection clears diagnostics and quick fixes without calling the backend again.
    ipc.mavenDuplicateDependencies.mockClear();
    useProject.setState({
      settings: {
        inspections: {
          profile: "default",
          default: { [MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION]: { enabled: false } },
          project: {},
          ideProfiles: {},
          projectProfiles: {},
        },
      } as never,
    });
    await flushMicrotasks();
    expect(ipc.mavenDuplicateDependencies).not.toHaveBeenCalled();
    expect(diagnosticsFor("/p/app/pom-xc.xml")).toEqual([]);
    const secondStart = duplicatePom.lastIndexOf("<dependency>");
    expect(contributedQuickFixes(view, secondStart, secondStart + 12)).toEqual([]);
  });

  it("keeps diagnostics while another view of the same POM stays open and clears when the last closes", async () => {
    const v1 = mountPom(duplicatePom);
    const v2 = mountPom(duplicatePom);
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/pom.xml")).toHaveLength(2);

    v1.destroy();
    views.splice(views.indexOf(v1), 1);
    expect(diagnosticsFor("/p/app/pom.xml")).toHaveLength(2);

    v2.destroy();
    views.splice(views.indexOf(v2), 1);
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);
  });

  it("skips virtual, read-only, and embedded (doc < 0) POM views", async () => {
    mountPom(duplicatePom, "/p/app/pom.xml", { readOnly: true });
    mountPom(duplicatePom, "/p/app/pom.xml", { virtual: true });
    mountPom(duplicatePom, "/p/app/pom.xml", { doc: -1 });
    await flushMicrotasks();
    expect(ipc.mavenDuplicateDependencies).not.toHaveBeenCalled();
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);
  });

  it("does not attach quick fix to an adjacent non-empty diagnostic range touching <dependency>", async () => {
    const inline = `<project><dependencies><dependency><groupId>g</groupId><artifactId>a</artifactId></dependency><dependency><groupId>g</groupId><artifactId>a</artifactId></dependency></dependencies></project>`;
    const depStart = inline.indexOf("<dependency>");
    const depEnd = depStart + "<dependency>".length;
    const elemEnd = inline.indexOf("</dependency>") + "</dependency>".length;
    ipc.mavenDuplicateDependencies.mockResolvedValueOnce({
      status: "ok",
      data: [
        {
          openTag: { start: { line: 0, col: depStart }, end: { line: 0, col: depEnd } },
          element: { start: { line: 0, col: depStart }, end: { line: 0, col: elemEnd } },
          coordinate: "g:a",
          otherLines: [1],
          extraOtherLines: 0,
        },
      ],
    });
    const view = mountPom(inline);
    await flushMicrotasks();
    // Adjacent <groupId> range starts right at depEnd: must NOT get Remove duplicate dependency.
    expect(contributedQuickFixes(view, depEnd, depEnd + "<groupId>".length)).toEqual([]);
    expect(contributedQuickFixes(view, depStart, depEnd)).toHaveLength(1);
  });

  it("keeps Compartment gate in sync across detached/hidden tabs and background state creation", async () => {
    const path = "/p/app/custom-build.xml";
    const ctx: EditorDocContext = { doc: 1, path, language: "xml", uiMode: "XML", readOnly: false };
    const preState = EditorState.create({
      doc: duplicatePom,
      extensions: [pomDuplicateDependenciesExtension(ctx)],
    });
    useBuild.setState({
      root: "/p",
      model: { maven: { projects: [{ pom: "app/custom-build.xml" }] } },
    } as never);

    const view = new EditorView({ parent: document.body, state: preState });
    views.push(view);
    await flushMicrotasks();
    expect(diagnosticsFor(path)).toHaveLength(2);

    // Detach view DOM (simulating EditorSlot keeping a hidden tab alive) and unlink the POM.
    view.dom.remove();
    expect(view.dom.isConnected).toBe(false);
    useBuild.setState({
      root: "/p",
      model: { maven: { projects: [] } },
    } as never);
    await flushMicrotasks();
    expect(diagnosticsFor(path)).toEqual([]);
  });

  it("activates via Compartment when a custom-named XML file is later linked as a Maven POM and clears when unlinked", async () => {
    mountPom(duplicatePom, "/p/app/custom-build.xml");
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/custom-build.xml")).toEqual([]);

    useBuild.setState({
      root: "/p",
      model: { maven: { projects: [{ pom: "app/custom-build.xml" }] } },
    } as never);
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/custom-build.xml")).toHaveLength(2);

    useBuild.setState({
      root: "/p",
      model: { maven: { projects: [] } },
    } as never);
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/custom-build.xml")).toEqual([]);
  });

  it("tears down cleanly on project switch so subsequent profile updates never re-publish outgoing POM diagnostics", async () => {
    mountPom(duplicatePom);
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/pom.xml")).toHaveLength(2);

    useProject.setState({
      project: { name: "other", root: "/other", trusted: true, isGit: false, settings: {} } as never,
      settings: {
        inspections: {
          profile: "default",
          default: { [MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION]: { enabled: true } },
          project: {},
          ideProfiles: {},
          projectProfiles: {},
        },
      } as never,
    });
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);

    useProject.setState({
      settings: {
        inspections: {
          profile: "project",
          default: {},
          project: { [MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION]: { severity: "error" } },
          ideProfiles: {},
          projectProfiles: {},
        },
      } as never,
    });
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);
  });

  it("skips backend calls outside Tauri, swallows cancelRequest rejections, and tracks project.trusted transitions", async () => {
    ipc.tauri = false;
    const browserView = mountPom(duplicatePom);
    await flushMicrotasks();
    expect(ipc.mavenDuplicateDependencies).not.toHaveBeenCalled();
    browserView.destroy();
    views.splice(views.indexOf(browserView), 1);

    ipc.tauri = true;
    // Rejecting cancelRequest must not produce an unhandled rejection.
    ipc.cancelRequest.mockRejectedValueOnce(new Error("disconnected"));
    let resolvePending!: (v: unknown) => void;
    ipc.mavenDuplicateDependencies.mockImplementationOnce(() => new Promise((r) => (resolvePending = r)));
    const view = mountPom(duplicatePom);
    await flushMicrotasks();
    view.dispatch({ changes: { from: 0, insert: " " } });
    await flushMicrotasks();
    expect(ipc.cancelRequest).toHaveBeenCalledOnce();
    resolvePending({ status: "ok", data: [] });

    // Revoking trust clears diagnostics immediately; re-trusting re-scans immediately.
    vi.advanceTimersByTime(250);
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/pom.xml")).toHaveLength(2);

    useProject.setState({
      project: { name: "p", root: "/p", trusted: false, isGit: true, settings: {} } as never,
    });
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);

    ipc.mavenDuplicateDependencies.mockClear();
    useProject.setState({
      project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never,
    });
    vi.advanceTimersByTime(0);
    await flushMicrotasks();
    expect(ipc.mavenDuplicateDependencies).toHaveBeenCalledOnce();
    expect(diagnosticsFor("/p/app/pom.xml")).toHaveLength(2);
  });
});
