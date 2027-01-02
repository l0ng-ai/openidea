import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { AgentProvider, AgentSubagentSummary, AgentTask, SessionHistory } from "@/bindings";
import * as actions from "@/platform/actions";
import { registerActions } from "@/platform/actions";
import { commands } from "@/platform/ipc";
import { useConversationJump } from "./historySearch";
import { getContext, setContext } from "@/platform/context";
import { EDITOR_TAB_MIME, type EditorInput } from "@/workbench/contributions";
import { ask, confirm, showError } from "@/workbench/messages";
import { promptInput } from "@/workbench/inputDialogs";
import { ContextMenuHost, dragSession, hideContextMenu } from "@/ui";
import { AgentsHeaderActions, AgentsView } from "./AgentsView";
import { GROUP_DRAG, REGISTRY_PAGE, SESSION_KIND, TASK_DRAG, subagentKey } from "./model";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { archiveTask, unarchiveTask, deleteTask, dockTask, openTask, useAgents } from "./store";
import { taskActions, taskMenu, useAgentsHeaderMenu } from "./taskActions";
import { loadTaskListOptions, useTaskListOptions } from "./taskListOptions";
import { sortTasksBy } from "./storeOrganize";
import { EMPTY_AUTOMATION_SNAPSHOT, useAutomations } from "./automationsModel";
import styles from "./Agents.module.css";

const editor = vi.hoisted(() => ({
  active: undefined as EditorInput | undefined,
  listener: undefined as ((input: EditorInput) => void) | undefined,
  tabInput: undefined as ((paneId: string, tabId: string) => EditorInput | null) | undefined,
}));

const opened = vi.hoisted(() => ({
  inputs: [] as EditorInput[],
  notices: [] as { level: string; title: string; body?: string }[],
}));

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({
    openTabs: () => [],
    openInput: async (input: EditorInput) => {
      opened.inputs.push(input);
    },
  }),
  notifications: () => ({
    notify: (notice: { level: string; title: string; body?: string }) => opened.notices.push(notice),
    expire: () => {},
  }),
  maybeEditorService: () => ({
    activeInput: () => editor.active,
    onActiveInputChange: (listener: typeof editor.listener) => {
      editor.listener = listener;
      return () => {
        editor.listener = undefined;
      };
    },
    tabInput: editor.tabInput,
  }),
}));

vi.mock("./store", async (original) => ({
  ...(await original<typeof import("./store")>()),
  openTask: vi.fn((id: string) => editor.listener?.({ kind: "agent-session", key: id, data: { task: id } })),
  archiveTask: vi.fn(async () => {}),
  unarchiveTask: vi.fn(async () => {}),
  deleteTask: vi.fn(async () => ({ history: { kind: "notApplicable" as const } })),
  dockTask: vi.fn(),
  setSessionLocation: vi.fn(),
}));

vi.mock("./SessionEditor", () => ({ SessionEditor: () => <div data-testid="docked-session" /> }));

vi.mock("@/workbench/messages", () => ({
  confirm: vi.fn(async () => true),
  ask: vi.fn(async () => ({ button: "ok", checked: false })),
  showError: vi.fn(async () => {}),
}));

vi.mock("@/workbench/inputDialogs", () => ({ promptInput: vi.fn(async () => null) }));

function task(
  id: string,
  status: AgentTask["status"] = "ready",
  isolation: AgentTask["isolation"] = "local",
): AgentTask {
  return {
    id,
    title: id,
    status,
    isolation,
    provider: "codex",
    model: null,
    cwd: "/project",
    branch: null,
    base: null,
    baseCommit: null,
    error: null,
    createdMs: 0,
    updatedMs: 0,
    config: [],
    commands: [],
    usage: null,
    queue: [],
  };
}

const provider = (id: string, sessionHistory: SessionHistory): AgentProvider => ({
  id,
  name: id,
  command: id,
  installed: true,
  config: [],
  source: { kind: "builtin" },
  program: id,
  args: [],
  defaultProgram: id,
  defaultArgs: [],
  loginHint: null,
  commandOverridden: false,
  commandEditable: true,
  commandReadOnlyReason: null,
  env: {},
  commands: [],
  sessionHistory,
});

const row = (id: string) =>
  within(screen.getByRole("tree", { name: "Agent tasks" }))
    .getByText(id)
    .closest('[role="treeitem"]')!;
const select = (id: string, modifiers: MouseEventInit = {}) => {
  const el = row(id);
  fireEvent.mouseDown(el, { button: 0, ...modifiers });
  fireEvent.click(el, { button: 0, ...modifiers });
};
const selectedTasks = () =>
  screen
    .queryAllByRole("treeitem", { selected: true })
    .filter((item) => item.getAttribute("aria-level") === "2")
    .map((item) => item.querySelector("[title]")?.getAttribute("title"));
const context = (id: string) => {
  fireEvent.mouseDown(row(id), { button: 2 });
  fireEvent.contextMenu(row(id));
};
const treeRows = () => screen.getAllByRole("treeitem").map((item) => item.textContent ?? "");
// jsdom has no elementFromPoint; the drop target is found through it.
const pointAt = (el: Element) => {
  const original = document.elementFromPoint;
  document.elementFromPoint = () => el;
  return () => {
    document.elementFromPoint = original;
  };
};

let dispose: () => void;
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useTaskListOptions.setState({ groupByProject: false, sortBy: "created" });
  vi.spyOn(actions, "executeAction");
  editor.active = undefined;
  editor.tabInput = undefined;
  opened.inputs = [];
  opened.notices = [];
  vi.mocked(ask).mockResolvedValue({ button: "ok", checked: false });
  useAgents.setState({
    loaded: true,
    error: null,
    tasks: new Map([task("one"), task("two"), task("three"), task("four")].map((t) => [t.id, t])),
    organize: { groups: [], groupOf: {}, pinned: [] },
    organizeRoot: null,
    docked: null,
    dockedTabs: [],
    homeOpen: false,
    sessionLocation: "editor",
  });
  dispose = registerActions([...taskActions, { id: "agents.newTask", title: "New Agent Task", run: vi.fn() }]);
});
afterEach(() => {
  dispose();
  hideContextMenu();
  vi.restoreAllMocks();
});

function setup() {
  render(
    <>
      <AgentsHeaderActions />
      <AgentsView />
      <ContextMenuHost />
    </>,
  );
}

it("removes the redundant Automations header button and opens Agent Settings from the gear", () => {
  const settings = vi.fn();
  const unregister = registerActions([{ id: "file.settings", title: "Settings…", run: settings }]);
  vi.spyOn(actions, "executeActionFrom");
  try {
    const { container } = render(<AgentsHeaderActions />);
    expect(container.querySelectorAll("button")).toHaveLength(2);
    const gear = screen.getByRole("button", { name: "Agent Settings" });
    expect(gear).toHaveAttribute("data-tooltip", "Agent Settings");
    fireEvent.click(gear);
    expect(actions.executeActionFrom).toHaveBeenCalledWith("toolbar", "file.settings", REGISTRY_PAGE);
  } finally {
    unregister();
  }
});

describe("Agents selection", () => {
  it.each([SESSION_KIND, "file"])("right-clicking a task keeps the current %s view open", (kind) => {
    editor.active = { kind, key: "current", data: { task: "one" } };
    setup();
    context("two");
    expect(screen.getByRole("menuitem", { name: "Rename…" })).toBeTruthy();
    expect(selectedTasks()).toEqual(["two"]);
    expect(openTask).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(openTask).not.toHaveBeenCalled();
  });

  it("preserves a multi-selection when opening its context menu without activating a task", () => {
    setup();
    select("one");
    select("three", { shiftKey: true });
    vi.mocked(openTask).mockClear();
    context("two");
    expect(selectedTasks()).toEqual(["one", "two", "three"]);
    expect(screen.getByRole("menuitem", { name: /^Delete \(3\)…/ })).toBeTruthy();
    expect(openTask).not.toHaveBeenCalled();
  });

  it("treats macOS Control-click as a context menu without opening the task", () => {
    const os = usePlatform.getState().os;
    usePlatform.setState({ os: "macos" });
    try {
      setup();
      fireEvent.mouseDown(row("two"), { button: 0, ctrlKey: true });
      fireEvent.contextMenu(row("two"), { button: 0, ctrlKey: true });
      expect(screen.getByRole("menuitem", { name: "Rename…" })).toBeTruthy();
      expect(openTask).not.toHaveBeenCalled();
    } finally {
      usePlatform.setState({ os });
    }
  });

  it("extends and shrinks a range without opening its lead or losing selection to an editor echo", () => {
    setup();
    select("one");
    select("three", { shiftKey: true });
    expect(selectedTasks()).toEqual(["one", "two", "three"]);
    expect(openTask).toHaveBeenCalledTimes(1);
    act(() => editor.listener?.({ kind: SESSION_KIND, key: "one", data: { task: "one" } }));
    expect(selectedTasks()).toEqual(["one", "two", "three"]);
    select("two", { shiftKey: true });
    expect(selectedTasks()).toEqual(["one", "two"]);
    select("four");
    expect(selectedTasks()).toEqual(["four"]);
  });

  it("keeps the initial active task as the anchor for repeated keyboard extension", () => {
    editor.active = { kind: SESSION_KIND, key: "one", data: { task: "one" } };
    setup();
    const tree = screen.getByRole("tree");
    fireEvent.keyDown(tree, { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(tree, { key: "ArrowDown", shiftKey: true });
    expect(selectedTasks()).toEqual(["one", "two", "three"]);
    expect(openTask).not.toHaveBeenCalled();
  });

  it.each([
    { os: "macos", modifier: "metaKey" },
    { os: "windows", modifier: "ctrlKey" },
    { os: "linux", modifier: "ctrlKey" },
  ])("toggles individual tasks with $modifier on $os", ({ os, modifier }) => {
    const previousOs = usePlatform.getState().os;
    usePlatform.setState({ os });
    try {
      setup();
      select("one");
      select("three", { [modifier]: true });
      expect(selectedTasks()).toEqual(["one", "three"]);
      select("three", { [modifier]: true });
      expect(selectedTasks()).toEqual(["one"]);
      expect(openTask).toHaveBeenCalledTimes(1);
    } finally {
      usePlatform.setState({ os: previousOs });
    }
  });
});

describe("Agents docked view", () => {
  it("switches and closes conversation tabs without opening files or removing tasks", () => {
    useAgents.setState({ sessionLocation: "toolWindow", docked: "one", dockedTabs: ["one", "two"] });
    setup();
    const tabs = within(screen.getByRole("tablist", { name: "Agent sessions" }));
    const one = tabs.getByRole("tab", { name: "one" });
    const two = tabs.getByRole("tab", { name: "two" });
    expect(one).toHaveAttribute("aria-selected", "true");
    fireEvent.click(two);
    expect(two).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByTestId("docked-session")).toHaveLength(1);
    fireEvent.keyDown(two, { key: "ArrowLeft" });
    expect(one).toHaveFocus();
    fireEvent.keyDown(one, { key: "Delete" });
    expect(two).toHaveFocus();
    expect(two).toHaveAttribute("aria-selected", "true");
    expect(one).not.toBeInTheDocument();
    expect(openTask).not.toHaveBeenCalled();
    fireEvent.click(tabs.getByRole("button", { name: "Close Tab" }));
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(row("one")).toBeVisible();
    expect(row("two")).toBeVisible();
    expect(deleteTask).not.toHaveBeenCalled();
    expect(archiveTask).not.toHaveBeenCalled();
  });

  it("keeps New Task and history after the tabs and updates tab titles in place", () => {
    useAgents.setState({ sessionLocation: "toolWindow", docked: "one", dockedTabs: ["one"] });
    setup();
    const tab = screen.getByRole("tab", { name: "one" });
    const history = screen.getByRole("button", { name: "Agent sessions" });
    expect(history).toHaveAttribute("data-tooltip", "Agent Session History");
    const create = screen.getByRole("button", { name: "New Agent Task" });
    expect(tab.compareDocumentPosition(create) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(create.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => useAgents.setState({ tasks: new Map([["one", { ...task("one"), title: "Debug" }]]) }));
    expect(screen.getByRole("tab", { name: "Debug" })).toBe(tab);
  });

  it("opens session history on demand and closes it after switching tasks", () => {
    useAgents.setState({ docked: "one" });
    setup();
    expect(screen.getByTestId("docked-session")).toBeTruthy();
    expect(openTask).not.toHaveBeenCalled();
    expect(screen.queryByRole("tree", { name: "Agent tasks" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    fireEvent.click(within(screen.getByRole("tree", { name: "Agent tasks" })).getByText("two"));
    expect(screen.queryByRole("dialog", { name: "Agent sessions" })).toBeNull();
    expect(actions.executeAction).toHaveBeenCalledWith("agents.openTask", "two");
    expect(openTask).toHaveBeenCalledWith("two");
  });

  it("lets keyboard users browse history before confirming a session", () => {
    useAgents.setState({ docked: "one" });
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    const tree = screen.getByRole("tree", { name: "Agent tasks" });
    fireEvent.keyDown(tree, { key: "ArrowDown" });
    expect(screen.getByRole("dialog", { name: "Agent sessions" })).toBeTruthy();
    expect(openTask).not.toHaveBeenCalled();
    fireEvent.keyDown(tree, { key: "Enter" });
    expect(openTask).toHaveBeenCalledWith("two");
    expect(screen.queryByRole("dialog", { name: "Agent sessions" })).toBeNull();
  });

  it("includes the current session in history and keeps the conversation mounted", () => {
    useAgents.setState({ docked: "one" });
    setup();
    const session = screen.getByTestId("docked-session");
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    const tree = within(screen.getByRole("tree", { name: "Agent tasks" }));
    expect(tree.getByText("one")).toBeTruthy();
    expect(tree.getByText("two")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tree", { name: "Agent tasks" })).toBeNull();
    expect(screen.getByTestId("docked-session")).toBe(session);
  });

  it("stops being the focused task list when a docked conversation takes its place", () => {
    setup();
    screen.getByRole("tree", { name: "Agent tasks" }).focus();
    expect(getContext().agentTaskListFocus).toBe(true);
    act(() => useAgents.setState({ docked: "one" }));
    expect(screen.queryByRole("tree", { name: "Agent tasks" })).toBeNull();
    expect(getContext().agentTaskListFocus).toBe(false);
  });

  it("stops being the focused task list when picking a session closes the history", () => {
    useAgents.setState({ docked: "one" });
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    const tree = screen.getByRole("tree", { name: "Agent tasks" });
    tree.focus();
    expect(getContext().agentTaskListFocus).toBe(true);
    fireEvent.click(within(tree).getByText("two"));
    expect(screen.queryByRole("dialog", { name: "Agent sessions" })).toBeNull();
    expect(getContext().agentTaskListFocus).toBe(false);
  });

  it.each([
    ["row button", () => within(row("two") as HTMLElement).getByRole("button", { name: "Archive" }), ["one"]],
    ["search field", () => screen.getByLabelText("Search tasks"), []],
  ])(
    "stops being the focused task list when its focused %s is removed and focus moves on",
    (_, focused, left: string[]) => {
      const { container } = render(<button type="button">Elsewhere</button>);
      setup();
      const element = focused();
      act(() => element.focus());
      expect(getContext().agentTaskListFocus).toBe(true);
      act(() => useAgents.setState({ tasks: new Map(left.map((id) => [id, task(id)])) }));
      expect(element).not.toBeInTheDocument();
      act(() => container.querySelector("button")!.focus());
      expect(getContext().agentTaskListFocus).toBe(false);
    },
  );

  it("gives the whole tool window to the conversation when the docked task is the only one", () => {
    useAgents.setState({ tasks: new Map([task("one")].map((t) => [t.id, t])), docked: "one" });
    setup();
    expect(screen.queryByRole("tree", { name: "Agent tasks" })).toBeNull();
    expect(screen.getByTestId("docked-session")).toBeTruthy();
  });

  it("offers placement in the Agents options menu, checked by the current one", () => {
    useAgents.setState({ sessionLocation: "toolWindow" });
    const { result } = renderHook(() => useAgentsHeaderMenu());
    expect(result.current).toEqual([
      { kind: "action", action: "agents.useToolWindow", icon: "", checked: true },
      { kind: "action", action: "agents.useEditor", icon: "", checked: false },
      { kind: "separator" },
      { kind: "action", action: "agents.automations", label: "Automations…", icon: "clock" },
      { kind: "action", action: "agents.openObservability", label: "Observability…", icon: "toolwindow-profiler" },
      {
        kind: "item",
        id: "automated-runs-filter",
        label: "Automated Runs",
        submenu: [
          {
            kind: "action",
            action: "agents.automatedRunsAttention",
            label: "Latest & Active",
            icon: "",
            checked: true,
          },
          {
            kind: "action",
            action: "agents.automatedRunsAll",
            label: "Show All",
            icon: "",
            checked: false,
          },
          {
            kind: "action",
            action: "agents.automatedRunsHidden",
            label: "Hide All",
            icon: "",
            checked: false,
          },
        ],
      },
      {
        kind: "item",
        id: "sort-tasks",
        label: "Sort By",
        submenu: [
          {
            kind: "action",
            action: "agents.sortByCreated",
            label: "Created",
            icon: "",
            checked: true,
          },
          {
            kind: "action",
            action: "agents.sortByUpdated",
            label: "Updated",
            icon: "",
            checked: false,
          },
        ],
      },
      { kind: "separator" },
      { kind: "action", action: "agents.newTaskGroup", label: "New Group…", icon: "plus" },
      { kind: "action", action: "agents.importSessions", icon: "download" },
    ]);
  });

  it("lists Import Sessions in Find Action", () => {
    const action = taskActions.find((a) => a.id === "agents.importSessions");
    expect(action?.title).toBe("Import Sessions…");
    expect(action?.hidden).toBeFalsy();
    expect(action?.when).toBe("projectOpen");
    act(() => void action?.run({} as never));
    expect(useAgents.getState().importOpen).toBe(true);
    act(() => useAgents.setState({ importOpen: false }));
  });

  it("opens tabs as usual without a docked conversation", () => {
    setup();
    expect(screen.queryByRole("button", { name: "Open in Editor" })).toBeNull();
    select("two");
    expect(openTask).toHaveBeenCalledWith("two", { focus: false });
    expect(dockTask).not.toHaveBeenCalled();
  });

  it("keeps focus in the list when a click opens a task, so Delete deletes that task", async () => {
    setup();
    const tree = screen.getByRole("tree", { name: "Agent tasks" });
    tree.focus();
    select("two");
    expect(openTask).toHaveBeenCalledWith("two", { focus: false });
    // The shortcut runs the action without an argument: it takes the list's selection.
    await taskActions.find((a) => a.id === "agents.deleteTasks")!.run({ ctx: {}, arg: undefined });
    await waitFor(() => expect(deleteTask).toHaveBeenCalledExactlyOnceWith("two", false, false));
  });
});

describe("Agents bulk actions", () => {
  it("deletes the right-clicked selection after one confirmation, excluding group headers", async () => {
    const tasks = [task("one", "running"), task("two"), task("three")];
    useAgents.setState({ tasks: new Map(tasks.map((t) => [t.id, t])) });
    setup();
    select("one");
    select("three", { shiftKey: true });
    context("two");
    fireEvent.click(screen.getByRole("menuitem", { name: /^Delete \(3\)…/ }));
    await waitFor(() => expect(deleteTask).toHaveBeenCalledTimes(3));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ title: "Delete Agent Tasks" }));
    expect(vi.mocked(deleteTask).mock.calls).toEqual([
      ["one", false, false],
      ["two", false, false],
      ["three", false, false],
    ]);
  });

  it("right-clicking outside the selection targets only that task", async () => {
    setup();
    select("one");
    select("two", { shiftKey: true });
    context("four");
    fireEvent.click(screen.getByRole("menuitem", { name: /^Delete…/ }));
    await waitFor(() => expect(deleteTask).toHaveBeenCalledExactlyOnceWith("four", false, false));
  });

  it("archives only eligible tasks in a mixed selection", async () => {
    const tasks = [task("one", "running"), task("two"), task("three", "archived")];
    useAgents.setState({ tasks: new Map(tasks.map((t) => [t.id, t])) });
    setup();
    fireEvent.doubleClick(screen.getByText("Archived"));
    select("one");
    select("three", { shiftKey: true });
    context("two");
    fireEvent.click(screen.getByRole("menuitem", { name: /^Archive \(1\)/ }));
    await waitFor(() => expect(archiveTask).toHaveBeenCalledExactlyOnceWith("two"));
  });

  const inGroup = (tasks: AgentTask[], pinned: string[] = []) => {
    const groupOf = Object.fromEntries(tasks.map((t) => [t.id, "g1"]));
    useAgents.setState({
      tasks: new Map(tasks.map((t) => [t.id, t])),
      organize: { groups: [{ id: "g1", name: "Release" }], groupOf, pinned },
    });
  };
  const groupContext = () => fireEvent.contextMenu(row("Release"));

  it("archives the tasks a group counts, leaving running, pinned and searched-out ones", async () => {
    inGroup([task("one", "running"), task("two"), task("three", "archived"), task("four"), task("five")], ["four"]);
    setup();
    fireEvent.change(screen.getByRole("textbox", { name: "Search tasks" }), { target: { value: "t" } });
    groupContext();
    fireEvent.click(screen.getByRole("menuitem", { name: /^Archive/ }));
    await waitFor(() => expect(archiveTask).toHaveBeenCalledExactlyOnceWith("two"));
  });

  it("disables Archive for a group with nothing to archive", () => {
    inGroup([task("one", "archived")]);
    setup();
    groupContext();
    expect(screen.getByRole("menuitem", { name: /^Archive/ }).getAttribute("aria-disabled")).toBe("true");
  });

  it("starts a New Task from a collapsed group and opens the group, from the keyboard", async () => {
    inGroup([task("one")]);
    const newTask = vi.fn();
    const disposeNewTask = registerActions([{ id: "agents.newTask", title: "New Agent Task", run: newTask }]);
    setup();
    fireEvent.mouseDown(row("Release"), { button: 0 });
    fireEvent.doubleClick(screen.getByText("Release"));
    const tree = screen.getByRole("tree", { name: "Agent tasks" });
    expect(row("Release").getAttribute("aria-expanded")).toBe("false");
    fireEvent.keyDown(tree, { key: "ContextMenu" });
    fireEvent.click(screen.getByRole("menuitem", { name: "New Task" }));
    await waitFor(() => expect(newTask).toHaveBeenCalledWith(expect.objectContaining({ arg: { group: "g1" } })));
    expect(row("Release").getAttribute("aria-expanded")).toBe("true");
    disposeNewTask();
  });

  it("leaves Shift+F10 in the search field to the field", () => {
    setup();
    select("one");
    const search = screen.getByRole("textbox", { name: "Search tasks" });
    expect(fireEvent.keyDown(search, { key: "F10", shiftKey: true })).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("unarchives only archived tasks in a mixed selection", async () => {
    const tasks = [task("one"), task("two", "archived"), task("three", "archived")];
    useAgents.setState({ tasks: new Map(tasks.map((t) => [t.id, t])) });
    setup();
    fireEvent.doubleClick(screen.getByText("Archived"));
    select("one");
    select("three", { shiftKey: true });
    context("two");
    fireEvent.click(screen.getByRole("menuitem", { name: "Unarchive (2)" }));
    await waitFor(() => expect(unarchiveTask).toHaveBeenCalledTimes(2));
    expect(vi.mocked(unarchiveTask).mock.calls).toEqual([["two"], ["three"]]);
  });

  it("cancels the whole batch", async () => {
    vi.mocked(ask).mockResolvedValue({ button: "cancel", checked: false });
    await taskActions.find((action) => action.id === "agents.deleteTasks")!.run({ ctx: {}, arg: ["one", "two"] });
    expect(deleteTask).not.toHaveBeenCalled();
  });

  it("keeps the worktree checkbox and starts the session records unticked", async () => {
    const tasks = [task("one"), task("two", "ready", "worktree")];
    useAgents.setState({ tasks: new Map(tasks.map((t) => [t.id, t])), providers: [provider("codex", "files")] });
    vi.mocked(ask).mockImplementation(async (request) => {
      const shown = render(<>{request.body}</>);
      expect(request.checkbox).toBe("Also remove their worktree folders");
      expect(request.checked).toBe(true);
      expect(screen.getByText(/branches and files outside worktrees are kept/)).toBeTruthy();
      expect(
        screen.getByRole("checkbox", { name: "Also move the agents' own session records to the Trash" }),
      ).not.toBeChecked();
      shown.unmount();
      return { button: "ok", checked: true };
    });
    await taskActions.find((action) => action.id === "agents.deleteTasks")!.run({ ctx: {}, arg: ["one", "two"] });
    expect(vi.mocked(deleteTask).mock.calls).toEqual([
      ["one", false, false],
      ["two", true, false],
    ]);
  });

  it("removes the session records when the box is ticked", async () => {
    useAgents.setState({ providers: [provider("codex", "files")] });
    vi.mocked(ask).mockImplementation(async (request) => {
      const shown = render(<>{request.body}</>);
      fireEvent.click(screen.getByRole("checkbox", { name: "Also move the agents' own session records to the Trash" }));
      shown.unmount();
      return { button: "ok", checked: false };
    });
    await taskActions.find((action) => action.id === "agents.deleteTasks")!.run({ ctx: {}, arg: ["one", "two"] });
    expect(vi.mocked(deleteTask).mock.calls).toEqual([
      ["one", false, true],
      ["two", false, true],
    ]);
  });

  it("keeps the worktree when its box is cleared", async () => {
    useAgents.setState({
      tasks: new Map([["one", { ...task("one", "ready", "worktree"), branch: "feat/x" }]]),
      providers: [provider("codex", "none")],
    });
    vi.mocked(ask).mockImplementation(async (request) => {
      const shown = render(<>{request.body}</>);
      expect(screen.getByText("Delete “one”? Its branch feat/x is kept.")).toBeTruthy();
      expect(request.checkbox).toBe("Also remove its worktree folder");
      expect(request.checked).toBe(true);
      shown.unmount();
      return { button: "ok", checked: false };
    });
    await taskActions.find((action) => action.id === "agents.deleteTasks")!.run({ ctx: {}, arg: ["one"] });
    expect(deleteTask).toHaveBeenCalledExactlyOnceWith("one", false, false);
  });

  it("says an agent with no trash deletes them for good, and how many subagent sessions that covers", async () => {
    useAgents.setState({
      tasks: new Map([
        [
          "one",
          {
            ...task("one"),
            subagents: [subagent("c1", { title: "Explore" }), subagent("c2", { parent: "c1" })],
          },
        ],
      ]),
      providers: [provider("codex", "protocol")],
    });
    vi.mocked(ask).mockImplementation(async (request) => {
      const shown = render(<>{request.body}</>);
      const box = screen.getByRole("checkbox", { name: "Also delete the agent's own session record, permanently" });
      // Unticked it says nothing about history: nothing of it goes.
      expect(box).not.toBeChecked();
      expect(screen.queryByText(/keeps no trash/)).toBeNull();
      fireEvent.click(box);
      expect(
        screen.getByText("This agent keeps no trash of its sessions, so deleting them cannot be undone."),
      ).toBeTruthy();
      expect(screen.getByText("It includes the session records of 2 subagent sessions.")).toBeTruthy();
      shown.unmount();
      return { button: "ok", checked: false };
    });
    await taskActions.find((action) => action.id === "agents.deleteTasks")!.run({ ctx: {}, arg: ["one"] });
    // Ticked in the dialog: the task's session and both subagents' go.
    expect(deleteTask).toHaveBeenCalledExactlyOnceWith("one", false, true);
  });

  it("says a selection with a protocol agent says it is permanent for all of them", async () => {
    useAgents.setState({ providers: [provider("codex", "protocol")] });
    vi.mocked(ask).mockImplementation(async (request) => {
      const shown = render(<>{request.body}</>);
      fireEvent.click(
        screen.getByRole("checkbox", { name: "Also delete the agents' own session records, permanently" }),
      );
      expect(
        screen.getByText("The agents that keep no trash delete their sessions permanently, and it cannot be undone."),
      ).toBeTruthy();
      // No subagent anywhere: no count to mention.
      expect(screen.queryByText(/It includes the session record/)).toBeNull();
      shown.unmount();
      return { button: "ok", checked: false };
    });
    await taskActions.find((action) => action.id === "agents.deleteTasks")!.run({ ctx: {}, arg: ["one", "two"] });
  });

  it("mentions that a recorded agent's Trash covers its subagents", async () => {
    useAgents.setState({
      tasks: new Map([
        [
          "one",
          {
            ...task("one"),
            subagents: [subagent("c1", { title: "Explore" })],
          },
        ],
      ]),
      providers: [provider("codex", "files")],
    });
    vi.mocked(ask).mockImplementation(async (request) => {
      const shown = render(<>{request.body}</>);
      fireEvent.click(screen.getByRole("checkbox", { name: "Also move the agent's own session record to the Trash" }));
      expect(screen.queryByText(/keeps no trash/)).toBeNull();
      expect(screen.getByText("It includes the session record of 1 subagent session.")).toBeTruthy();
      shown.unmount();
      return { button: "ok", checked: false };
    });
    await taskActions.find((action) => action.id === "agents.deleteTasks")!.run({ ctx: {}, arg: ["one"] });
  });

  it("skips the question when the setting already says what to do", async () => {
    const settings = useProject.getState().settings;
    try {
      for (const [policy, deleteSession] of [
        ["record", false],
        ["recordAndHistory", true],
      ] as const) {
        vi.mocked(deleteTask).mockClear();
        useProject.setState({
          settings: { ...settings, agents: { ...settings?.agents, deleteAgentSessions: policy } } as never,
        });
        useAgents.setState({ providers: [provider("codex", "files")] });
        // oxlint-disable-next-line no-await-in-loop -- each policy's pass follows the settings the last one restored
        await taskActions.find((action) => action.id === "agents.deleteTasks")!.run({ ctx: {}, arg: ["one", "two"] });
        expect(vi.mocked(ask)).not.toHaveBeenCalled();
        expect(vi.mocked(deleteTask).mock.calls).toEqual([
          ["one", false, deleteSession],
          ["two", false, deleteSession],
        ]);
      }
    } finally {
      useProject.setState({ settings });
    }
  });

  it("deletes tasks on a host of an earlier version, which answers without an outcome", async () => {
    vi.mocked(deleteTask).mockResolvedValue(null as never);
    await taskActions.find((action) => action.id === "agents.deleteTasks")!.run({ ctx: {}, arg: ["one", "two"] });
    expect(vi.mocked(deleteTask)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(showError)).not.toHaveBeenCalled();
    expect(opened.notices).toEqual([]);
  });

  it("tells once which session records the agents kept, and why", async () => {
    vi.mocked(deleteTask).mockResolvedValue({ history: { kind: "left", reason: "the agent refused", sessions: 2 } });
    await taskActions.find((action) => action.id === "agents.deleteTasks")!.run({ ctx: {}, arg: ["one", "two"] });
    expect(opened.notices).toEqual([
      {
        level: "warning",
        title: "Some session records were kept",
        body: "one: 2 session records were kept — the agent refused\ntwo: 2 session records were kept — the agent refused",
      },
    ]);
  });

  it("continues after an error and reports the failed task", async () => {
    vi.mocked(deleteTask).mockRejectedValueOnce(new Error("Cannot remove worktree"));
    await taskActions.find((action) => action.id === "agents.deleteTasks")!.run({ ctx: {}, arg: ["one", "two"] });
    expect(deleteTask).toHaveBeenCalledTimes(2);
    expect(showError).toHaveBeenCalledWith("Cannot delete agent tasks", "one: Cannot remove worktree");
  });
});

describe("Agents task menu", () => {
  it.each([null, "one"])("keeps placement out of session menus (docked: %s)", (docked) => {
    useAgents.setState({ docked });
    const menu = taskMenu([useAgents.getState().tasks.get("one")!]);
    expect(menu).not.toContainEqual(expect.objectContaining({ action: "agents.dockTask" }));
    expect(menu).not.toContainEqual(expect.objectContaining({ action: "agents.undockTask" }));
    // A click opens the task: the menu doesn't repeat it.
    expect(menu).not.toContainEqual(expect.objectContaining({ action: "agents.openTask" }));
    expect(menu).toContainEqual(expect.objectContaining({ action: "agents.renameTask" }));
  });

  it("orders the single-task menu: pin, rename, copy session id, unread; fork, show changes, export, group; archive, archive below, delete", () => {
    const one = useAgents.getState().tasks.get("one")!;
    const two = useAgents.getState().tasks.get("two")!;
    const menu = taskMenu([{ ...one, capabilities: { fork: true } }], [two]);
    const names = menu.map((item) =>
      item.kind === "separator" ? "-" : "action" in item ? item.action : (item as { id?: string }).id,
    );
    expect(names).toEqual([
      "agents.pinTasks",
      "agents.renameTask",
      "agents.copySessionId",
      "agents.markTasksUnread",
      "-",
      "agents.forkTask",
      "changes:open",
      "agents.exportMarkdown",
      "move-to-group",
      "-",
      "agents.archiveTasks",
      "archive-below",
      "agents.deleteTasks",
    ]);
    expect(menu).not.toContainEqual(expect.objectContaining({ action: "terminal.openAt" }));
    expect(menu).not.toContainEqual(expect.objectContaining({ action: "agents.moveToNewWindow" }));
  });

  it("includes Delete… for non-archived tasks in the phone action sheet, matching desktop", () => {
    const ready = useAgents.getState().tasks.get("one")!;
    const running = { ...ready, id: "busy", status: "running" as const };
    const archived = { ...ready, id: "old", status: "archived" as const };
    const phoneActions = [{ id: "changes", label: "Show Changes", run: () => {} }];
    for (const current of [ready, running, archived]) {
      const menu = taskMenu([current], [], { phoneActions });
      expect(menu).toContainEqual(
        expect.objectContaining({ action: "agents.deleteTasks", label: "Delete…", arg: [current.id] }),
      );
    }
  });

  it("marks tasks unread, then offers to mark them read", async () => {
    await taskActions.find((action) => action.id === "agents.markTasksUnread")!.run({ ctx: {}, arg: ["one"] });
    expect(useAgents.getState().unread.has("one")).toBe(true);
    const menu = taskMenu([useAgents.getState().tasks.get("one")!]);
    expect(menu).toContainEqual(expect.objectContaining({ action: "agents.markTasksRead", label: "Mark as Read" }));
    await taskActions.find((action) => action.id === "agents.markTasksRead")!.run({ ctx: {}, arg: ["one"] });
    expect(useAgents.getState().unread.has("one")).toBe(false);
  });
});

describe("Agents drag & drop", () => {
  it("docks a session editor tab dropped on the tool window and highlights while it hovers", () => {
    editor.tabInput = (paneId, tabId) =>
      paneId === "p" && tabId === "t" ? { kind: SESSION_KIND, key: "agent:one", data: { task: "one" } } : null;
    setup();
    const view = document.querySelector(`.${styles.view}`)!;
    const restore = pointAt(view);
    try {
      const session = dragSession({ type: EDITOR_TAB_MIME, payload: JSON.stringify({ paneId: "p", tabId: "t" }) });
      act(() => session.move(10, 10));
      expect(view.className).toContain(styles.dropTarget);
      act(() => session.drop(10, 10));
      expect(actions.executeAction).toHaveBeenCalledWith("agents.dockTask", "one");
      expect(dockTask).toHaveBeenCalledWith("one");
      expect(view.className).not.toContain(styles.dropTarget);
    } finally {
      restore();
    }
  });

  it("ignores editor tab drags that are not agent sessions", () => {
    editor.tabInput = () => null;
    setup();
    const view = document.querySelector(`.${styles.view}`)!;
    const restore = pointAt(view);
    try {
      const session = dragSession({ type: EDITOR_TAB_MIME, payload: JSON.stringify({ paneId: "p", tabId: "t" }) });
      act(() => session.move(10, 10));
      expect(view.className).not.toContain(styles.dropTarget);
      act(() => session.drop(10, 10));
      expect(dockTask).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });
});

describe("Agents pinned and grouped tasks", () => {
  const frontend = { id: "g1", name: "Frontend" };

  it("pins a task above the groups, and unpins it from the same menu", async () => {
    setup();
    context("two");
    fireEvent.click(screen.getByRole("menuitem", { name: "Pin" }));
    await waitFor(() => expect(useAgents.getState().organize.pinned).toEqual(["two"]));
    const rows = treeRows();
    expect(rows[0]).toContain("Pinned");
    expect(rows[1]).toContain("two");
    // Pinned tasks are out of their status group.
    expect(rows.filter((text) => text.includes("two"))).toHaveLength(1);

    context("two");
    fireEvent.click(screen.getByRole("menuitem", { name: "Unpin" }));
    await waitFor(() => expect(useAgents.getState().organize.pinned).toEqual([]));
    expect(treeRows().some((text) => text.includes("Pinned"))).toBe(false);
  });

  it("archives from the row's hover button without selecting or opening the task", async () => {
    setup();
    select("one");
    vi.mocked(openTask).mockClear();
    const archive = within(row("two") as HTMLElement).getByRole("button", { name: "Archive" });
    fireEvent.mouseDown(archive, { button: 0 });
    fireEvent.click(archive);
    fireEvent.doubleClick(archive);
    await waitFor(() => expect(archiveTask).toHaveBeenCalledExactlyOnceWith("two"));
    expect(selectedTasks()).toEqual(["one"]);
    expect(openTask).not.toHaveBeenCalled();
  });

  it("filters every section by the search, archived ones included, and highlights the match", () => {
    const tasks = useAgents.getState().tasks;
    const rename = (id: string, title: string, status: AgentTask["status"] = "ready") =>
      tasks.set(id, { ...tasks.get(id)!, title, status });
    rename("one", "Fix the lexer");
    rename("two", "Refactor parser");
    rename("three", "Lexer cleanup", "archived");
    useAgents.setState({ tasks: new Map(tasks), organize: { groups: [frontend], groupOf: { two: "g1" }, pinned: [] } });
    setup();
    const field = screen.getByLabelText("Search tasks");
    fireEvent.change(field, { target: { value: "lxr" } });
    const rows = treeRows();
    expect(rows.some((text) => text.includes("Fix the lexer"))).toBe(true);
    // Archived is collapsed by default; a search looks inside it.
    expect(rows.some((text) => text.includes("Lexer cleanup"))).toBe(true);
    // The user group has no match: it goes.
    expect(rows.some((text) => text.includes("Frontend") || text.includes("Refactor parser"))).toBe(false);
    const lexer = screen.getAllByRole("treeitem").find((item) => item.textContent?.includes("Fix the lexer"))!;
    expect([...lexer.querySelectorAll("mark")].map((m) => m.textContent).join("")).toBe("lxr");

    fireEvent.change(field, { target: { value: "nothing like it" } });
    expect(screen.getByText("No matching tasks")).toBeInTheDocument();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(treeRows().some((text) => text.includes("Frontend"))).toBe(true);
  });

  it("shows a user group above the status groups, without its tasks in them too", () => {
    useAgents.setState({ organize: { groups: [frontend], groupOf: { two: "g1" }, pinned: [] } });
    setup();
    const rows = treeRows();
    expect(rows[0]).toContain("Frontend");
    expect(rows[1]).toContain("two");
    expect(rows.filter((text) => text.includes("two"))).toHaveLength(1);
    // The others stay under their status group.
    expect(rows.some((text) => text.includes("one"))).toBe(true);
  });

  it("offers the groups, a new one and a way out in the Group submenu", () => {
    useAgents.setState({ organize: { groups: [frontend], groupOf: { two: "g1" }, pinned: [] } });
    const menu = taskMenu([useAgents.getState().tasks.get("two")!]);
    const move = menu.find((item) => "label" in item && item.label === "Group");
    expect(move).toBeDefined();
    const submenu = (move as { submenu: { label?: string; checked?: boolean }[] }).submenu;
    expect(submenu.map((item) => item.label ?? "separator")).toEqual([
      "Frontend",
      "separator",
      "New Group…",
      "No Group",
    ]);
    expect(submenu[0]).toMatchObject({ checked: true });
  });

  it("moves a pinned task into a group, out of the pinned section", () => {
    useAgents.setState({ organize: { groups: [frontend], groupOf: {}, pinned: ["two"] } });
    const menu = taskMenu([useAgents.getState().tasks.get("two")!]);
    const move = menu.find((item) => "label" in item && item.label === "Group") as {
      submenu: { label?: string; run?: () => void }[];
    };
    act(() => move.submenu.find((item) => item.label === "Frontend")!.run!());
    expect(useAgents.getState().organize.groupOf.two).toBe("g1");
    expect(useAgents.getState().organize.pinned).toEqual([]);
  });

  it("creates a group with the selected tasks", async () => {
    vi.mocked(promptInput).mockResolvedValueOnce("Docs");
    await taskActions.find((action) => action.id === "agents.newTaskGroup")!.run({ ctx: {}, arg: ["two"] });
    const { organize } = useAgents.getState();
    expect(organize.groups.map((group) => group.name)).toEqual(["Docs"]);
    expect(organize.groupOf.two).toBe(organize.groups[0]!.id);
    expect(promptInput).toHaveBeenCalledWith(expect.objectContaining({ title: "New Group" }));
  });

  it("unpins a pinned task and clears its pinned order when creating a new group", async () => {
    const order = { pinned: ["two", "one"] };
    useAgents.setState({ organize: { groups: [], groupOf: {}, pinned: ["two", "one"], order } });
    setup();
    vi.mocked(promptInput).mockResolvedValueOnce("Docs");
    const menu = taskMenu([useAgents.getState().tasks.get("two")!]);
    const move = menu.find((item) => "label" in item && item.label === "Group") as {
      submenu: { label?: string; run?: () => void }[];
    };
    act(() => move.submenu.find((item) => item.label === "New Group…")!.run!());
    await waitFor(() => expect(useAgents.getState().organize.groups.map((g) => g.name)).toEqual(["Docs"]));
    const { organize } = useAgents.getState();
    expect(organize.groupOf.two).toBe(organize.groups[0]!.id);
    expect(organize.pinned).toEqual(["one"]);
    expect(organize.order).toEqual({ pinned: ["one"] });
    const rows = treeRows();
    expect(rows[0]).toContain("Pinned");
    expect(rows[1]).toContain("one");
    expect(rows[2]).toContain("Docs");
    expect(rows[3]).toContain("two");
    expect(rows.filter((text) => text.includes("two"))).toHaveLength(1);
  });

  it("clears previous group order on new group and keeps state intact for an empty group", async () => {
    const order = { pinned: ["one"], "ug:g1": ["two"] };
    useAgents.setState({ organize: { groups: [frontend], groupOf: { two: "g1" }, pinned: ["one"], order } });
    const runNewGroup = taskActions.find((action) => action.id === "agents.newTaskGroup")!.run;
    vi.mocked(promptInput).mockResolvedValueOnce("Empty");
    await runNewGroup({ ctx: {} });
    expect(useAgents.getState().organize).toMatchObject({ groupOf: { two: "g1" }, pinned: ["one"], order });

    vi.mocked(promptInput).mockResolvedValueOnce("Docs");
    await runNewGroup({ ctx: {}, arg: ["two"] });
    const { organize } = useAgents.getState();
    expect(organize.groupOf.two).toBe(organize.groups.find((g) => g.name === "Docs")!.id);
    expect(organize.order).toEqual({ pinned: ["one"] });
  });

  it("removes a group from its row menu, returning its tasks to the status groups", async () => {
    useAgents.setState({ organize: { groups: [frontend], groupOf: { two: "g1" }, pinned: [] } });
    setup();
    const groupRow = screen.getByText("Frontend").closest('[role="treeitem"]')!;
    fireEvent.mouseDown(groupRow, { button: 2 });
    fireEvent.contextMenu(groupRow);
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove Group" }));
    await waitFor(() => expect(useAgents.getState().organize.groups).toEqual([]));
    expect(useAgents.getState().organize.groupOf).toEqual({});
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Remove Group" }));
    await waitFor(() => expect(screen.queryByText("Frontend")).toBeNull());
  });

  it("renames a group from its row menu, trimming the name given", async () => {
    useAgents.setState({ organize: { groups: [frontend], groupOf: {}, pinned: [] } });
    setup();
    vi.mocked(promptInput).mockResolvedValueOnce(" Web ");
    const groupRow = screen.getByText("Frontend").closest('[role="treeitem"]')!;
    fireEvent.mouseDown(groupRow, { button: 2 });
    fireEvent.contextMenu(groupRow);
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename Group…" }));
    await waitFor(() => expect(useAgents.getState().organize.groups[0]!.name).toBe("Web"));
    expect(screen.getByText("Web")).toBeTruthy();
  });

  it("puts a task dropped on a group header into that group", () => {
    useAgents.setState({ organize: { groups: [frontend], groupOf: {}, pinned: [] } });
    setup();
    const restore = pointAt(screen.getByText("Frontend"));
    try {
      const session = dragSession({ type: TASK_DRAG, payload: "two" });
      act(() => session.move(10, 10));
      act(() => session.drop(10, 10));
      expect(useAgents.getState().organize.groupOf.two).toBe("g1");
    } finally {
      restore();
    }
  });

  it("pins a task dropped on the pinned header", () => {
    useAgents.setState({ organize: { groups: [], groupOf: {}, pinned: ["one"] } });
    setup();
    const restore = pointAt(screen.getByText("Pinned"));
    try {
      const session = dragSession({ type: TASK_DRAG, payload: "two" });
      act(() => session.move(10, 10));
      act(() => session.drop(10, 10));
      expect(useAgents.getState().organize.pinned).toEqual(["one", "two"]);
    } finally {
      restore();
    }
  });

  const dropOnRow = (target: Element, type: string, payload: string, position: "before" | "after") => {
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue({
      top: 100,
      bottom: 124,
      left: 0,
      right: 200,
      width: 200,
      height: 24,
      x: 0,
      y: 100,
      toJSON: () => {},
    });
    const y = position === "before" ? 104 : 120;
    const restore = pointAt(target);
    try {
      const session = dragSession({ type, payload });
      act(() => session.move(10, y));
      const indicator = target.className;
      act(() => session.drop(10, y));
      return indicator;
    } finally {
      restore();
    }
  };

  it("keeps Pinned and active status groups stable when activity timestamps change", () => {
    const tasks = new Map(
      [
        { ...task("pin-first"), createdMs: 10, updatedMs: 10 },
        { ...task("pin-second"), createdMs: 20, updatedMs: 20 },
        { ...task("ready-new"), createdMs: 40, updatedMs: 40 },
        { ...task("ready-old"), createdMs: 30, updatedMs: 30 },
      ].map((t) => [t.id, t]),
    );
    useAgents.setState({ tasks, organize: { groups: [], groupOf: {}, pinned: ["pin-first", "pin-second"] } });
    setup();

    const visibleIds = () =>
      Array.from(document.querySelectorAll<HTMLElement>("[data-tree-key]"))
        .map((el) => el.dataset.treeKey)
        .filter((k) => k && !k.startsWith("g:") && k !== "pinned");

    expect(visibleIds()).toEqual(["pin-first", "pin-second", "ready-new", "ready-old"]);

    // Activity updates on older/later-pinned tasks do not reshuffle either section.
    act(() => {
      const next = new Map(useAgents.getState().tasks);
      next.set("pin-second", { ...next.get("pin-second")!, updatedMs: 999 });
      next.set("ready-old", { ...next.get("ready-old")!, updatedMs: 999 });
      useAgents.setState({ tasks: next });
    });

    expect(visibleIds()).toEqual(["pin-first", "pin-second", "ready-new", "ready-old"]);
  });

  it("lets the user sort active tasks by last updated time from the Agents options menu while keeping creation time as default", () => {
    const tasks = new Map(
      [
        { ...task("pin-first"), createdMs: 10, updatedMs: 10 },
        { ...task("pin-second"), createdMs: 20, updatedMs: 900 },
        { ...task("grp-old-active"), createdMs: 10, updatedMs: 800 },
        { ...task("grp-new-quiet"), createdMs: 50, updatedMs: 50 },
        { ...task("ready-old-active"), createdMs: 30, updatedMs: 700 },
        { ...task("ready-mid"), createdMs: 40, updatedMs: 400 },
        { ...task("ready-new-quiet"), createdMs: 60, updatedMs: 60 },
      ].map((t) => [t.id, t]),
    );
    useAgents.setState({
      tasks,
      organize: {
        groups: [frontend],
        groupOf: { "grp-old-active": "g1", "grp-new-quiet": "g1" },
        pinned: ["pin-first", "pin-second"],
      },
    });
    setup();

    const visibleIds = () =>
      Array.from(document.querySelectorAll<HTMLElement>("[data-tree-key]"))
        .map((el) => el.dataset.treeKey)
        .filter((k) => k && !k.startsWith("g:") && !k.startsWith("ug:") && k !== "pinned");

    const { result, rerender } = renderHook(() => useAgentsHeaderMenu());
    const sortSubmenu = () =>
      (
        result.current.find((item) => "id" in item && item.id === "sort-tasks") as {
          submenu: { action?: string; label?: string; checked?: boolean }[];
        }
      ).submenu;

    // Default sort is creation time: newer created tasks stay on top in both custom and status groups.
    expect(sortSubmenu().map((item) => [item.action, item.label, item.checked])).toEqual([
      ["agents.sortByCreated", "Created", true],
      ["agents.sortByUpdated", "Updated", false],
    ]);
    expect(visibleIds()).toEqual([
      "pin-first",
      "pin-second",
      "grp-new-quiet",
      "grp-old-active",
      "ready-new-quiet",
      "ready-mid",
      "ready-old-active",
    ]);

    // Switching to Updated sorts custom and active status groups by updatedMs while preserving Pinned order.
    act(() => sortTasksBy("updated"));
    rerender();
    expect(sortSubmenu().map((item) => [item.action, item.label, item.checked])).toEqual([
      ["agents.sortByCreated", "Created", false],
      ["agents.sortByUpdated", "Updated", true],
    ]);
    expect(visibleIds()).toEqual([
      "pin-first",
      "pin-second",
      "grp-old-active",
      "grp-new-quiet",
      "ready-old-active",
      "ready-mid",
      "ready-new-quiet",
    ]);

    // Dragging in Updated mode captures the visible Updated order rather than the Created order.
    dropOnRow(row("ready-old-active"), TASK_DRAG, "ready-new-quiet", "before");
    expect(useAgents.getState().organize.order?.["g:ready"]).toEqual([
      "ready-new-quiet",
      "ready-old-active",
      "ready-mid",
    ]);

    // Explicitly selecting Sort By › Created clears manual order in governed sections so creation sort applies immediately.
    act(() => sortTasksBy("created"));
    expect(useAgents.getState().organize.order?.["g:ready"]).toBeUndefined();
    expect(visibleIds()).toEqual([
      "pin-first",
      "pin-second",
      "grp-new-quiet",
      "grp-old-active",
      "ready-new-quiet",
      "ready-mid",
      "ready-old-active",
    ]);

    // Persists sortBy cleanly and defaults legacy/invalid storage back to created.
    act(() => sortTasksBy("updated"));
    expect(loadTaskListOptions()).toEqual({ groupByProject: false, sortBy: "updated" });
    localStorage.setItem("openidea.agents.taskList.v1", JSON.stringify({ groupByProject: true }));
    expect(loadTaskListOptions()).toEqual({ groupByProject: true, sortBy: "created" });
    localStorage.setItem("openidea.agents.taskList.v1", JSON.stringify({ sortBy: "bogus" }));
    expect(loadTaskListOptions()).toEqual({ groupByProject: false, sortBy: "created" });
  });

  it("reorders tasks within a section by dragging before or after a sibling", () => {
    const tasks = new Map(
      [
        { ...task("one"), updatedMs: 40 },
        { ...task("two"), updatedMs: 30 },
        { ...task("three"), updatedMs: 20 },
      ].map((t) => [t.id, t]),
    );
    useAgents.setState({ tasks, organize: { groups: [], groupOf: {}, pinned: [] } });
    setup();

    const indicatorBefore = dropOnRow(row("one"), TASK_DRAG, "three", "before");
    expect(indicatorBefore).toContain(styles.dropBefore);
    expect(
      treeRows()
        .slice(1)
        .map((t) => t.replace(/\d+[smhd]|now/g, "").trim()),
    ).toEqual(["three", "one", "two"]);

    // Updating activity later keeps the manual order intact.
    act(() => {
      const next = new Map(useAgents.getState().tasks);
      next.set("two", { ...next.get("two")!, updatedMs: 999 });
      useAgents.setState({ tasks: next });
    });
    expect(
      treeRows()
        .slice(1)
        .map((t) => t.replace(/\d+[smhd]|now/g, "").trim()),
    ).toEqual(["three", "one", "two"]);

    const indicatorAfter = dropOnRow(row("two"), TASK_DRAG, "three", "after");
    expect(indicatorAfter).toContain(styles.dropAfter);
    expect(
      treeRows()
        .slice(1)
        .map((t) => t.replace(/\d+[smhd]|now/g, "").trim()),
    ).toEqual(["one", "two", "three"]);
  });

  it("places a task at the exact slot when dragged across Pinned, custom, and matching status groups", () => {
    const tasks = new Map(
      [
        { ...task("one"), updatedMs: 40 },
        { ...task("two"), updatedMs: 30 },
        { ...task("three"), updatedMs: 20 },
        { ...task("run", "running"), updatedMs: 50 },
      ].map((t) => [t.id, t]),
    );
    useAgents.setState({ tasks, organize: { groups: [frontend], groupOf: {}, pinned: ["one"] } });
    setup();

    // Drag `three` before `one` in Pinned -> pins `three` above `one`.
    dropOnRow(row("one"), TASK_DRAG, "three", "before");
    expect(useAgents.getState().organize.pinned).toEqual(["one", "three"]);
    expect(useAgents.getState().organize.order?.pinned).toEqual(["three", "one"]);

    // Drag `three` back onto `Ready to Review` after `two` -> unpins `three` and places it after `two`.
    dropOnRow(row("two"), TASK_DRAG, "three", "after");
    expect(useAgents.getState().organize.pinned).toEqual(["one"]);
    expect(useAgents.getState().organize.order?.["g:ready"]).toEqual(["two", "three"]);

    // Dragging a `running` task onto a `ready` row is rejected.
    const rejected = dropOnRow(row("two"), TASK_DRAG, "run", "before");
    expect(rejected).not.toContain(styles.dropBefore);
    expect(useAgents.getState().organize.order?.["g:ready"]).toEqual(["two", "three"]);

    // Dropping a pinned `ready` task onto the `Ready to Review` header returns it to the status group.
    const restore = pointAt(screen.getByText("Ready to Review"));
    try {
      const session = dragSession({ type: TASK_DRAG, payload: "one" });
      act(() => session.move(10, 10));
      act(() => session.drop(10, 10));
      expect(useAgents.getState().organize.pinned).toEqual([]);
    } finally {
      restore();
    }
  });

  it("disables row reordering while searching", () => {
    setup();
    fireEvent.change(screen.getByLabelText("Search tasks"), { target: { value: "o" } });
    const oneRow = document.querySelector('[data-tree-key="one"]')!;
    const indicator = dropOnRow(oneRow, TASK_DRAG, "two", "before");
    expect(indicator).not.toContain(styles.dropBefore);
    expect(useAgents.getState().organize.order).toBeUndefined();
  });

  it("reorders custom groups by dragging a group header before or after another", () => {
    const backend = { id: "g2", name: "Backend" };
    useAgents.setState({ organize: { groups: [frontend, backend], groupOf: {}, pinned: [] } });
    setup();

    const frontendRow = screen.getByText("Frontend").closest('[role="treeitem"]')!;
    const indicator = dropOnRow(frontendRow, GROUP_DRAG, "g2", "before");
    expect(indicator).toContain(styles.dropBefore);
    expect(useAgents.getState().organize.groups.map((g) => g.id)).toEqual(["g2", "g1"]);
  });

  it("opens a task only on click release, not when starting a drag", () => {
    setup();
    const target = row("one");
    const sourceSpan = within(row("two") as HTMLElement)
      .getByText("two")
      .closest(`.${styles.row}`)!;
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue({
      top: 100,
      bottom: 124,
      left: 0,
      right: 200,
      width: 200,
      height: 24,
      x: 0,
      y: 100,
      toJSON: () => {},
    });
    const restore = pointAt(target);
    try {
      // Pressing and dragging `two` onto `one` must not open `two`, even if the browser fires a click after drop.
      fireEvent.pointerDown(sourceSpan, { button: 0, clientX: 10, clientY: 130 });
      fireEvent.mouseDown(row("two"), { button: 0 });
      expect(openTask).not.toHaveBeenCalled();
      fireEvent.pointerMove(window, { buttons: 1, clientX: 10, clientY: 104 });
      fireEvent.pointerUp(window, { button: 0, clientX: 10, clientY: 104 });
      fireEvent.click(sourceSpan, { button: 0 });
      expect(openTask).not.toHaveBeenCalled();
      expect(useAgents.getState().organize.order?.["g:ready"]?.[0]).toBe("two");
    } finally {
      restore();
    }

    // A normal press + release without dragging opens the task on click.
    fireEvent.pointerDown(sourceSpan, { button: 0, clientX: 10, clientY: 104 });
    fireEvent.mouseDown(row("two"), { button: 0 });
    expect(openTask).not.toHaveBeenCalled();
    fireEvent.pointerUp(window, { button: 0, clientX: 10, clientY: 104 });
    fireEvent.click(sourceSpan, { button: 0 });
    expect(openTask).toHaveBeenCalledWith("two", { focus: false });
  });
});

describe("Agents Automations group", () => {
  afterEach(() => {
    useAutomations.setState({
      loaded: false,
      automatedRunFilter: "attention",
      snapshot: structuredClone(EMPTY_AUTOMATION_SNAPSHOT),
    });
  });

  it("separates automated tasks into Automations, escalates urgent runs with clock cue, normalizes titles, and tags detached sessions", () => {
    const now = Date.now();
    const manualRun = task("m-run", "running");
    const manualReady = task("m-ready", "ready");
    const autoAsk: AgentTask = {
      ...task("a-ask", "needsInput"),
      title: "PR Labeler (#1)",
      automation: {
        automationId: "auto-labeler",
        automationName: "PR Labeler",
        runId: "r-3",
        runNumber: 3,
        triggerSummary: "Weekdays 09:00",
      },
    };
    const autoFarm: AgentTask = {
      ...task("a-farm", "running"),
      title: "Daily Farm (#1)",
      updatedMs: now - 10_000,
      automation: {
        automationId: "auto-farm",
        automationName: "Daily Farm",
        runId: "r-4",
        runNumber: 4,
        triggerSummary: "One-shot",
      },
    };
    const autoDetached: AgentTask = {
      ...task("a-detached", "ready"),
      title: "Old Canary (#2)",
      updatedMs: now - 60_000,
      automation: {
        automationId: "auto-deleted",
        automationName: "Old Canary",
        runId: "r-2",
        runNumber: 2,
        triggerSummary: "One-shot",
      },
    };

    useAgents.setState({
      tasks: new Map([manualRun, manualReady, autoAsk, autoFarm, autoDetached].map((t) => [t.id, t])),
    });
    useAutomations.setState({
      loaded: true,
      automatedRunFilter: "attention",
      snapshot: {
        ...structuredClone(EMPTY_AUTOMATION_SNAPSHOT),
        automations: [
          {
            id: "auto-farm",
            name: "Daily Farm",
            enabled: true,
            prompt: { text: "farm", files: [], images: [] },
            workspace: { kind: "chatOnly" },
            continuity: "sameTask",
            provider: "copilot",
            config: [],
            permissions: "allowAll",
            trigger: { kind: "oneShot", runAtMs: now - 1000 },
            allowAgentSchedule: true,
            nextRunMs: now + 3_600_000,
            nextRunOverrideMs: now + 3_600_000,
            runCount: 4,
            unreadRuns: 0,
            createdMs: now - 10_000,
            updatedMs: now - 5_000,
          },
          {
            id: "auto-labeler",
            name: "PR Labeler",
            enabled: true,
            prompt: { text: "label", files: [], images: [] },
            workspace: { kind: "chatOnly" },
            continuity: "sameTask",
            provider: "claude",
            config: [],
            permissions: "assisted",
            trigger: { kind: "weekdays", hour: 9, minute: 0, timeZone: "UTC" },
            allowAgentSchedule: false,
            runCount: 3,
            unreadRuns: 1,
            createdMs: now - 10_000,
            updatedMs: now - 5_000,
          },
        ],
      },
    });
    setup();

    const rows = treeRows();
    // Escalated automated task sits in Needs Input; manual tasks stay in Running / Ready to Review;
    // running & ready automated tasks sit in dedicated Automations group.
    expect(rows.findIndex((r) => r.startsWith("Needs Input"))).toBeLessThan(
      rows.findIndex((r) => r.startsWith("Running")),
    );
    expect(rows.findIndex((r) => r.startsWith("Ready to Review"))).toBeLessThan(
      rows.findIndex((r) => r.startsWith("Automations")),
    );

    // Normalized live #runNumber (no stale "(#1)") and Automated clock cue on escalated row.
    const askRow = document.querySelector<HTMLElement>('[data-tree-key="a-ask"]')!;
    expect(askRow.textContent).toContain("PR Labeler");
    expect(askRow.textContent).toContain("#3");
    expect(askRow.textContent).not.toContain("(#1)");
    expect(within(askRow).getByLabelText("Automated")).toBeTruthy();

    const farmRow = document.querySelector<HTMLElement>('[data-tree-key="a-farm"]')!;
    expect(farmRow.textContent).toContain("Daily Farm");
    expect(farmRow.textContent).toContain("#4");
    expect(farmRow.textContent).not.toContain("(#1)");
    expect(within(farmRow).queryByLabelText("Automated")).toBeNull();

    // Detached tag appears only for orphaned automated tasks.
    const detachedRow = document.querySelector<HTMLElement>('[data-tree-key="a-detached"]')!;
    expect(detachedRow.textContent).toContain("Detached");
    expect(farmRow.textContent).not.toContain("Detached");

    // Live automated row menu offers Open Automation + Pause Schedule; detached row omits them.
    const farmMenu = taskMenu([autoFarm]);
    expect(farmMenu).toContainEqual(expect.objectContaining({ id: "automation:open", label: "Open Automation" }));
    expect(farmMenu).toContainEqual(expect.objectContaining({ id: "automation:toggle", label: "Pause Schedule" }));
    const detachedMenu = taskMenu([autoDetached]);
    expect(detachedMenu).not.toContainEqual(expect.objectContaining({ id: "automation:open" }));
  });
});

it("uses the shared pinned, custom and status order on the phone, and finds filtered runs by search", async () => {
  const { AgentsPhone } = await import("./AgentsPhone");
  const run = (n: number): AgentTask => ({
    ...task("auto-" + n),
    automation: {
      automationName: "Daily",
      automationId: "daily",
      runId: "run" + n,
      runNumber: n,
      triggerSummary: "Daily",
    },
  });
  const records = [task("one"), task("two"), task("three"), task("four"), task("five"), run(1), run(2)];
  useAgents.setState({
    tasks: new Map(records.map((t) => [t.id, t])),
    organize: {
      pinned: ["one", "two"],
      groups: [{ id: "g", name: "My group" }],
      groupOf: { three: "g" },
      order: { pinned: ["two", "one"], "g:ready": ["five", "four"] },
    },
    unread: new Set(),
  });
  useAutomations.setState({ automatedRunFilter: "attention" });
  render(<AgentsPhone />);
  expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(
    ["two", "one", "three", "five", "four", "auto-2"].map((title) => expect.stringContaining(title)),
  );
  expect(screen.getByText("My group")).toBeVisible();
  fireEvent.change(screen.getByLabelText("Search tasks"), { target: { value: "auto-1" } });
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByRole("listitem")).toHaveTextContent("auto-1");
});

describe("searching past conversations", () => {
  const found = {
    taskId: "two",
    matchCount: 5,
    topHits: [
      {
        subagentId: "sub-9",
        entryIndex: 14,
        kind: "agent" as const,
        snippet: "Updated retry_backoff_ms to 500ms",
        highlights: [{ start: 14, end: 21 }],
      },
    ],
  };
  const answer = (results: (typeof found)[], indexing = false) =>
    vi.spyOn(commands, "agentSearchHistory").mockResolvedValue({ status: "ok", data: { indexing, results } });
  const seed = () =>
    useAgents.setState({
      loaded: true,
      tasks: new Map([
        ["one", { ...task("one"), title: "Deployment checklist" }],
        ["two", { ...task("two", "archived"), title: "Auth cleanup" }],
      ]),
      unread: new Set(),
      organize: { groups: [], groupOf: {}, pinned: [] },
    });
  const type = (value: string) => fireEvent.change(screen.getByLabelText("Search tasks"), { target: { value } });
  const jumped = { task: "two", subagent: "sub-9", entryIndex: 14 };

  beforeEach(() => {
    vi.spyOn(commands, "cancelRequest").mockResolvedValue(undefined as never);
    seed();
  });
  afterEach(() => {
    useConversationJump.setState({ jump: null, queries: {} });
    vi.restoreAllMocks();
  });

  it("lists the messages below their task and opens the one clicked", async () => {
    const search = answer([found, { ...found, taskId: "deleted" }]);
    render(<AgentsView />);
    type("backoff");
    await screen.findByText("In Conversations");
    expect(search).toHaveBeenCalledWith(expect.any(Number), "backoff", 30);
    expect(screen.getByText("Auth cleanup")).toBeInTheDocument();
    expect(screen.getByText("+4 more")).toBeInTheDocument();
    const row = screen.getAllByRole("treeitem").find((item) => item.textContent?.includes("Updated retry_"))!;
    expect([...row.querySelectorAll("mark")].map((m) => m.textContent).join("")).toBe("backoff");

    fireEvent.click(row);
    expect(openTask).toHaveBeenCalledWith("two", { focus: false });
    expect(useConversationJump.getState()).toMatchObject({ jump: jumped, queries: { two: "backoff" } });
  });

  it("shows matching titles at once, and that conversations are still being indexed", async () => {
    answer([], true);
    render(<AgentsView />);
    type("deploy");
    expect(treeRows().some((text) => text.includes("Deployment checklist"))).toBe(true);
    expect(await screen.findByText("Indexing…")).toBeInTheDocument();
  });

  it("opens a message from the phone's task list", async () => {
    answer([found]);
    const { AgentsPhone } = await import("./AgentsPhone");
    render(<AgentsPhone />);
    type("backoff");
    fireEvent.click(await screen.findByRole("button", { name: /Updated retry_backoff_ms/ }));
    expect(useConversationJump.getState().jump).toMatchObject(jumped);
  });
});

const subagent = (id: string, overrides: Partial<AgentSubagentSummary> = {}): AgentSubagentSummary => ({
  id,
  parent: null,
  title: `Sub ${id}`,
  description: null,
  status: "done",
  error: null,
  activity: null,
  startedMs: 1,
  endedMs: 2,
  cancellable: false,
  ...overrides,
});

describe("subagents in the task list", () => {
  const tree = () => screen.getByRole("tree", { name: "Agent tasks" });
  const rowOf = (text: string) => within(tree()).getByText(text).closest('[role="treeitem"]')!;
  const withSubagents = () =>
    useAgents.setState({
      tasks: new Map([
        [
          "one",
          {
            ...task("one"),
            title: "Parent task",
            subagents: [
              subagent("c1", { title: "Explore" }),
              subagent("c2", { title: "Search", parent: "c1", status: "running", endedMs: null, cancellable: true }),
            ],
          },
        ],
        ["two", task("two")],
      ]),
    });

  it("lists each subagent under its task, a child under the subagent that started it", () => {
    withSubagents();
    setup();
    const parent = rowOf("Parent task");
    const child = rowOf("Explore");
    const grandchild = rowOf("Search");
    expect(Number(child.getAttribute("aria-level"))).toBe(Number(parent.getAttribute("aria-level")) + 1);
    expect(Number(grandchild.getAttribute("aria-level"))).toBe(Number(child.getAttribute("aria-level")) + 1);
    expect(child.querySelector('[data-subagent="c1"]')).toBeTruthy();
    expect(grandchild.querySelector('[data-subagent="c2"]')).toBeTruthy();
    // A task that started one starts expanded; collapsing hides the whole subtree.
    expect(parent).toHaveAttribute("aria-expanded", "true");
    fireEvent.mouseDown(parent.querySelector("[data-tree-toggle]")!, { button: 0 });
    expect(screen.queryByText("Explore")).toBeNull();
  });

  it("shows a subagent the way its task row shows it: its title, status marker and time", () => {
    const now = Date.now();
    useAgents.setState({
      tasks: new Map([
        [
          "one",
          {
            ...task("one"),
            title: "Parent task",
            subagents: [
              subagent("c1", {
                title: "cd /repo/apps && audit",
                description: "Audit apps/admin-portal",
                status: "running",
                activity: "rg --files",
                startedMs: now - 60_000,
                endedMs: null,
                cancellable: true,
              }),
            ],
          },
        ],
      ]),
    });
    setup();
    const el = rowOf("Audit apps/admin-portal") as HTMLElement;
    const line = el.querySelector('[data-subagent="c1"]')!;
    // The task it was given reads better than the command OpenCode named the session after.
    expect(within(el).queryByText("cd /repo/apps && audit")).toBeNull();
    // Its live activity stays in the tooltip, not in the row.
    expect(within(el).queryByText("rg --files")).toBeNull();
    expect(line.getAttribute("title")).toContain("rg --files");
    expect(within(el).getByText("1m")).toBeTruthy();
  });

  it("keeps a finished subagent only as the parent of one still working", () => {
    // c1 ended, but c2, which it started, works: both rows stay so c2 keeps its indent.
    withSubagents();
    setup();
    const el = rowOf("Explore") as HTMLElement;
    expect(within(el).getByLabelText("Done")).toBeTruthy();
    expect(rowOf("Search")).toBeTruthy();
  });

  it("lists only the subagents still working, a finished one without children gone", () => {
    const finished = (id: string, status: AgentSubagentSummary["status"]) =>
      subagent(id, { title: `Sub ${id}`, status, endedMs: 2 });
    useAgents.setState({
      tasks: new Map([
        [
          "one",
          {
            ...task("one"),
            title: "Parent task",
            subagents: [
              finished("done", "done"),
              finished("stopped", "cancelled"),
              finished("failed", "failed"),
              subagent("waiting", { title: "Needs me", status: "needsInput", endedMs: null }),
            ],
          },
        ],
      ]),
    });
    setup();
    // The one waiting for an answer is the only row; the finished ones are not tasks of their own.
    expect(within(tree()).queryAllByText(/^Sub /)).toEqual([]);
    expect(within(rowOf("Needs me") as HTMLElement).getByLabelText("Needs input")).toBeTruthy();
    expect(rowOf("Parent task")).toHaveAttribute("aria-expanded", "true");
  });

  it("drops the rows of a task whose subagents all ended", () => {
    useAgents.setState({
      tasks: new Map([
        [
          "one",
          {
            ...task("one"),
            title: "Parent task",
            subagents: [subagent("c1", { title: "Explore" })],
          },
        ],
      ]),
    });
    setup();
    expect(screen.queryByText("Explore")).toBeNull();
    // Nothing to open: the task row draws no chevron.
    expect(rowOf("Parent task").querySelector("[data-tree-toggle] svg")).toBeNull();
  });

  it("keeps a working subagent of a parent it no longer has at the top level", () => {
    useAgents.setState({
      tasks: new Map([
        [
          "one",
          {
            ...task("one"),
            title: "Parent task",
            subagents: [
              subagent("c2", {
                title: "Search",
                parent: "gone",
                status: "running",
                endedMs: null,
                cancellable: true,
              }),
            ],
          },
        ],
      ]),
    });
    setup();
    expect(rowOf("Search")).toBeTruthy();
  });

  it("offers a subagent only opening, stopping and copying it", () => {
    withSubagents();
    setup();
    const el = rowOf("Explore");
    fireEvent.mouseDown(el, { button: 2 });
    fireEvent.contextMenu(el);
    expect(screen.getByRole("menuitem", { name: "Open Subagent" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Copy Session ID" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /^(Pin|Unpin|Delete|Archive|Rename|Move to Group)/ })).toBeNull();
  });

  it("opens a subagent's page as its own tab, not its task", () => {
    setContext("projectOpen", true);
    try {
      withSubagents();
      setup();
      const el = rowOf("Explore");
      fireEvent.mouseDown(el, { button: 0 });
      fireEvent.click(el, { button: 0 });
      expect(opened.inputs.at(-1)).toMatchObject({
        kind: SESSION_KIND,
        key: subagentKey("one", "c1"),
        data: { task: "one", subagent: "c1", subTitle: "Explore" },
      });
      expect(openTask).not.toHaveBeenCalled();
    } finally {
      setContext("projectOpen", false);
    }
  });

  it("never finds a subagent as a task of its own", () => {
    withSubagents();
    setup();
    fireEvent.change(screen.getByLabelText("Search tasks"), { target: { value: "Explore" } });
    expect(screen.getByText("No matching tasks")).toBeTruthy();
    expect(screen.queryByText("Explore")).toBeNull();
  });
});
