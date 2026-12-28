// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalSuggestion } from "@/bindings";
import type { CompletionPopupMode } from "@/platform/workflowSettings";
import { CommandCompletion } from "./commandCompletion";
import type { TypedWord } from "./commandLine";
import type { PromptEnd } from "./smartCommands";

const file = (name: string): TerminalSuggestion => ({ name, kind: "file" });

let term: Terminal;
let prompt: PromptEnd | null;
let mode: CompletionPopupMode;
let completion: CommandCompletion;
const send = vi.fn<(data: string) => void>();
const suggest = vi.fn<(word: TypedWord) => Promise<TerminalSuggestion[]>>();

const write = (data: string) => new Promise<void>((resolve) => term.write(data, resolve));
const settle = () => new Promise((resolve) => setTimeout(resolve, 90));
/** Types `text` and waits for the shell to echo it. */
const type = async (text: string) => {
  completion.input(text);
  await write(text === "\x7f" ? "\b \b" : text);
  await settle();
};
const names = () => completion.getState()?.items.map((i) => i.suggestion.name);

beforeEach(async () => {
  term = new Terminal({ allowProposedApi: true, cols: 40, rows: 6 });
  mode = "parameters";
  await write("$ ");
  prompt = { marker: term.registerMarker(0)!, x: 2 };
  suggest.mockReset().mockResolvedValue([file("main.rs"), file("mod.rs")]);
  send.mockReset();
  completion = new CommandCompletion(term, {
    prompt: () => prompt,
    syntax: () => "posix",
    mode: () => mode,
    suggest,
    send,
  });
});
afterEach(() => {
  completion.dispose();
  term.dispose();
});

describe("CommandCompletion", () => {
  it("opens for a parameter, not for the command or before a name is started", async () => {
    await type("cat");
    await type(" ");
    expect(suggest).not.toHaveBeenCalled();
    await type("m");
    expect(names()).toEqual(["main.rs", "mod.rs"]);
    expect(completion.getState()?.anchor).toEqual({ x: 6, y: 0 });
  });

  it("follows the setting; the shortcut opens it whatever it says", async () => {
    mode = "always";
    await type("m");
    expect(names()).toHaveLength(2);
    completion.close();
    mode = "never";
    await type("a");
    expect(completion.getState()).toBeNull();
    expect(completion.open()).toBe(true);
    await settle();
    expect(names()).toHaveLength(2);
  });

  it("does not open for output or a line recalled from the history", async () => {
    await write("cat m");
    await settle();
    completion.input("\x1b[A");
    await write("ore");
    await settle();
    expect(suggest).not.toHaveBeenCalled();
  });

  it("selects with the arrows and types the selected name", async () => {
    await type("cat m");
    expect(completion.key("ArrowDown")).toBe(true);
    expect(completion.getState()?.index).toBe(1);
    completion.key("ArrowDown");
    completion.key("ArrowUp");
    expect(completion.key("Enter")).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith("od.rs");
    expect(completion.getState()).toBeNull();
  });

  it("closes on Escape until more is typed, and leaves the keys to the shell while closed", async () => {
    await type("cat m");
    expect(completion.key("Escape")).toBe(true);
    for (const key of ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"]) expect(completion.key(key)).toBe(false);
    await type("a");
    expect(names()).toBeDefined();
  });

  it("leaves Enter to the shell when the text changed since the names were looked up", async () => {
    await type("cat m");
    completion.input("x");
    expect(completion.key("Enter")).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(completion.getState()).toBeNull();
  });

  it("stays closed when the name is typed in full", async () => {
    suggest.mockResolvedValue([file("src"), file("src-tauri")]);
    await type("cd src");
    expect(completion.getState()).toBeNull();
    completion.open();
    await settle();
    expect(names()).toEqual(["src-tauri"]);
  });

  it("drops an answer for text that has changed", async () => {
    let answer: (found: TerminalSuggestion[]) => void = () => {};
    suggest.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await type("cat m");
    await type("o");
    answer([file("late")]);
    await settle();
    expect(names()).toEqual(["main.rs", "mod.rs"]);
  });

  it("needs a prompt", async () => {
    prompt = null;
    expect(completion.open()).toBe(false);
    await type("cat m");
    expect(suggest).not.toHaveBeenCalled();
  });
});
