import { EditorSelection, EditorState } from "@codemirror/state";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTask, ProjectInfo } from "@/bindings";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { hideContextMenu, useContextMenuStore, type MenuItem } from "@/ui";
import { provideTerminalAgents, type TerminalAgentSession } from "@/workbench/contributions";
import { HOME, composerDraft, useAgents } from "./store";
import { sendToAgent, terminalReference } from "./terminalAgent";

const mocks = vi.hoisted(() => ({ notify: vi.fn(), editor: null as unknown }));
vi.mock("@/editor/api", async (original) => ({
  ...(await original<typeof import("@/editor/api")>()),
  activeEditor: () => mocks.editor,
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ openInput: vi.fn(), openTabs: () => [], activePath: () => null }),
  notifications: () => ({ notify: mocks.notify }),
}));

const ROOT = "/w/app";
const claude: TerminalAgentSession = { key: "s1", agent: "claude", title: "Local", cwd: ROOT };
const codex: TerminalAgentSession = { key: "s2", agent: "codex", title: "Local (2)", cwd: ROOT };
const type = vi.fn(async (_session: TerminalAgentSession, _text: string) => true);

function setup(sessions: TerminalAgentSession[] | null, tasks: Partial<AgentTask>[] = []) {
  provideTerminalAgents({ list: () => sessions && Promise.resolve(sessions), type });
  useProject.setState({ project: { root: ROOT, trusted: true, workspace: null } as unknown as ProjectInfo });
  const all = tasks.map((t) => ({ cwd: ROOT, projectRoot: ROOT, isolation: "local", status: "ready", ...t }));
  useAgents.setState({
    tasks: new Map(all.map((t) => [t.id!, t as AgentTask])),
    composers: new Map(),
    lastComposer: tasks[0]?.id ?? HOME,
    homeOpen: false,
    sessionLocation: "editor",
  });
}

const rows = () =>
  (useContextMenuStore.getState().menu?.items ?? []).filter(
    (i): i is Extract<MenuItem, { run?: unknown }> => "run" in i,
  );
const labels = () => rows().map((r) => r.label);
async function choose(label: string) {
  const row = rows().find((r) => r.label === label)!;
  hideContextMenu();
  row.run!();
  await Promise.resolve();
}
const message = (key: string) => composerDraft(key).text.trim();

beforeEach(() => {
  mocks.notify.mockReset();
  mocks.editor = null;
  type.mockReset().mockResolvedValue(true);
  hideContextMenu();
  usePlatform.setState({ os: "macos" });
});

describe("Send to Agent with an agent in a terminal", () => {
  it("types one or several files into the only target, without Enter", async () => {
    setup([claude]);
    await sendToAgent([`${ROOT}/src/a.ts`]);
    await sendToAgent([`${ROOT}/src/a.ts`, `${ROOT}/docs/`, `${ROOT}/b.md`]);
    expect(type.mock.calls).toEqual([
      [claude, "@src/a.ts "],
      [claude, "@src/a.ts @docs/ @b.md "],
    ]);
    expect(useContextMenuStore.getState().menu).toBeNull();
    expect(message(HOME)).toBe("");
  });

  it("types the editor's selected lines, or the file without a selection", async () => {
    setup([claude]);
    const open = (from: number, to: number) => {
      const state = EditorState.create({ doc: "a\nb\nc\n", selection: EditorSelection.single(from, to) });
      mocks.editor = { ctx: { path: `${ROOT}/src/a.ts` }, view: { state } };
    };
    open(2, 6);
    await sendToAgent();
    open(2, 3);
    await sendToAgent();
    open(0, 0);
    await sendToAgent();
    expect(type.mock.calls.map(([, text]) => text)).toEqual(["@src/a.ts#L2-3 ", "@src/a.ts#L2 ", "@src/a.ts "]);
  });

  it("without an agent in a terminal the message typed last gets it, as before", async () => {
    for (const sessions of [null, []]) {
      setup(sessions, [{ id: "t", title: "Fix login" }]);
      // oxlint-disable-next-line no-await-in-loop -- each state starts after the last one is checked
      await sendToAgent([`${ROOT}/b.md`]);
      expect(message("t")).toBe("@b.md");
      expect(useContextMenuStore.getState().menu).toBeNull();
    }
    expect(type).not.toHaveBeenCalled();
  });

  it("asks with several targets, the one used last first", async () => {
    // Sessions no other test has sent to.
    setup(
      [
        { ...claude, key: "a" },
        { ...codex, key: "b" },
      ],
      [{ id: "t", title: "Fix login", provider: "codex" }],
    );
    await sendToAgent([`${ROOT}/b.md`]);
    expect(labels()).toEqual(["Fix login", "Claude Code — Local", "Codex — Local (2)"]);
    expect(type).not.toHaveBeenCalled();
    await choose("Codex — Local (2)");
    expect(type).toHaveBeenCalledExactlyOnceWith({ ...codex, key: "b" }, "@b.md ");
    expect(message("t")).toBe("");

    await sendToAgent([`${ROOT}/b.md`]);
    expect(labels()).toEqual(["Codex — Local (2)", "Fix login", "Claude Code — Local"]);
    await choose("Fix login");
    expect(message("t")).toBe("@b.md");
    expect(type).toHaveBeenCalledTimes(1);

    await sendToAgent([`${ROOT}/b.md`]);
    expect(labels()[0]).toBe("Fix login");
  });

  it("archived tasks are no target", async () => {
    setup([claude], [{ id: "t", title: "Old", status: "archived" }]);
    await sendToAgent([`${ROOT}/b.md`]);
    expect(type).toHaveBeenCalledOnce();
  });

  it("says so when the agent has exited, or the name cannot be typed", async () => {
    setup([claude]);
    type.mockResolvedValueOnce(false);
    await sendToAgent([`${ROOT}/b.md`]);
    expect(mocks.notify).toHaveBeenLastCalledWith({
      level: "warning",
      title: "Claude Code is no longer running in this terminal",
    });
    type.mockRejectedValueOnce(new Error("bad name"));
    await sendToAgent([`${ROOT}/a\nb`]);
    expect(mocks.notify).toHaveBeenLastCalledWith({
      level: "error",
      title: "Cannot send to Claude Code",
      body: "bad name",
    });
  });
});

describe("terminalReference", () => {
  const lines = { from: 2, to: 5 };
  const ref = (path: string, agent = "claude", cwd = ROOT) =>
    terminalReference({ path, lines }, { ...claude, agent, cwd });

  it("is relative to the agent's directory, absolute outside it", () => {
    expect(ref(`${ROOT}/src/a.ts`, "claude", `${ROOT}/src`)).toBe("@a.ts#L2-5");
    expect(ref(`${ROOT}/b.ts`, "claude", `${ROOT}/src`)).toBe("@/w/app/b.ts#L2-5");
    expect(ref("C:\\w\\app\\src\\a.ts", "claude", "C:\\w\\app")).toBe("@src/a.ts#L2-5");
  });

  it("keeps a path with spaces in one piece, as each agent reads it", () => {
    expect(ref(`${ROOT}/my file.ts`)).toBe('@"my file.ts#L2-5"');
    expect(ref(`${ROOT}/my file, (1).ts`, "gemini")).toBe("@my\\ file\\,\\ \\(1\\).ts#L2-5");
    usePlatform.setState({ os: "windows" });
    expect(ref(`${ROOT}/my file.ts`, "gemini")).toBe('@"my file.ts#L2-5"');
    expect(() => ref(`${ROOT}/a "b".ts`)).toThrow("double quotes");
  });
});
