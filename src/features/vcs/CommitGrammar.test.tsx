import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { GrammarProblem } from "@/bindings";

const grammarCheckText = vi.hoisted(() => vi.fn());
const cancelRequest = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, grammarCheckText, cancelRequest } };
});
import { CommitGrammar, offsetAt } from "./CommitGrammar";

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

// "Pass the\r\nthe value": the repetition spans the line break.
const repeated: GrammarProblem = {
  range: { start: { line: 0, col: 5 }, end: { line: 1, col: 3 } },
  text: "the\nthe",
  rule: "RepeatedWords",
  message: "Did you mean to repeat this word?",
  fixes: [{ range: { start: { line: 0, col: 5 }, end: { line: 1, col: 3 } }, text: "the" }],
  unknownWord: false,
};

async function shown(message: string, problems: GrammarProblem[]) {
  vi.useFakeTimers();
  grammarCheckText.mockResolvedValue({ status: "ok", data: problems });
  const onChange = vi.fn();
  const view = render(<CommitGrammar message={message} onChange={onChange} />);
  await act(() => vi.advanceTimersByTimeAsync(600));
  return { onChange, view };
}

it("applies a fix across a CRLF line break of the message", async () => {
  const { onChange } = await shown("Pass the\r\nthe value", [repeated]);
  expect(grammarCheckText).toHaveBeenCalledWith("Pass the\r\nthe value", expect.any(Number));
  fireEvent.click(screen.getByText("Replace with 'the'"));
  expect(onChange).toHaveBeenCalledWith("Pass the value");
});

it("does not apply a fix to text that changed since the check", async () => {
  const { onChange } = await shown("Pass the\nthe value", [{ ...repeated, text: "the\nthem" }]);
  fireEvent.click(screen.getByText("Replace with 'the'"));
  expect(onChange).not.toHaveBeenCalled();
});

it("hides the problems of an older message and lists at most five", async () => {
  const many = Array.from({ length: 7 }, (_, i) => ({ ...repeated, rule: `R${i}`, fixes: [] }));
  const { view } = await shown("Pass the\nthe value", many);
  expect(screen.getAllByText("Disable rule")).toHaveLength(5);
  expect(screen.getByText("2 more grammar problems")).toBeTruthy();
  view.rerender(<CommitGrammar message="Changed" onChange={() => {}} />);
  expect(screen.queryByText("Disable rule")).toBeNull();
  expect(offsetAt("a\r\nb", { line: 1, col: 1 })).toBe(4);
});
