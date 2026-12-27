import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

const ipc = vi.hoisted(() => ({
  tauri: true,
  mavenUndefinedProperties: vi.fn(),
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
    mavenUndefinedProperties: ipc.mavenUndefinedProperties,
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
  MAVEN_UNDEFINED_PROPERTY_INSPECTION,
  MAVEN_UNDEFINED_PROPERTY_PRODUCER,
} from "@/platform/inspections";
import type { PomUndefinedProperty } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  propertyDeclarationInsert,
  pomUndefinedDiagnostics,
  pomUndefinedPropertiesExtension,
} from "./pomUndefinedProperties";
import { useBuild } from "./store";

const views: EditorView[] = [];

const pom = `<project>
  <properties>
    <known.version>1.0</known.version>
  </properties>
  <dependencies>
    <dependency>
      <version>\${missing.version}</version>
    </dependency>
  </dependencies>
</project>`;

const findings: PomUndefinedProperty[] = [
  {
    name: "missing.version",
    range: { start: { line: 6, col: 15 }, end: { line: 6, col: 32 } },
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
    state: EditorState.create({ doc: source, extensions: [pomUndefinedPropertiesExtension(ctx)] }),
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
  ipc.mavenUndefinedProperties.mockReset();
  ipc.cancelRequest.mockReset();
  ipc.mavenUndefinedProperties.mockResolvedValue({ status: "ok", data: findings });
  useProject.setState({
    project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never,
    settings: {} as never,
  });
  useBuild.setState({ model: null, root: "/p" } as never);
});

afterEach(() => {
  while (views.length) views.pop()!.destroy();
  setFileDiagnostics("/p/app/pom.xml", MAVEN_UNDEFINED_PROPERTY_PRODUCER, []);
  vi.useRealTimers();
});

describe("pomUndefinedDiagnostics & propertyDeclarationInsert", () => {
  it("formats diagnostics and maps them to the Maven inspection", () => {
    const diags = pomUndefinedDiagnostics(findings);
    expect(diags).toEqual([
      {
        range: findings[0]!.range,
        severity: "warning",
        message: "Cannot resolve property 'missing.version'",
        source: "Maven",
        code: null,
      },
    ]);
    expect(diagnosticInspection(MAVEN_UNDEFINED_PROPERTY_PRODUCER, diags[0]!)).toEqual({
      id: MAVEN_UNDEFINED_PROPERTY_INSPECTION,
      name: "Undefined Maven property",
    });
    expect(
      applyProfile(
        { [MAVEN_UNDEFINED_PROPERTY_INSPECTION]: { severity: "error" } },
        MAVEN_UNDEFINED_PROPERTY_PRODUCER,
        diags,
      )[0]!.severity,
    ).toBe("error");
  });

  it("inserts a property into an existing <properties> block with matching indentation", () => {
    const doc = Text.of(pom.split("\n"));
    const fix = propertyDeclarationInsert(doc, "missing.version")!;
    const next = doc.sliceString(0, fix.from) + fix.insert + doc.sliceString(fix.to);
    expect(next).toBe(`<project>
  <properties>
    <known.version>1.0</known.version>
    <missing.version></missing.version>
  </properties>
  <dependencies>
    <dependency>
      <version>\${missing.version}</version>
    </dependency>
  </dependencies>
</project>`);
    expect(next.slice(0, fix.cursor)).toMatch(/<missing\.version>$/);
  });

  it("creates a <properties> block when the POM has none, and handles self-closing blocks", () => {
    const noProps = `<project>\n  <artifactId>app</artifactId>\n</project>`;
    const fix = propertyDeclarationInsert(Text.of(noProps.split("\n")), "foo.bar")!;
    expect(noProps.slice(0, fix.from) + fix.insert + noProps.slice(fix.to)).toBe(
      `<project>\n  <artifactId>app</artifactId>\n<properties>\n  <foo.bar></foo.bar>\n</properties>\n</project>`,
    );

    const selfClosing = `<project>\n  <properties/>\n</project>`;
    const fix2 = propertyDeclarationInsert(Text.of(selfClosing.split("\n")), "foo.bar")!;
    expect(selfClosing.slice(0, fix2.from) + fix2.insert + selfClosing.slice(fix2.to)).toBe(
      `<project>\n  <properties>\n  <foo.bar></foo.bar>\n</properties>\n</project>`,
    );
    expect(propertyDeclarationInsert(Text.of(["<project/>"]), "foo")).toBeNull();
  });
});

describe("pomUndefinedPropertiesExtension", () => {
  it("registers in BUILTIN_INSPECTIONS under Maven and offers an Add property quick fix", async () => {
    expect(BUILTIN_INSPECTIONS.find((b) => b.id === MAVEN_UNDEFINED_PROPERTY_INSPECTION)).toMatchObject({
      producer: MAVEN_UNDEFINED_PROPERTY_PRODUCER,
      name: "Undefined Maven property",
      group: "Maven",
      defaultLevel: "warning",
    });

    const view = mountPom(pom);
    await flushMicrotasks();
    expect(ipc.mavenUndefinedProperties).toHaveBeenCalledWith("/p/app/pom.xml", 100);
    expect(diagnosticsFor("/p/app/pom.xml")).toHaveLength(1);
    expect(diagnosticsFor("/p/app/pom.xml")[0]!.message).toBe("Cannot resolve property 'missing.version'");

    const at = pom.indexOf("${missing.version}");
    const fixes = contributedQuickFixes(view, at, at + "${missing.version}".length);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]!.label).toBe("Add property 'missing.version'");

    ipc.mavenUndefinedProperties.mockResolvedValue({ status: "ok", data: [] });
    fixes[0]!.run();
    expect(view.state.doc.toString()).toContain("    <missing.version></missing.version>");
    vi.advanceTimersByTime(250);
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);
  });

  it("clears diagnostics when the inspection is disabled in the active profile", async () => {
    const view = mountPom(pom);
    await flushMicrotasks();
    expect(diagnosticsFor("/p/app/pom.xml")).toHaveLength(1);

    ipc.mavenUndefinedProperties.mockClear();
    useProject.setState({
      settings: {
        inspections: {
          profile: "default",
          default: { [MAVEN_UNDEFINED_PROPERTY_INSPECTION]: { enabled: false } },
          project: {},
          ideProfiles: {},
          projectProfiles: {},
        },
      } as never,
    });
    await flushMicrotasks();
    expect(ipc.mavenUndefinedProperties).not.toHaveBeenCalled();
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);
    const at = pom.indexOf("${missing.version}");
    expect(contributedQuickFixes(view, at, at + 1)).toEqual([]);
  });
});
