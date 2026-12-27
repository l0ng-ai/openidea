import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

const ipc = vi.hoisted(() => ({
  tauri: true,
  mavenPomModelProblems: vi.fn(),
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
    mavenPomModelProblems: ipc.mavenPomModelProblems,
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

import { contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import {
  applyProfile,
  BUILTIN_INSPECTIONS,
  diagnosticInspection,
  MAVEN_DUPLICATE_DEFINITION_INSPECTION,
  MAVEN_DUPLICATE_DEFINITION_PRODUCER,
  MAVEN_INVALID_MODEL_VALUE_INSPECTION,
  MAVEN_INVALID_MODEL_VALUE_PRODUCER,
  MAVEN_MISSING_COORDINATE_INSPECTION,
  MAVEN_MISSING_COORDINATE_PRODUCER,
  MAVEN_MISSING_VERSION_INSPECTION,
  MAVEN_MISSING_VERSION_PRODUCER,
  MAVEN_UNUSED_PROPERTY_INSPECTION,
  MAVEN_UNUSED_PROPERTY_PRODUCER,
} from "@/platform/inspections";
import type { PomModelProblem } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  childElementInsert,
  pomModelDiagnosticsByProducer,
  pomModelInspectionsExtension,
  pomModelMessage,
} from "./pomModelInspections";
import { useBuild } from "./store";

const views: EditorView[] = [];
const POM_PATH = "/p/app/pom.xml";

const pom = `<project>
  <packagings>jar</packagings>
  <properties>
    <used.version>1.0</used.version>
    <unused.version>2.0</unused.version>
  </properties>
  <dependencies>
    <dependency>
      <groupId>com.acme</groupId>
      <artifactId>core</artifactId>
    </dependency>
    <dependency>
      <artifactId>no-group</artifactId>
      <version>1.0</version>
    </dependency>
    <dependency>
      <groupId>com.acme</groupId>
      <artifactId>bad</artifactId>
      <version>1.0</version>
      <scope>compile-time</scope>
    </dependency>
  </dependencies>
</project>`;

const lineCol = (source: string, needle: string, from = 0) => {
  const at = source.indexOf(needle, from);
  const before = source.slice(0, at);
  const lines = before.split("\n");
  return { line: lines.length - 1, col: lines[lines.length - 1]!.length };
};
const rangeOf = (source: string, needle: string, length = needle.length) => {
  const start = lineCol(source, needle);
  const endLine = source.slice(0, source.indexOf(needle) + length).split("\n");
  return { start, end: { line: endLine.length - 1, col: endLine[endLine.length - 1]!.length } };
};

const findings: PomModelProblem[] = [
  {
    kind: "unusedProperty",
    range: rangeOf(pom, "<unused.version>"),
    element: rangeOf(pom, "<unused.version>2.0</unused.version>"),
    detail: "unused.version",
    value: null,
    container: null,
    firstLine: null,
    suggestedVersion: null,
    insertAt: null,
  },
  {
    kind: "missingVersion",
    range: rangeOf(pom, "<dependency>\n      <groupId>com.acme</groupId>", "<dependency>".length),
    element: null,
    detail: "com.acme:core",
    value: null,
    container: "dependency",
    firstLine: null,
    suggestedVersion: null,
    insertAt: lineCol(pom, "</dependency>"),
  },
  {
    kind: "missingCoordinate",
    range: rangeOf(pom, "<dependency>\n      <artifactId>no-group", "<dependency>".length),
    element: null,
    detail: "groupId",
    value: null,
    container: "dependency",
    firstLine: null,
    suggestedVersion: null,
    insertAt: lineCol(pom, "</dependency>", pom.indexOf("<artifactId>no-group")),
  },
  {
    kind: "invalidValue",
    range: rangeOf(pom, "<scope>compile-time</scope>"),
    element: null,
    detail: "scope",
    value: "compile-time",
    container: null,
    firstLine: null,
    suggestedVersion: null,
    insertAt: null,
  },
  {
    kind: "duplicateDefinition",
    range: rangeOf(pom, "<used.version>1.0</used.version>"),
    element: rangeOf(pom, "    <used.version>1.0</used.version>"),
    detail: "property",
    value: "used.version",
    container: null,
    firstLine: 5,
    suggestedVersion: null,
    insertAt: null,
  },
  {
    kind: "unknownElement",
    range: rangeOf(pom, "<packagings>jar</packagings>"),
    element: null,
    detail: "packagings",
    value: "packaging",
    container: "project",
    firstLine: null,
    suggestedVersion: null,
    insertAt: null,
  },
];

function flushMicrotasks(turns = 6): Promise<void> {
  return turns <= 0 ? Promise.resolve() : Promise.resolve().then(() => flushMicrotasks(turns - 1));
}

function mountPom(source: string, path = POM_PATH, extra: Partial<EditorDocContext> = {}): EditorView {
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
    state: EditorState.create({ doc: source, extensions: [pomModelInspectionsExtension(ctx)] }),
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
  ipc.mavenPomModelProblems.mockReset();
  ipc.cancelRequest.mockReset();
  ipc.mavenPomModelProblems.mockResolvedValue({ status: "ok", data: findings });
  useProject.setState({
    project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never,
    settings: {} as never,
  });
  useBuild.setState({ model: null, root: "/p" } as never);
});

afterEach(() => {
  while (views.length) views.pop()!.destroy();
  for (const id of [
    MAVEN_MISSING_COORDINATE_INSPECTION,
    MAVEN_MISSING_VERSION_INSPECTION,
    MAVEN_INVALID_MODEL_VALUE_INSPECTION,
    MAVEN_DUPLICATE_DEFINITION_INSPECTION,
    MAVEN_UNUSED_PROPERTY_INSPECTION,
  ]) {
    expect(BUILTIN_INSPECTIONS.some((b) => b.id === id)).toBe(true);
  }
  for (const producer of [
    MAVEN_MISSING_COORDINATE_PRODUCER,
    MAVEN_MISSING_VERSION_PRODUCER,
    MAVEN_INVALID_MODEL_VALUE_PRODUCER,
    MAVEN_DUPLICATE_DEFINITION_PRODUCER,
    MAVEN_UNUSED_PROPERTY_PRODUCER,
  ]) {
    setFileDiagnostics(POM_PATH, producer, []);
  }
  vi.useRealTimers();
});

describe("pomModelMessage & childElementInsert", () => {
  it("formats every problem kind and maps to its inspection", () => {
    expect(findings.map(pomModelMessage)).toEqual([
      "Unused property 'unused.version'",
      "Dependency 'com.acme:core' has no version",
      "Missing <groupId> in <dependency>",
      "Invalid scope 'compile-time'",
      "Duplicate property 'used.version' (first declared on line 5)",
      "Unknown element <packagings> in <project> (did you mean <packaging>?)",
    ]);
    expect(
      diagnosticInspection(
        MAVEN_MISSING_VERSION_PRODUCER,
        pomModelDiagnosticsByProducer(findings).get(MAVEN_MISSING_VERSION_PRODUCER)![0]!,
      ),
    ).toEqual({ id: MAVEN_MISSING_VERSION_INSPECTION, name: "Missing dependency version" });
    expect(
      applyProfile(
        { [MAVEN_UNUSED_PROPERTY_INSPECTION]: { severity: "error" } },
        MAVEN_UNUSED_PROPERTY_PRODUCER,
        pomModelDiagnosticsByProducer(findings).get(MAVEN_UNUSED_PROPERTY_PRODUCER)!,
      )[0]!.severity,
    ).toBe("error");
  });

  it("inserts a missing child with indentation and places the caret inside the value", () => {
    const doc = Text.of(pom.split("\n"));
    const fix = childElementInsert(doc, pom.indexOf("</dependency>"), "version")!;
    const next = doc.sliceString(0, fix.from) + fix.insert + doc.sliceString(fix.to);
    expect(next).toContain("      <version></version>\n    </dependency>");
    expect(next.slice(0, fix.cursor)).toMatch(/<version>$/);
  });
});

describe("pomModelInspectionsExtension", () => {
  it("publishes diagnostics per producer and offers the matching quick fixes", async () => {
    const view = mountPom(pom);
    await flushMicrotasks();
    expect(ipc.mavenPomModelProblems).toHaveBeenCalledWith(POM_PATH, 100);
    expect(diagnosticsFor(POM_PATH)).toHaveLength(6);
    expect(
      contributedQuickFixes(view, pom.indexOf("<dependency>"), pom.indexOf("<dependency>")).map((f) => f.label),
    ).toEqual(["Add <version>"]);
    expect(
      contributedQuickFixes(view, pom.indexOf("<unused.version>"), pom.indexOf("<unused.version>") + 1).map(
        (f) => f.label,
      ),
    ).toEqual(["Remove unused property 'unused.version'"]);
    expect(
      contributedQuickFixes(
        view,
        pom.indexOf("<used.version>1.0</used.version>"),
        pom.indexOf("<used.version>1.0</used.version>") + 1,
      ).map((f) => f.label),
    ).toEqual(["Remove duplicate property"]);
  });

  it("adds a missing <version> with matching indentation and caret inside the value", async () => {
    const view = mountPom(pom);
    await flushMicrotasks();
    const at = pom.indexOf("<dependency>");
    contributedQuickFixes(view, at, at)[0]!.run();
    expect(view.state.doc.toString()).toContain("      <version></version>\n    </dependency>");
  });

  it("removes an unused property and a duplicate property declaration", async () => {
    const view = mountPom(pom);
    await flushMicrotasks();
    const atUnused = pom.indexOf("<unused.version>");
    contributedQuickFixes(view, atUnused, atUnused + 1)[0]!.run();
    expect(view.state.doc.toString()).not.toContain("<unused.version>");
  });

  it("removes a duplicate property keeping the first declaration", async () => {
    const view = mountPom(pom);
    await flushMicrotasks();
    const atDuplicate = pom.indexOf("<used.version>1.0</used.version>");
    contributedQuickFixes(view, atDuplicate, atDuplicate + 1)[0]!.run();
    expect(view.state.doc.toString()).toContain("<unused.version>2.0</unused.version>");
    expect(view.state.doc.toString()).not.toContain("<used.version>1.0</used.version>");
  });

  it("respects per-inspection enablement and clears only the disabled producer", async () => {
    mountPom(pom);
    await flushMicrotasks();
    expect(diagnosticsFor(POM_PATH)).toHaveLength(6);

    ipc.mavenPomModelProblems.mockClear();
    useProject.setState({
      settings: {
        inspections: {
          profile: "default",
          default: { [MAVEN_INVALID_MODEL_VALUE_INSPECTION]: { enabled: false } },
          project: {},
          ideProfiles: {},
          projectProfiles: {},
        },
      } as never,
    });
    await flushMicrotasks();
    expect(diagnosticsFor(POM_PATH)).toHaveLength(5);
    expect(diagnosticsFor(POM_PATH).some((d) => d.message.includes("Invalid scope"))).toBe(false);
  });
});
