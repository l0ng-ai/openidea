import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  project: { root: "/p" } as object | null,
  lightEdit: false,
  remote: false,
  dirty: [] as number[],
  untitled: [] as number[],
  processes: [] as { name: string }[],
  agents: [] as { id: string; title: string }[],
  terminals: [] as { id: number }[] | null,
  tabs: [] as { input: { kind: string; key: string } }[],
  kinds: new Map<string, { restorable?: boolean; document?: { isDirty: () => boolean } }>(),
  context: {} as Record<string, unknown>,
  /** Runs while the terminal list is being fetched (an edit arriving meanwhile). */
  duringQuery: () => {},
}));

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: vi.fn() }));
vi.mock("@/platform/ipc", () => ({
  call: (p: Promise<unknown>) => p,
  isTauri: () => false,
  onIdeEvent: vi.fn(),
  commands: {
    termList: () => {
      state.duringQuery();
      return state.terminals ? Promise.resolve(state.terminals) : Promise.reject(new Error("down"));
    },
  },
}));
vi.mock("@/platform/project", () => ({
  startupLaunchHandled: () => Promise.resolve(),
  useProject: { getState: () => ({ project: state.project, lightEdit: state.lightEdit }) },
}));
vi.mock("@/editor/core/model/customDocuments", () => ({
  inputDirty: (input: { kind: string }) => state.kinds.get(input.kind)?.document?.isDirty() ?? null,
}));
vi.mock("@/platform/context", () => ({ getContext: () => state.context }));
vi.mock("@/platform/remote", () => ({ isRemoteWindow: () => state.remote }));
vi.mock("@/workbench/contributions", () => ({
  maybeEditorService: () => ({
    dirtyDocumentIds: () => state.dirty,
    untitledDirtyDocumentIds: () => state.untitled,
    openTabs: () => state.tabs,
  }),
  useContributions: { getState: () => ({ editorKinds: state.kinds }) },
  runningProcesses: () => Promise.resolve(state.processes),
  runningAgentTasks: () => Promise.resolve(state.agents),
}));

const { canRelease, idleReleaseMinutes } = await import("./index");

beforeEach(() => {
  Object.assign(state, {
    project: { root: "/p" },
    lightEdit: false,
    remote: false,
    dirty: [],
    untitled: [],
    processes: [],
    agents: [],
    terminals: [],
    tabs: [{ input: { kind: "file", key: "a" } }],
    kinds: new Map([
      ["notebook", { restorable: true, document: { isDirty: () => false } }],
      ["staged", { document: { isDirty: () => false } }],
    ]),
    context: {},
    duringQuery: () => {},
  });
  document.body.replaceChildren();
  Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
});

describe("canRelease", () => {
  it("releases an idle local project window showing files and restorable tabs", async () => {
    state.tabs.push({ input: { kind: "notebook", key: "n" } });
    expect(await canRelease()).toBe(true);
  });

  it.each([
    ["no project", () => (state.project = null)],
    ["LightEdit", () => (state.lightEdit = true)],
    ["a remote window", () => (state.remote = true)],
    ["unsaved changes", () => (state.dirty = [3])],
    ["an unsaved new file", () => (state.untitled = [4])],
    ["a running process", () => (state.processes = [{ name: "App" }])],
    ["a running agent task", () => (state.agents = [{ id: "a", title: "Task" }])],
    ["a terminal session", () => (state.terminals = [{ id: 1 }])],
    ["terminals that cannot be listed", () => (state.terminals = null)],
    ["an edit made while checking", () => (state.duringQuery = () => (state.dirty = [5]))],
    [
      "an open dialog",
      () => {
        const dialog = document.createElement("div");
        dialog.setAttribute("aria-modal", "true");
        document.body.append(dialog);
      },
    ],
    ["an agent draft or shell command", () => (state.context["agentPageState"] = true)],
    ["a database transaction or query", () => (state.context["databaseSessionState"] = true)],
    ["a pull request being created", () => (state.context["pullRequestDraft"] = true)],
    ["a tab that is not restored", () => state.tabs.push({ input: { kind: "staged", key: "s" } })],
    [
      "a restorable tab with unsaved changes",
      () => {
        state.tabs.push({ input: { kind: "notebook", key: "n" } });
        state.kinds.set("notebook", { restorable: true, document: { isDirty: () => true } });
      },
    ],
    [
      "the window on screen",
      () => Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true }),
    ],
  ])("keeps the window with %s", async (_, arrange) => {
    arrange();
    expect(await canRelease()).toBe(false);
  });
});

describe("idleReleaseMinutes", () => {
  it("is off unless turned on, then 30 minutes unless set", () => {
    expect(idleReleaseMinutes(null)).toBe(0);
    expect(idleReleaseMinutes({ general: { releaseIdleWindowMinutes: 5 } })).toBe(0);
    expect(idleReleaseMinutes({ general: { releaseIdleWindows: true } })).toBe(30);
    expect(idleReleaseMinutes({ general: { releaseIdleWindows: true, releaseIdleWindowMinutes: 5 } })).toBe(5);
    expect(idleReleaseMinutes({ general: { releaseIdleWindows: true, releaseIdleWindowMinutes: 0 } })).toBe(30);
    expect(idleReleaseMinutes({ general: { releaseIdleWindows: true, releaseIdleWindowMinutes: 50_000 } })).toBe(1440);
  });
});
