import { afterEach, describe, expect, it } from "vitest";
import { Vim } from "@replit/codemirror-vim";
import { useLineNumberOptions, shownLineNumbers } from "@/editor/core/cm/lineNumberOptions";
import { applyRcCommands, setLineNumberOptionsActive } from "../engine";
import { parseVimrc } from "../rc";

const apply = (rc: string) => applyRcCommands(parseVimrc(rc).commands);
const absolute = { lineNumbers: true, lineNumberMode: "absolute" };

afterEach(() => {
  apply("");
  setLineNumberOptionsActive(false);
});

describe("Vim number / relativenumber (#7341)", () => {
  it("reads both options from an rc file instead of reporting them as ignored", () => {
    const rc = parseVimrc("set number relativenumber\nset nonu\nset rnu");
    expect(rc.ignored).toEqual([]);
    expect(rc.commands.map((c) => c.kind === "set" && [c.name, c.value])).toEqual([
      ["number", true],
      ["relativenumber", true],
      ["nu", false],
      ["rnu", true],
    ]);
  });

  it("sets every editor's line numbers over Settings while Vim mode is on", () => {
    setLineNumberOptionsActive(true);
    expect(apply("set relativenumber")).toEqual([]);
    // `number` is unset and follows Settings (absolute numbers on): hybrid, as in IdeaVim.
    expect(shownLineNumbers(absolute)).toEqual({ lineNumbers: true, lineNumberMode: "hybrid" });
    apply("set nonumber relativenumber");
    expect(shownLineNumbers(absolute)).toEqual({ lineNumbers: true, lineNumberMode: "relative" });
    apply("set nonu nornu");
    expect(shownLineNumbers(absolute).lineNumbers).toBe(false);
    apply("set rnu");
    expect(shownLineNumbers({ lineNumbers: false, lineNumberMode: "absolute" }).lineNumberMode).toBe("relative");
  });

  it("follows Settings again when the rc file no longer sets them or Vim mode turns off", () => {
    setLineNumberOptionsActive(true);
    apply("set rnu");
    expect(useLineNumberOptions.getState().options).toEqual({ relativenumber: true });
    apply("set tw=80");
    expect(useLineNumberOptions.getState().options).toBeNull();
    apply("set rnu");
    setLineNumberOptionsActive(false);
    expect(useLineNumberOptions.getState().options).toBeNull();
    expect(shownLineNumbers(absolute)).toBe(absolute);
    setLineNumberOptionsActive(true);
    expect(useLineNumberOptions.getState().options).toEqual({ relativenumber: true });
  });

  it("reads an unset option from Settings", () => {
    setLineNumberOptionsActive(true);
    expect(Vim.getOption("number")).toBe(true);
    expect(Vim.getOption("relativenumber")).toBe(false);
    apply("set nu rnu");
    expect(Vim.getOption("rnu")).toBe(true);
  });
});
