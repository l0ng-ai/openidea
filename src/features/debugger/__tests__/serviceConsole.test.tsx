import { beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { commands } from "@/platform/ipc";
import { adoptSession, appendConsole, useDebug } from "../state";
import { DebugConsole, DebugServiceConsole } from "../ui/DebugConsole";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (index: number) => string | number }) => ({
    getTotalSize: () => count * 18,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: getItemKey(index), start: index * 18 })),
    measureElement: () => {},
    scrollToIndex: () => {},
  }),
}));

beforeEach(() => useDebug.setState({ sessions: {}, console: {}, active: null }));

it("shows the requested session without changing or following the active debugger", () => {
  adoptSession(1, { name: "one" });
  adoptSession(2, { name: "two" });
  appendConsole(1, "stdout", "service one\n");
  appendConsole(2, "stdout", "service two\n");
  useDebug.setState({ active: 2 });
  const view = render(<DebugServiceConsole sessionId={1} />);
  expect(screen.getByRole("log")).toHaveTextContent("service one");
  expect(screen.getByRole("log")).not.toHaveTextContent("service two");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(useDebug.getState().active).toBe(2);
  act(() => appendConsole(2, "stdout", "unrelated\n"));
  expect(screen.getByRole("log")).not.toHaveTextContent("unrelated");
  view.rerender(<DebugServiceConsole sessionId={2} />);
  expect(screen.getByRole("log")).toHaveTextContent("service two");
  expect(screen.getByRole("log")).not.toHaveTextContent("service one");
});

it("shares output and clearing with the interactive debugger console", () => {
  const session = adoptSession(1);
  appendConsole(1, "stdout", "shared log\n");
  render(
    <>
      <DebugServiceConsole sessionId={1} />
      <DebugConsole session={session} />
    </>,
  );
  expect(screen.getAllByRole("log").every((log) => log.textContent?.includes("shared log"))).toBe(true);
  expect(screen.getByRole("textbox", { name: "Debug console input" })).toBeEnabled();
  const clear = screen.getAllByRole("button", { name: "Clear Console" })[0]!;
  fireEvent.click(clear);
  for (const log of screen.getAllByRole("log")) expect(within(log).queryByText("shared log")).toBeNull();
  expect(useDebug.getState().console[1]).toEqual([]);
});

it("shows an empty state when its source has been cleared", () => {
  render(<DebugServiceConsole sessionId={99} />);
  expect(screen.getByText("No debug output available")).toBeTruthy();
  expect(screen.queryByRole("log")).toBeNull();
});

it("explains why a remote attached process may have no application logs", () => {
  adoptSession(1, {
    launch: {
      name: "remote",
      adapter: "java-debug",
      request: "attach",
      program: null,
      args: [],
      cwd: "/p",
      env: {},
      extraJson: null,
    },
  });
  render(<DebugServiceConsole sessionId={1} />);
  expect(screen.getByText("The attached process may not provide standard output to the debugger.")).toBeTruthy();
});

it("types at the debug prompt and keeps focus there for the next line", () => {
  const send = vi.spyOn(commands, "debugSendInput").mockResolvedValue({ status: "ok", data: null });
  const session = adoptSession(1, { programInput: true });
  appendConsole(1, "stdout", "> ");
  render(<DebugConsole session={session} />);
  const log = screen.getByRole("log");
  fireEvent.click(within(log).getByText(">"));
  const field = within(log).getByRole("textbox");
  expect(field).toHaveFocus();
  fireEvent.change(field, { target: { value: "  你好 " } });
  fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
  expect(send).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Enter" });
  expect(send).toHaveBeenCalledExactlyOnceWith(1, "  你好 \n");
  expect(field).toHaveValue("");
  act(() => appendConsole(1, "stdout", "  你好 \nnext:\n"));
  expect(field).toHaveFocus();
  fireEvent.keyDown(field, { key: "Enter" });
  expect(send).toHaveBeenLastCalledWith(1, "\n");
  send.mockRestore();
});

it("leaves focus in the output when an earlier line is clicked, so it doesn't jump to the prompt (#10666)", () => {
  const session = adoptSession(1, { programInput: true });
  appendConsole(1, "stdout", "first line\nsecond line\n> ");
  render(<DebugConsole session={session} />);
  const log = screen.getByRole("log");
  const field = within(log).getByRole("textbox");
  fireEvent.click(within(log).getByText("first line"));
  expect(field).not.toHaveFocus();
  fireEvent.click(within(log).getByText(">"));
  expect(field).toHaveFocus();
});

it("keeps program stdin in the inline prompt and switches it to evaluation when paused", () => {
  const session = adoptSession(1, { programInput: true });
  const view = render(<DebugConsole session={session} />);
  const log = screen.getByRole("log");
  const field = within(log).getByRole("textbox", { name: "Debug console input" });
  expect(screen.getAllByRole("textbox")).toHaveLength(1);
  fireEvent.keyDown(log, { key: "a" });
  expect(field).toHaveFocus();
  expect(field).toHaveValue("a");
  fireEvent.change(field, { target: { value: "abc" } });
  fireEvent.click(log);
  expect(field).toHaveValue("abc");
  view.rerender(<DebugConsole session={{ ...session, status: "paused" }} />);
  const pausedPrompt = within(log).getByRole("textbox", { name: "Debug console input" });
  expect(pausedPrompt).not.toBe(field);
  expect(pausedPrompt).toHaveValue("");
  view.rerender(<DebugServiceConsole sessionId={1} />);
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("keeps selected debug output available to copy instead of focusing program input", () => {
  const session = adoptSession(1, { programInput: true });
  appendConsole(1, "stdout", "select me");
  render(<DebugConsole session={session} />);
  const log = screen.getByRole("log");
  const selection = window.getSelection()!;
  selection.selectAllChildren(within(log).getByText("select me"));
  fireEvent.click(log);
  expect(within(log).getByRole("textbox")).not.toHaveFocus();
  expect(selection.toString()).toBe("select me");
  selection.removeAllRanges();
});
