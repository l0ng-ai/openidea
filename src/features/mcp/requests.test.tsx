import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mocks = vi.hoisted(() => ({
  respond: vi.fn(async () => ({ status: "ok", data: null })),
  respondValue: vi.fn(async (_id: number, _allow: boolean, _error: string | null, _value: string | null) => ({
    status: "ok",
    data: null,
  })),
  opened: [] as string[],
  open: vi.fn(async (_path: string, _options?: unknown): Promise<void> => undefined),
  openPaths: vi.fn((): string[] => []),
  lastTextEditor: vi.fn((): { path: string; state: EditorState } | null => null),
  activeInput: vi.fn((): { path?: string; kind?: string } | undefined => undefined),
  closeInput: vi.fn(async (_key: string) => true),
  execute: vi.fn(async (_id: string, _arg?: unknown): Promise<unknown> => undefined),
}));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<object>()),
  executeActionOrThrow: mocks.execute,
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<object>()),
  commands: { mcpRespond: mocks.respond, mcpRespondWith: mocks.respondValue },
}));
vi.mock("@/workbench/contributions", () => ({
  editorService: () => ({
    openFile: mocks.open,
    openPaths: mocks.openPaths,
    lastTextEditor: mocks.lastTextEditor,
    activeInput: mocks.activeInput,
    closeInput: mocks.closeInput,
  }),
  opensExternally: (path: string) => path.endsWith(".pdf"),
}));
import { answerProposedEdit, dropProposedEdit } from "@/workbench/review/proposedEdit";
import { McpConfirmHost } from "./ConfirmDialog";
import { answerConfirm, denyAll, dropConfirm, handleMcpRequest, useMcpConfirms } from "./requests";

const confirm = {
  type: "confirm",
  client: "test client",
  tool: "execute_run_configuration",
  subject: "Tests",
  project: "/project",
  detail: "npm test",
} as const;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.opened = [];
  // A window that works: the file ends up in a tab.
  mocks.open.mockImplementation(async (path) => {
    mocks.opened.push(path);
  });
  mocks.openPaths.mockImplementation(() => [...mocks.opened]);
  mocks.activeInput.mockReturnValue(undefined);
  useMcpConfirms.setState({ queue: [] });
});
afterEach(() => {
  cleanup();
  denyAll();
});

describe("edits proposed by Claude Code", () => {
  const edit = { type: "reviewEdit", path: "/project/a.ts", oldText: "a", newText: "b" } as const;
  const shown = () => mocks.execute.mock.calls.map(([id, arg]) => (id === "vcs.openDiff" ? arg : id));

  it("shows the diff without taking the focus and sends the decision once", async () => {
    await handleMcpRequest(31, edit);
    // The window is asked again after a reload.
    await handleMcpRequest(31, edit);
    expect(shown()).toEqual([
      expect.objectContaining({
        path: "/project/a.ts",
        title: "Claude Code: a.ts",
        left: { type: "text", text: "a", label: "Current version", absent: false },
        right: { type: "text", text: "b", label: "Proposed by Claude Code" },
        focus: false,
      }),
    ]);
    answerProposedEdit(31, true);
    answerProposedEdit(31, false);
    await waitFor(() => expect(mocks.respond.mock.calls).toEqual([[31, true, null]]));
    expect(mocks.closeInput).toHaveBeenCalledWith("diff:proposed:31");
  });

  it("closes the diff without an answer when the edit is withdrawn", async () => {
    await handleMcpRequest(32, { ...edit, oldText: null });
    expect(shown()).toEqual([expect.objectContaining({ left: expect.objectContaining({ absent: true }) })]);
    dropProposedEdit(32);
    expect(mocks.closeInput).toHaveBeenCalledWith("diff:proposed:32");
    expect(mocks.respond).not.toHaveBeenCalled();
  });

  it("reports a diff that could not open", async () => {
    mocks.execute.mockRejectedValueOnce(new Error("no viewer"));
    await handleMcpRequest(33, edit);
    expect(mocks.respond).toHaveBeenCalledWith(33, false, "no viewer");
  });
});

describe("MCP confirmations", () => {
  it("queues requests, allows one, and denies the next on Escape", async () => {
    await handleMcpRequest(1, confirm);
    await handleMcpRequest(2, { ...confirm, subject: "Build" });
    render(<McpConfirmHost />);
    expect(screen.getByText("npm test")).toBeTruthy();
    expect(screen.getByText("test client wants to run Tests")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(mocks.respond).toHaveBeenCalledWith(1, true, null));
    expect(screen.getByText("test client wants to run Build")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(mocks.respond).toHaveBeenCalledWith(2, false, null));
    expect(useMcpConfirms.getState().queue).toEqual([]);
  });
  it("denies by default on Enter and denies everything on unload", async () => {
    await handleMcpRequest(3, confirm);
    render(<McpConfirmHost />);
    fireEvent.keyDown(document, { key: "Enter" });
    await waitFor(() => expect(mocks.respond).toHaveBeenCalledWith(3, false, null));
    await act(async () => {
      await handleMcpRequest(4, confirm);
      await handleMcpRequest(5, confirm);
      denyAll();
    });
    expect(mocks.respond).toHaveBeenCalledWith(4, false, null);
    expect(mocks.respond).toHaveBeenCalledWith(5, false, null);
  });
  it("shows a background project's request without taking the focus and names the project", async () => {
    const editor = document.createElement("input");
    document.body.append(editor);
    editor.focus();
    await handleMcpRequest(19, { ...confirm, project: "/work/inventory", background: true });
    await handleMcpRequest(20, { ...confirm, subject: "Build" });
    render(<McpConfirmHost />);
    expect(screen.getByText("Background project inventory")).toBeTruthy();
    expect(screen.getByText("/work/inventory")).toBeTruthy();
    expect(screen.queryByText("Project: /work/inventory")).toBeNull();
    expect(document.activeElement).toBe(editor);
    fireEvent.keyDown(editor, { key: "Enter" });
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(mocks.respond).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(mocks.respond).toHaveBeenCalledWith(19, true, null));
    // The window's own request behind it takes the focus as before.
    expect(screen.getByText("Project: /project")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Deny" }));
    editor.remove();
  });
  it("shows the next background request without the focus the previous one was answered with", async () => {
    const editor = document.createElement("input");
    document.body.append(editor);
    editor.focus();
    await handleMcpRequest(23, { ...confirm, project: "/work/inventory", background: true });
    await handleMcpRequest(24, { ...confirm, project: "/work/ledger", background: true });
    render(<McpConfirmHost />);
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(mocks.respond).toHaveBeenCalledWith(23, true, null));
    expect(screen.getByText("Background project ledger")).toBeTruthy();
    // A held Enter must not answer the next project's request.
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(false);
    expect(document.activeElement).toBe(editor);
    editor.remove();
  });
  it("leaves a background project's requests to the host when the window stops asking", async () => {
    await handleMcpRequest(21, { ...confirm, background: true });
    await handleMcpRequest(22, confirm);
    denyAll();
    expect(useMcpConfirms.getState().queue).toEqual([]);
    await waitFor(() => expect(mocks.respond).toHaveBeenCalledWith(22, false, null));
    expect(mocks.respond).toHaveBeenCalledTimes(1);
  });
  it("drops expired requests, including failed answers that arrive later", async () => {
    await handleMcpRequest(6, confirm);
    const request = useMcpConfirms.getState().queue[0]!;
    let reject!: (e: Error) => void;
    const sending = new Promise<void>((_, no) => {
      reject = no;
    });
    answerConfirm(request, true, () => sending);
    dropConfirm(6);
    reject(new Error("expired"));
    await Promise.resolve();
    expect(useMcpConfirms.getState().queue).toEqual([]);
  });
  it("opens a file with zero-based UTF-16 coordinates and reports errors", async () => {
    await handleMcpRequest(7, { type: "openFile", path: "/project/a.ts", line: 2, column: 4 });
    expect(mocks.open).toHaveBeenCalledWith("/project/a.ts", {
      selection: { line: 1, col: 3, endLine: undefined, endCol: undefined },
      scroll: "center",
      focus: true,
      preview: false,
    });
    expect(mocks.respondValue).toHaveBeenCalledWith(7, true, null, '{"alreadyOpen":false,"preview":false}');
    mocks.open.mockRejectedValueOnce(new Error("cannot open"));
    await handleMcpRequest(8, { type: "openFile", path: "/project/b.ts", line: null, column: null });
    expect(mocks.respond).toHaveBeenCalledWith(8, false, "Error: cannot open");
  });
  it("selects a range with an exclusive end, converted to zero-based", async () => {
    await handleMcpRequest(11, {
      type: "openFile",
      path: "/project/a.ts",
      line: 40,
      column: null,
      endLine: 61,
      endColumn: null,
    });
    expect(mocks.open).toHaveBeenCalledWith(
      "/project/a.ts",
      expect.objectContaining({ selection: { line: 39, col: 0, endLine: 60, endCol: 0 } }),
    );
    await handleMcpRequest(12, {
      type: "openFile",
      path: "/project/a.ts",
      line: 2,
      column: 4,
      endLine: 3,
      endColumn: 5,
    });
    expect(mocks.open).toHaveBeenLastCalledWith(
      "/project/a.ts",
      expect.objectContaining({ selection: { line: 1, col: 3, endLine: 2, endCol: 4 } }),
    );
  });
  it("preserves agent focus by default and allows explicit focus", async () => {
    const panel = document.createElement("section");
    panel.dataset.toolwindow = "agents";
    const input = document.createElement("input");
    panel.append(input);
    document.body.append(panel);
    try {
      input.focus();
      const request = { type: "openFile", path: "/project/a.ts", line: null, column: null } as const;
      await handleMcpRequest(31, request);
      expect(mocks.open).toHaveBeenLastCalledWith(request.path, expect.objectContaining({ focus: false }));
      await handleMcpRequest(32, { ...request, focus: true });
      expect(mocks.open).toHaveBeenLastCalledWith(request.path, expect.objectContaining({ focus: true }));
      panel.removeAttribute("data-toolwindow");
      panel.dataset.agentComposer = "";
      mocks.activeInput.mockReturnValue({ kind: "agent-session" });
      await handleMcpRequest(33, request);
      expect(mocks.open).toHaveBeenLastCalledWith(request.path, expect.objectContaining({ focus: false, side: true }));
    } finally {
      panel.remove();
    }
  });
  it("finishes a side open when mounting the first split refocuses the agent composer", async () => {
    const composer = document.createElement("input");
    composer.dataset.agentComposer = "";
    document.body.append(composer);
    composer.focus();
    try {
      mocks.activeInput.mockReturnValue({ kind: "agent-home" });
      mocks.open.mockImplementationOnce(async (path) => {
        mocks.opened.push(path);
        const replacement = composer.cloneNode() as HTMLInputElement;
        composer.replaceWith(replacement);
        replacement.focus();
      });
      await handleMcpRequest(35, { type: "openFile", path: "/project/a.ts", line: 3, column: 2, preview: true });
      expect(mocks.open).toHaveBeenCalledTimes(2);
      expect(mocks.open.mock.calls[1]).toEqual(mocks.open.mock.calls[0]);
    } finally {
      document.querySelector("[data-agent-composer]")?.remove();
    }
  });
  it("reports the editor's clamped UTF-16 selection even when the caret is at the start", async () => {
    const path = "/project/a.ts";
    const state = EditorState.create({ doc: "a𐐀b", selection: { anchor: 4, head: 3 } });
    mocks.lastTextEditor.mockReturnValueOnce({ path, state });
    await handleMcpRequest(34, { type: "openFile", path, line: 1, column: 4, endLine: 1, endColumn: 99 });
    expect(JSON.parse(mocks.respondValue.mock.lastCall![3]!).selection).toEqual({
      startLine: 1,
      startColumn: 4,
      endLine: 1,
      endColumn: 5,
    });
  });
  it("keeps the focus where it is and opens a preview tab when asked", async () => {
    mocks.activeInput.mockReturnValue({ path: "/project/a.ts" });
    await handleMcpRequest(13, {
      type: "openFile",
      path: "/project/a.ts",
      line: null,
      column: null,
      focus: false,
      preview: true,
    });
    expect(mocks.open).toHaveBeenCalledWith(
      "/project/a.ts",
      expect.objectContaining({ selection: undefined, focus: false, preview: true }),
    );
    expect(mocks.activeInput).toHaveBeenCalledWith({ previewOnly: true });
    expect(mocks.respondValue).toHaveBeenCalledWith(13, true, null, '{"alreadyOpen":false,"preview":true}');
  });
  it("says whether the file was open before, and whether its tab is a preview after", async () => {
    mocks.openPaths.mockReturnValue(["/project/a.ts"]);
    // The preview-tab setting is off, or the file sits in a regular tab: no preview input.
    mocks.activeInput.mockReturnValue(undefined);
    await handleMcpRequest(14, { type: "openFile", path: "/project/a.ts", line: 1, column: 1, preview: true });
    expect(mocks.respondValue).toHaveBeenCalledWith(14, true, null, '{"alreadyOpen":true,"preview":false}');
    // Another file's preview does not count.
    mocks.activeInput.mockReturnValue({ path: "/project/other.ts" });
    await handleMcpRequest(15, { type: "openFile", path: "/project/a.ts", line: 1, column: 1, preview: true });
    expect(mocks.respondValue).toHaveBeenCalledWith(15, true, null, '{"alreadyOpen":true,"preview":false}');
  });
  it("answers with an error when the open request ends without a tab for the file", async () => {
    // A preview open that a later open replaced resolves without opening anything.
    mocks.open.mockImplementation(async () => undefined);
    await handleMcpRequest(16, { type: "openFile", path: "/project/a.ts", line: 1, column: 1, preview: true });
    expect(mocks.respond).toHaveBeenCalledWith(16, false, expect.stringContaining("/project/a.ts was not opened"));
    expect(mocks.respondValue).not.toHaveBeenCalled();
    // A file that another application took has no tab and still counts as opened.
    await handleMcpRequest(17, { type: "openFile", path: "/project/a.pdf", line: null, column: null });
    expect(mocks.respondValue).toHaveBeenCalledWith(17, true, null, '{"alreadyOpen":false,"preview":false}');
  });
  it("starts an agent command in the Run tool window and says whether it started", async () => {
    const target = { kind: "container", id: "a".repeat(64) } as const;
    const request = {
      type: "agentRun",
      name: "_agent_test",
      command: "npm test",
      cwd: "/project",
      env: {},
      target,
    } as const;
    await handleMcpRequest(9, request);
    expect(mocks.execute).toHaveBeenCalledWith("run.agentStart", {
      name: "_agent_test",
      command: "npm test",
      cwd: "/project",
      env: {},
      target,
    });
    expect(mocks.respond).toHaveBeenCalledWith(9, true, null);
    mocks.execute.mockRejectedValueOnce(new Error("The command did not start"));
    await handleMcpRequest(10, request);
    expect(mocks.respond).toHaveBeenCalledWith(10, false, "The command did not start");
  });
  it("starts an agent's run configuration in the Run tool window and says whether it started", async () => {
    const config = { id: "server", name: "Server", kind: "shell", command: "npm run dev" };
    await handleMcpRequest(11, { type: "runConfiguration", config });
    expect(mocks.execute).toHaveBeenCalledWith("run.mcpStart", config);
    expect(mocks.respond).toHaveBeenCalledWith(11, true, null);
    mocks.execute.mockRejectedValueOnce(new Error("The run did not start"));
    await handleMcpRequest(12, { type: "runConfiguration", config });
    expect(mocks.respond).toHaveBeenCalledWith(12, false, "The run did not start");
  });
  it("starts an agent's configuration in Debug mode and answers with the session id", async () => {
    const config = { id: "server", name: "Server", kind: "shell", command: "npm run dev" };
    mocks.execute.mockImplementationOnce(async (_id, arg) =>
      (arg as { onStarted: (id: number) => void }).onStarted(42),
    );
    await handleMcpRequest(13, { type: "debugConfiguration", config });
    expect(mocks.execute).toHaveBeenCalledWith("debug.mcpStart", { config, onStarted: expect.any(Function) });
    expect(mocks.respondValue).toHaveBeenCalledWith(13, true, null, "42");
    mocks.execute.mockRejectedValueOnce(new Error("The debug session did not start"));
    await handleMcpRequest(14, { type: "debugConfiguration", config });
    expect(mocks.respondValue).toHaveBeenCalledWith(14, false, "The debug session did not start", null);
  });
  it("applies breakpoint edits in the window and reports errors", async () => {
    const breakpoint = { line: 3, enabled: true, condition: null, hitCondition: null, logMessage: null };
    const set = { type: "setBreakpoint", path: "/project/src/main.py", breakpoint } as const;
    await handleMcpRequest(15, set);
    expect(mocks.execute).toHaveBeenCalledWith("debug.mcpSetBreakpoint", set);
    expect(mocks.respond).toHaveBeenCalledWith(15, true, null);
    const remove = { type: "removeBreakpoints", path: "/project/src/main.py", line: 3 } as const;
    await handleMcpRequest(16, remove);
    expect(mocks.execute).toHaveBeenCalledWith("debug.mcpRemoveBreakpoints", remove);
    mocks.execute.mockRejectedValueOnce(new Error("No project window"));
    await handleMcpRequest(17, set);
    expect(mocks.respond).toHaveBeenCalledWith(17, false, "No project window");
    await handleMcpRequest(18, { type: "flushBreakpoints" });
    expect(mocks.execute).toHaveBeenCalledWith("debug.mcpFlushBreakpoints", undefined);
  });
});
