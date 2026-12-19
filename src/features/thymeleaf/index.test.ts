import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

type FsChangedEvent = {
  created: string[];
  modified: string[];
  removed: string[];
};

const hoisted = vi.hoisted(() => ({
  contributions: [] as { id: string; extensions: (ctx: unknown) => Extension }[],
  fsListeners: new Set<(event: FsChangedEvent) => void>(),
  files: new Map<string, string>(),
  readCalls: [] as string[],
  setFileDiagnostics: vi.fn(),
  projectRoot: "C:/repo/demo",
}));

vi.mock("@/editor/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/editor/api")>();
  return {
    ...actual,
    registerEditorContribution: (c: (typeof hoisted.contributions)[number]) => {
      hoisted.contributions.push(c);
      return () => {};
    },
    registerNavigationProvider: () => () => {},
  };
});

vi.mock("@/editor/lsp/diagnostics", () => ({
  setFileDiagnostics: (...args: unknown[]) => hoisted.setFileDiagnostics(...args),
}));

vi.mock("@/platform/ipc", () => ({
  isTauri: () => true,
  commands: {
    fsReadText: (path: string) => path,
    fsReadDir: (path: string) => path,
  },
  call: async (path: string) => {
    hoisted.readCalls.push(path);
    const content = hoisted.files.get(path);
    if (content === undefined) throw new Error(`ENOENT: ${path}`);
    return content;
  },
  onIdeEvent: (event: string, listener: (e: FsChangedEvent) => void) => {
    if (event === "fsChanged") hoisted.fsListeners.add(listener);
    return () => {
      if (event === "fsChanged") hoisted.fsListeners.delete(listener);
    };
  },
}));

vi.mock("@/platform/project", () => ({
  useProject: {
    getState: () => ({ project: { root: hoisted.projectRoot, folders: [{ root: hoisted.projectRoot }] } }),
  },
  projectFolder: () => ({ root: hoisted.projectRoot }),
}));

import { activate } from "./index";

activate();
const contribution = hoisted.contributions.find((c) => c.id === "thymeleaf.unresolved")!;

function emitFsChanged(event: Partial<FsChangedEvent>) {
  const full: FsChangedEvent = {
    created: event.created ?? [],
    modified: event.modified ?? [],
    removed: event.removed ?? [],
  };
  for (const listener of hoisted.fsListeners) listener(full);
}

async function flushInspection() {
  await vi.advanceTimersByTimeAsync(700);
}

describe("thymeleaf unresolvedReferences", () => {
  const PATH = "C:/repo/demo/src/main/resources/templates/index.html";
  const views: EditorView[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    hoisted.files.clear();
    hoisted.readCalls.length = 0;
    hoisted.setFileDiagnostics.mockClear();
  });

  afterEach(() => {
    while (views.length) views.pop()!.destroy();
    vi.useRealTimers();
  });

  function openTemplate(doc: string, path = PATH): EditorView {
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [contribution.extensions({ path, virtual: false })],
      }),
    });
    views.push(view);
    return view;
  }

  it("ignores unrelated fsChanged created/removed/modified events outside templates and Spring config", async () => {
    openTemplate(`<div th:replace="~{fragments/missing :: header}"></div>`);
    await flushInspection();

    expect(hoisted.setFileDiagnostics).toHaveBeenCalledTimes(1);
    hoisted.readCalls.length = 0;
    hoisted.setFileDiagnostics.mockClear();

    // Unrelated workspace churn (build outputs, git locks, sibling dirs, static assets, own atomic save)
    emitFsChanged({
      created: [
        "C:/repo/demo/target/classes/App.class",
        "C:/repo/demo/.git/index.lock",
        "C:/repo/demo/src/main/resources-extra/templates/nav.html",
        "C:/repo/demo/src/main/resources/static/app.js",
        PATH,
      ],
      removed: ["C:/repo/demo/target/tmp.lock", PATH],
      modified: [
        "C:/repo/demo/src/main/resources-extra/application.yml",
        "C:/repo/demo/src/main/resources/static/app.js",
        PATH,
      ],
    });
    await flushInspection();

    expect(hoisted.readCalls).toEqual([]);
    expect(hoisted.setFileDiagnostics).not.toHaveBeenCalled();
  });

  it("rechecks when another template or Spring application config changes, without republishing identical diagnostics", async () => {
    openTemplate(`<div th:replace="~{fragments/nav :: menu}"></div>`);
    await flushInspection();

    expect(hoisted.setFileDiagnostics).toHaveBeenCalledTimes(1);
    expect(hoisted.setFileDiagnostics.mock.calls[0]![2]).toHaveLength(1);
    hoisted.setFileDiagnostics.mockClear();

    // Another unrelated template changes; diagnostics for fragments/nav stay identical, so do not republish.
    emitFsChanged({ created: ["C:/repo/demo/src/main/resources/templates/fragments/other.html"] });
    await flushInspection();
    expect(hoisted.setFileDiagnostics).not.toHaveBeenCalled();

    // Now the missing fragment template is created; diagnostics should clear.
    hoisted.files.set("C:/repo/demo/src/main/resources/templates/fragments/nav.html", `<nav th:fragment="menu"></nav>`);
    emitFsChanged({ created: ["C:/repo/demo/src/main/resources/templates/fragments/nav.html"] });
    await flushInspection();

    expect(hoisted.setFileDiagnostics).toHaveBeenCalledTimes(1);
    expect(hoisted.setFileDiagnostics.mock.calls[0]![2]).toEqual([]);
  });

  it("rechecks when Spring application.yml changes to set a custom template prefix", async () => {
    openTemplate(`<div th:replace="~{fragments/nav :: menu}"></div>`);
    await flushInspection();
    expect(hoisted.setFileDiagnostics).toHaveBeenCalledTimes(1);
    expect(hoisted.setFileDiagnostics.mock.calls[0]![2]).toHaveLength(1);
    hoisted.setFileDiagnostics.mockClear();

    hoisted.files.set(
      "C:/repo/demo/src/main/resources/application.yml",
      "spring:\r\n  thymeleaf:\r\n    prefix: classpath:/views/\r\n",
    );
    emitFsChanged({ modified: ["C:/repo/demo/src/main/resources/application.yml"] });
    await flushInspection();

    expect(hoisted.setFileDiagnostics).toHaveBeenCalledTimes(1);
    expect(hoisted.setFileDiagnostics.mock.calls[0]![2]).toEqual([]);
  });
});
