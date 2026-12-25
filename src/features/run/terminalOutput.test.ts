import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalOutput } from "./terminalOutput";

const QUERIES = "\x1b[6n\x1b[c\x1b[>c\x1b[?2026$p\x1b]11;?\x07\x1bP$q m\x1b\\";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function replay(output: TerminalOutput): string {
  let text = "";
  output.attach((d) => (text += d), vi.fn())();
  return text;
}

describe("TerminalOutput replay", () => {
  it("leaves out queries a terminal already answered", () => {
    const output = new TerminalOutput();
    const live: string[] = [];
    const detach = output.attach((d) => live.push(d), vi.fn());
    output.append({ kind: "stdout", text: QUERIES });
    expect(live).toEqual([QUERIES]);
    detach();
    expect(replay(output)).toBe("");
  });

  it("answers the start-up queries of a program whose console opens right after it", () => {
    const output = new TerminalOutput();
    output.append({ kind: "stdout", text: QUERIES });
    vi.advanceTimersByTime(300);
    expect(replay(output)).toBe(QUERIES);
    expect(replay(output)).toBe("");
  });

  it("leaves out queries nobody waits for any more, and keeps every other sequence", () => {
    const output = new TerminalOutput();
    output.append({ kind: "stdout", text: "a\x1b[6" });
    output.append({ kind: "stdout", text: "n\x1b[?1049h\x1b[31mb\x1b]0;title\x07" });
    vi.advanceTimersByTime(5000);
    output.append({ kind: "stdout", text: "\x1b[cc" });
    expect(replay(output)).toBe("a\x1b[?1049h\x1b[31mb\x1b]0;title\x07\x1b[cc");
  });
});
