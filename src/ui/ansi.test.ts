import { describe, expect, it } from "vitest";
import { AnsiStream, stripAnsi } from "./ansi";

const parse = (text: string) => new AnsiStream().parse(text);

describe("ANSI control sequences with colon and private parameters", () => {
  it("reads colon-separated SGR colours and underline styles", () => {
    expect(parse("a\x1b[38:2::255:0:0mred\x1b[0m b")).toEqual([
      { text: "a" },
      { text: "red", fg: "rgb(255, 0, 0)" },
      { text: " b" },
    ]);
    // Without the colour space id, and the 256-colour form.
    expect(parse("\x1b[48:2:0:128:255mx\x1b[38:5:196my")).toEqual([
      { text: "x", bg: "rgb(0, 128, 255)" },
      { text: "y", fg: "rgb(255, 0, 0)", bg: "rgb(0, 128, 255)" },
    ]);
    expect(parse("\x1b[4:3mcurly\x1b[4:0m plain")).toEqual([{ text: "curly", underline: true }, { text: " plain" }]);
  });

  it("keeps the semicolon parameters next to colon ones", () => {
    expect(parse("\x1b[1;38:5:2mx")).toEqual([{ text: "x", bold: true, fg: "var(--ansi-green)" }]);
  });

  it("drops colon parameters it has no style for without resetting the current one", () => {
    expect(parse("\x1b[31ma\x1b[58:2::1:2:3mb\x1b[1;58:5:9mc")).toEqual([
      { text: "ab", fg: "var(--ansi-red)" },
      { text: "c", fg: "var(--ansi-red)", bold: true },
    ]);
  });

  it("drops colon colours with missing components", () => {
    expect(parse("\x1b[31ma\x1b[38:5mb\x1b[38:2:1:2mc\x1b[48:2::1::3md")).toEqual([
      { text: "abcd", fg: "var(--ansi-red)" },
    ]);
  });

  it("keeps an empty parameter next to a dropped colon one as a reset", () => {
    expect(parse("\x1b[1ma\x1b[;58:5:9mb\x1b[4mc\x1b[4:md")).toEqual([
      { text: "a", bold: true },
      { text: "b" },
      { text: "c", underline: true },
      { text: "d" },
    ]);
  });

  it("drops SGR-final sequences with intermediate bytes or private markers anywhere", () => {
    expect(parse("\x1b[1ma\x1b[1 mb\x1b[38:5:1?mc\x1b[1;?md")).toEqual([{ text: "abcd", bold: true }]);
    expect(stripAnsi("a\x1b[1 mb\x1b[1;?mc")).toBe("abc");
  });

  it("drops sequences with private parameters", () => {
    expect(parse("a\x1b[>4;2mb\x1b[=5uc\x1b[<ud")).toEqual([{ text: "abcd" }]);
    expect(parse("\x1b[1ma\x1b[>4mb")).toEqual([{ text: "ab", bold: true }]);
  });

  it("joins a colon sequence cut between chunks", () => {
    const stream = new AnsiStream();
    expect([...stream.parse("a\x1b[38:2:"), ...stream.parse(":0:0:255mb")]).toEqual([
      { text: "a" },
      { text: "b", fg: "rgb(0, 0, 255)" },
    ]);
  });

  it("strips colon and private sequences from plain text", () => {
    expect(stripAnsi("a\x1b[4:3mb\x1b[38:2::1:2:3mc\x1b[>4;2md\x1b[<ue\x1b[0m")).toBe("abcde");
  });
});
