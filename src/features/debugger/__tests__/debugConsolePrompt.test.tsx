import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const ipc = vi.hoisted(() => ({
  debugEvaluateIn: vi.fn(),
  debugSendInput: vi.fn(),
  debugCompletions: vi.fn(),
  debugVariables: vi.fn(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });
  ipc.debugEvaluateIn.mockImplementation(() =>
    ok({ name: "cfg", value: "{1: 2}", typeName: "dict", variablesReference: 0, evaluateName: "cfg" }),
  );
  ipc.debugSendInput.mockImplementation(() => ok(null));
  ipc.debugCompletions.mockImplementation(() => ok([]));
  ipc.debugVariables.mockImplementation(() =>
    ok([
      { name: "special variables", value: "", typeName: "", variablesReference: 8, evaluateName: null },
      { name: "function variables", value: "", typeName: "", variablesReference: 9, evaluateName: null },
      { name: "len()", value: "2", typeName: "int", variablesReference: 0, evaluateName: "len(cfg)" },
      { name: "'a'", value: "1", typeName: "int", variablesReference: 0, evaluateName: "cfg['a']" },
      { name: "'items'", value: "['x', 'y']", typeName: "list", variablesReference: 0, evaluateName: "cfg['items']" },
    ]),
  );
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      debugEvaluateIn: ipc.debugEvaluateIn,
      debugSendInput: ipc.debugSendInput,
      debugCompletions: ipc.debugCompletions,
      debugVariables: ipc.debugVariables,
      debugThreads: () => ok([{ id: 1, name: "main" }]),
      debugStackTrace: () =>
        ok([{ id: 7, name: "run", path: "/p/app.py", line: 3, column: 0, presentationHint: null }]),
    },
  };
});

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (index: number) => string | number }) => ({
    getTotalSize: () => count * 18,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: getItemKey(index),
        start: index * 18,
        size: 18,
      })),
    scrollToIndex: () => {},
    measureElement: () => {},
    measure: () => {},
  }),
}));

import { useProject } from "@/platform/project";
import { adoptSession, appendConsole, useDebug } from "../state";
import { DebugConsole } from "../ui/DebugConsole";

beforeEach(() => {
  localStorage.clear();
  useDebug.setState({ sessions: {}, console: {}, consoleDropped: {}, active: null });
  useProject.setState({ project: { root: "/p" } as never, settings: { console: {} } as never });
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const prompt = () => screen.getByRole("textbox", { name: "Debug console input" }) as HTMLTextAreaElement;

function paused() {
  return adoptSession(1, {
    adapter: "debugpy",
    status: "paused",
    stops: 1,
    selectedFrame: 7,
    selectedThread: 1,
    stoppedThread: 1,
    frames: [{ id: 7, name: "run", path: "/p/app.py", line: 3, column: 0, presentationHint: null }],
    threads: [{ id: 1, name: "main" }],
  });
}

describe("Debug console inline prompt", () => {
  it("renders the evaluation input as the last row of the transcript, not in a fixed footer", () => {
    paused();
    appendConsole(1, "stdout", "hello\n");
    const { container } = render(<DebugConsole session={useDebug.getState().sessions[1]!} />);
    const log = screen.getByRole("log");
    const field = within(log).getByRole("textbox", { name: "Debug console input" });
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    expect(field.closest("[data-index]")?.getAttribute("data-index")).toBe("1");
    expect(container.querySelectorAll("[data-index]")).toHaveLength(2);
    expect(container.querySelector("[data-console-footer]")).toBeNull();
  });

  it("submits an expression from the inline prompt and keeps focus there", async () => {
    paused();
    const view = render(<DebugConsole session={useDebug.getState().sessions[1]!} />);
    const field = prompt();
    field.focus();
    fireEvent.change(field, { target: { value: "cfg" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(ipc.debugEvaluateIn).toHaveBeenCalledWith(1, 7, "cfg", "repl"));
    await waitFor(() =>
      expect(
        useDebug
          .getState()
          .console[1]?.map((line) => line.text)
          .join(""),
      ).toBe("> cfg\n{1: 2}\n"),
    );
    const same = within(screen.getByRole("log")).getByRole("textbox", { name: "Debug console input" });
    expect(same).toBe(field);
    expect(same).toHaveValue("");
    expect(same).toHaveFocus();
    view.unmount();
  });

  it("supports multiline input: Shift+Enter does not submit, Enter submits the whole expression", async () => {
    paused();
    render(<DebugConsole session={useDebug.getState().sessions[1]!} />);
    const field = prompt();
    fireEvent.change(field, { target: { value: "x = (\n    1\n)" } });
    fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
    expect(ipc.debugEvaluateIn).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(ipc.debugEvaluateIn).toHaveBeenCalledWith(1, 7, "x = (\n    1\n)", "repl"));
  });

  it("replays earlier expressions with Up and Down in the inline prompt", async () => {
    paused();
    render(<DebugConsole session={useDebug.getState().sessions[1]!} />);
    const field = prompt();
    fireEvent.change(field, { target: { value: "cfg" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(useDebug.getState().console[1]).toHaveLength(2));
    expect(field).toHaveValue("");
    fireEvent.keyDown(field, { key: "ArrowUp" });
    expect(field).toHaveValue("cfg");
    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(field).toHaveValue("");
  });

  it("prints an evaluated object result as plain, non-interactive output", async () => {
    paused();
    ipc.debugEvaluateIn.mockImplementationOnce(() =>
      Promise.resolve({
        status: "ok" as const,
        data: { name: "cfg", value: "{'a': 1}", typeName: "dict", variablesReference: 9, evaluateName: "cfg" },
      }),
    );
    render(<DebugConsole session={useDebug.getState().sessions[1]!} />);
    const field = prompt();
    field.focus();
    fireEvent.change(field, { target: { value: "cfg" } });
    fireEvent.keyDown(field, { key: "Enter" });
    const log = screen.getByRole("log");
    await waitFor(() => expect(log).toHaveTextContent("{'a': 1}"));
    // A result is only printed: no inspect button, no variable tree, and hover/click leaves it alone.
    expect(within(log).queryByRole("button")).toBeNull();
    const resultRow = log.querySelectorAll("[data-index]")[1]!;
    fireEvent.mouseEnter(resultRow);
    fireEvent.click(resultRow);
    fireEvent.mouseLeave(resultRow);
    expect(screen.queryByRole("tree")).toBeNull();
    expect(field).toHaveFocus();
  });

  it("shows the selected variable as an inline value tree under the prompt", async () => {
    paused();
    ipc.debugEvaluateIn.mockImplementationOnce(() =>
      Promise.resolve({
        status: "ok" as const,
        data: {
          name: "cfg",
          value: "{'a': 1, 'b': 2}",
          typeName: "dict",
          variablesReference: 7,
          evaluateName: "cfg",
        },
      }),
    );
    render(<DebugConsole session={useDebug.getState().sessions[1]!} />);
    const field = prompt();
    field.focus();
    fireEvent.change(field, { target: { value: "cfg" } });
    field.setSelectionRange(0, 3);
    fireEvent.select(field);

    const tree = await screen.findByRole("tree", { name: "cfg" });
    await waitFor(() => expect(tree).toHaveTextContent("{dict: 2}"));
    expect(tree).toHaveTextContent("{'a': 1, 'b': 2}");
    // Selecting a variable starts with its summary collapsed; one click on the summary expands it.
    expect(within(tree).getByRole("treeitem")).toHaveAttribute("aria-expanded", "false");
    expect(within(tree).getAllByRole("treeitem")).toHaveLength(1);
    expect(tree.closest("[data-expanded]")).toBeNull();
    fireEvent.click(within(tree).getByRole("treeitem"));
    await waitFor(() => expect(within(tree).getByRole("treeitem")).toHaveAttribute("aria-expanded", "true"));
    await waitFor(() => expect(tree.closest("[data-expanded]")).not.toBeNull());
    await waitFor(() => expect(tree).toHaveTextContent("{list: 2}"));
    expect(tree).toHaveTextContent("__len__");
    // debugpy's member groups are not fields of the value, as PyCharm's value view shows it.
    expect(tree).not.toHaveTextContent("special variables");
    expect(tree).not.toHaveTextContent("function variables");
    expect(tree).not.toHaveTextContent("len()");
    // The tree's row follows the prompt row in the transcript.
    const index = (el: Element | null) => Number(el?.closest("[data-index]")?.getAttribute("data-index"));
    expect(index(tree)).toBe(index(field) + 1);
    // The virtualized value row is placed after the earlier rows, not left at the top of the transcript.
    expect((tree.closest("[data-index]") as HTMLElement).style.transform).toContain("translateY(");
    expect(field).toHaveFocus();
    expect(ipc.debugEvaluateIn).toHaveBeenCalledWith(1, 7, "cfg", "hover");
    expect(ipc.debugEvaluateIn).toHaveBeenCalledTimes(1);
  });

  it("evaluates only variable selections and clears the hint when the selection collapses", async () => {
    paused();
    render(<DebugConsole session={useDebug.getState().sessions[1]!} />);
    const field = prompt();
    fireEvent.change(field, { target: { value: "a + b" } });
    field.setSelectionRange(0, 5);
    fireEvent.select(field);
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 260)));
    expect(ipc.debugEvaluateIn).not.toHaveBeenCalled();
    expect(screen.queryByRole("tree")).toBeNull();

    fireEvent.change(field, { target: { value: "cfg" } });
    field.setSelectionRange(0, 3);
    fireEvent.select(field);
    await screen.findByRole("tree", { name: "cfg" });
    field.setSelectionRange(2, 2);
    fireEvent.select(field);
    await waitFor(() => expect(screen.queryByRole("tree")).toBeNull());
  });

  it("only shows the value of the current selection", async () => {
    paused();
    let resolveFirst!: (value: unknown) => void;
    ipc.debugEvaluateIn
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(() =>
        Promise.resolve({
          status: "ok" as const,
          data: { name: "n", value: "1", typeName: "int", variablesReference: 0, evaluateName: "n" },
        }),
      );
    render(<DebugConsole session={useDebug.getState().sessions[1]!} />);
    const field = prompt();
    fireEvent.change(field, { target: { value: "cfg + n" } });
    field.setSelectionRange(0, 3);
    fireEvent.select(field);
    await waitFor(() => expect(ipc.debugEvaluateIn).toHaveBeenCalledTimes(1));
    field.setSelectionRange(6, 7);
    fireEvent.select(field);
    const tree = await screen.findByRole("tree", { name: "n" });
    await waitFor(() => expect(tree).toHaveTextContent("1"));

    await act(async () => {
      resolveFirst({
        status: "ok",
        data: { name: "cfg", value: "{'a': 1}", typeName: "dict", variablesReference: 0, evaluateName: "cfg" },
      });
    });
    expect(screen.getByRole("tree", { name: "n" })).toHaveTextContent("1");
    expect(screen.queryByRole("tree", { name: "cfg" })).toBeNull();
  });

  it("clears the inline value tree when the session resumes", async () => {
    paused();
    const view = render(<DebugConsole session={useDebug.getState().sessions[1]!} />);
    const field = prompt();
    fireEvent.change(field, { target: { value: "cfg" } });
    field.setSelectionRange(0, 3);
    fireEvent.select(field);
    await screen.findByRole("tree", { name: "cfg" });
    view.rerender(<DebugConsole session={{ ...useDebug.getState().sessions[1]!, status: "running" }} />);
    await waitFor(() => expect(screen.queryByRole("tree")).toBeNull());
  });

  it("closes the value summary and tree when clicking outside it, but not inside it or the prompt", async () => {
    paused();
    render(<DebugConsole session={useDebug.getState().sessions[1]!} />);
    const field = prompt();
    field.focus();
    fireEvent.change(field, { target: { value: "cfg" } });
    field.setSelectionRange(0, 3);
    fireEvent.select(field);
    const tree = await screen.findByRole("tree", { name: "cfg" });
    fireEvent.pointerDown(within(tree).getByRole("treeitem"));
    expect(screen.queryByRole("tree", { name: "cfg" })).not.toBeNull();
    fireEvent.pointerDown(field);
    expect(screen.queryByRole("tree", { name: "cfg" })).not.toBeNull();
    // The empty area beside the narrowed value panel is outside the value viewer.
    fireEvent.pointerDown(tree.closest("[data-index]")!);
    await waitFor(() => expect(screen.queryByRole("tree")).toBeNull());
  });
});
