import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

const ipc = vi.hoisted(() => ({
  tauri: true,
  mavenUnusedDependencies: vi.fn(),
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
    mavenUnusedDependencies: ipc.mavenUnusedDependencies,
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
  BUILTIN_INSPECTIONS,
  diagnosticInspection,
  MAVEN_UNUSED_DEPENDENCY_INSPECTION,
  MAVEN_UNUSED_DEPENDENCY_PRODUCER,
} from "@/platform/inspections";
import type { PomUnusedDependency } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { pomUnusedDependenciesExtension, pomUnusedDependencyDiagnostics } from "./pomUnusedDependencies";
import { useBuild } from "./store";

const views: EditorView[] = [];
const POM_PATH = "/p/app/pom.xml";

const pom = `<project>
  <dependencies>
    <dependency>
      <groupId>com.google.code.gson</groupId>
      <artifactId>gson</artifactId>
      <version>2.10</version>
    </dependency>
  </dependencies>
</project>`;

const findings: PomUnusedDependency[] = [
  {
    openTag: { start: { line: 2, col: 4 }, end: { line: 2, col: 16 } },
    element: { start: { line: 2, col: 4 }, end: { line: 6, col: 17 } },
    groupId: "com.google.code.gson",
    artifactId: "gson",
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
    state: EditorState.create({ doc: source, extensions: [pomUnusedDependenciesExtension(ctx)] }),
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
  ipc.mavenUnusedDependencies.mockReset();
  ipc.cancelRequest.mockReset();
  ipc.mavenUnusedDependencies.mockResolvedValue({ status: "ok", data: findings });
  useProject.setState({
    project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never,
    settings: {} as never,
  });
  useBuild.setState({ model: null, root: "/p" } as never);
});

afterEach(() => {
  while (views.length) views.pop()!.destroy();
  setFileDiagnostics(POM_PATH, MAVEN_UNUSED_DEPENDENCY_PRODUCER, []);
  vi.useRealTimers();
});

describe("pomUnusedDependencyDiagnostics", () => {
  it("registers the inspection and formats findings with coordinates", () => {
    const inspection = BUILTIN_INSPECTIONS.find((i) => i.id === MAVEN_UNUSED_DEPENDENCY_INSPECTION);
    expect(inspection?.group).toBe("Maven");
    expect(inspection?.defaultLevel).toBe("warning");
    expect(
      diagnosticInspection(MAVEN_UNUSED_DEPENDENCY_PRODUCER, pomUnusedDependencyDiagnostics(findings)[0]!)?.id,
    ).toBe(MAVEN_UNUSED_DEPENDENCY_INSPECTION);
    expect(pomUnusedDependencyDiagnostics(findings)[0]!.message).toBe(
      "Unused declared dependency 'com.google.code.gson:gson'",
    );
  });
});

describe("pomUnusedDependenciesExtension", () => {
  it("publishes diagnostics and removes the dependency on Alt+Enter", async () => {
    const view = mountPom(pom);
    await flushMicrotasks();
    expect(ipc.mavenUnusedDependencies).toHaveBeenCalledWith(POM_PATH, 100);
    expect(diagnosticsFor(POM_PATH)).toHaveLength(1);
    const at = pom.indexOf("<dependency>");
    const fixes = contributedQuickFixes(view, at, at);
    expect(fixes.map((f) => f.label)).toEqual(["Remove unused dependency"]);
    fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("<project>\n  <dependencies>\n  </dependencies>\n</project>");
  });

  it("clears diagnostics when the inspection is disabled", async () => {
    mountPom(pom);
    await flushMicrotasks();
    expect(diagnosticsFor(POM_PATH)).toHaveLength(1);

    ipc.mavenUnusedDependencies.mockClear();
    useProject.setState({
      settings: {
        inspections: {
          profile: "default",
          default: { [MAVEN_UNUSED_DEPENDENCY_INSPECTION]: { enabled: false } },
          project: {},
          ideProfiles: {},
          projectProfiles: {},
        },
      } as never,
    });
    await flushMicrotasks();
    expect(diagnosticsFor(POM_PATH)).toHaveLength(0);
    expect(ipc.mavenUnusedDependencies).not.toHaveBeenCalled();
  });

  it("skips read-only documents", async () => {
    mountPom(pom, POM_PATH, { readOnly: true });
    await flushMicrotasks();
    expect(ipc.mavenUnusedDependencies).not.toHaveBeenCalled();
    expect(diagnosticsFor(POM_PATH)).toHaveLength(0);
  });
});
