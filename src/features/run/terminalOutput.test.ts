import { describe, expect, it, vi } from "vitest";
import { TerminalOutput } from "./terminalOutput";

describe("TerminalOutput replay", () => {
  it("forwards terminal queries live but drops them from replay", () => {
    const output = new TerminalOutput();
    const live: string[] = [];
    const detach = output.attach((d) => live.push(d), vi.fn());

    output.append({ kind: "stdout", text: "\x1b[6n\x1b[c" });
    expect(live).toEqual(["\x1b[6n\x1b[c"]);
    detach();

    const replayed: string[] = [];
    output.attach((d) => replayed.push(d), vi.fn());
    expect(replayed).toEqual([]);
  });

  it("strips queries split across chunks without losing other escape sequences", () => {
    const output = new TerminalOutput();
    output.append({ kind: "stdout", text: "a\x1b[6" });
    output.append({ kind: "stdout", text: "n\x1b[>c\x1b[?1049hb" });

    const replayed: string[] = [];
    output.attach((d) => replayed.push(d), vi.fn());
    expect(replayed.join("")).toBe("a\x1b[?1049hb");
  });
});
