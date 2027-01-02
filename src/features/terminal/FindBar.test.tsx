import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openTerminalFind, TerminalFindBar, useTerminalFind } from "./FindBar";

const session = vi.hoisted(() => ({
  find: vi.fn(),
  clearSearch: vi.fn(),
  focus: vi.fn(),
  onSearchResults: () => () => {},
  term: { onRender: () => ({ dispose: () => {} }) },
}));
vi.mock("./store", () => ({ activeSession: () => session }));

beforeEach(() => {
  vi.useFakeTimers();
  useTerminalFind.setState({ ...useTerminalFind.getInitialState(), open: true });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

function search() {
  render(<TerminalFindBar sessionKey="shell" />);
  return screen.getByRole("textbox", { name: "Find in terminal" });
}

it("searches the scrollback once for a burst of typing", () => {
  const field = search();
  for (const value of ["g", "ge", "get"]) {
    fireEvent.change(field, { target: { value } });
    act(() => vi.advanceTimersByTime(40));
  }
  expect(session.find).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(250));
  expect(session.find).toHaveBeenCalledExactlyOnceWith("get", expect.anything(), "next", true);
});

it("navigates immediately without replaying the pending incremental search", () => {
  const field = search();
  fireEvent.change(field, { target: { value: "needle" } });
  fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
  expect(session.find).toHaveBeenCalledExactlyOnceWith("needle", expect.anything(), "previous");
  act(() => vi.advanceTimersByTime(250));
  expect(session.find).toHaveBeenCalledTimes(1);
});

it("cancels a pending search when cleared or closed", () => {
  const field = search();
  for (const value of ["first", "", "second"]) {
    fireEvent.change(field, { target: { value } });
    if (!value) act(() => vi.advanceTimersByTime(250));
  }
  fireEvent.keyDown(field, { key: "Escape" });
  act(() => vi.advanceTimersByTime(250));
  expect(session.find).not.toHaveBeenCalled();
  expect(session.focus).toHaveBeenCalledOnce();
});

it("searches a terminal editor tab's own session, and only that tab shows the bar (#11720)", () => {
  const own = {
    ...session,
    find: vi.fn(),
    clearSearch: vi.fn(),
    focus: vi.fn(),
    isSearchSelection: false,
    term: { ...session.term, getSelection: () => "" },
  };
  useTerminalFind.setState({ open: false });
  render(
    <>
      <TerminalFindBar sessionKey="shell" />
      <TerminalFindBar sessionKey="cli" session={own as never} />
    </>,
  );
  act(() => openTerminalFind(own as never));
  const field = screen.getByRole("textbox", { name: "Find in terminal" });
  fireEvent.change(field, { target: { value: "needle" } });
  act(() => vi.advanceTimersByTime(250));
  expect(own.find).toHaveBeenCalledExactlyOnceWith("needle", expect.anything(), "next", true);
  expect(session.find).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Escape" });
  expect(own.focus).toHaveBeenCalledOnce();
  expect(screen.queryByRole("textbox", { name: "Find in terminal" })).toBeNull();
});
