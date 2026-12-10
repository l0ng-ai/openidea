import { expect, it } from "vitest";
import { createXterm } from "./xterm";

it("keeps the cursor, emoji and following text in the expected cells", async () => {
  const term = createXterm({});
  try {
    await new Promise<void>((resolve) => term.write("abc\u{1f424} |", resolve));
    const buffer = term.buffer.active;
    const line = buffer.getLine(buffer.cursorY)!;
    expect(line.getCell(3)?.getWidth()).toBe(2);
    expect(line.getCell(4)?.getWidth()).toBe(0);
    expect(line.getCell(5)?.getChars()).toBe(" ");
    expect(line.getCell(6)?.getChars()).toBe("|");
    expect(buffer.cursorX).toBe(7);
  } finally {
    term.dispose();
  }
});

it("selects text with plain mouse clicks while a program reports mouse events (#9387)", async () => {
  const term = createXterm({});
  try {
    expect(term.options.mouseEventsRequireAlt).toBe(true);
    await new Promise<void>((resolve) => term.write("\x1b[?1000h\x1b[?1006h", resolve));
    expect(term.modes.mouseTrackingMode).toBe("vt200");
    expect(term.options.mouseEventsRequireAlt).toBe(true);
  } finally {
    term.dispose();
  }
});
