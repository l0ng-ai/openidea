// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalSuggestion } from "@/bindings";
import type { CompletionPopupMode } from "@/platform/workflowSettings";
import { CommandCompletion } from "./commandCompletion";
import type { ShellSyntax, TypedWord } from "./commandLine";
import type { ShellCompletion } from "./powershellCompletion";
import type { PromptEnd } from "./smartCommands";

const file = (name: string): TerminalSuggestion => ({ name, kind: "file", description: null });

let term: Terminal;
let prompt: PromptEnd | null;
let mode: CompletionPopupMode;
let syntax: ShellSyntax;
let completion: CommandCompletion;
const send = vi.fn<(data: string) => void>();
const history = vi.fn<(line: string) => Promise<string[] | null>>();
const suggest = vi.fn<(word: TypedWord) => Promise<TerminalSuggestion[]>>();
const ask = vi.fn<(line: string, mode: string) => Promise<ShellCompletion> | null>();

const write = (data: string) => new Promise<void>((resolve) => term.write(data, resolve));
const settle = () => new Promise((resolve) => setTimeout(resolve, 90));
/** Types `text` and waits for the shell to echo it. */
const type = async (text: string) => {
  completion.input(text);
  await write(text === "\x7f" ? "\b \b" : text);
  await settle();
};
const names = () => completion.getState()?.items.map((i) => i.name);

beforeEach(async () => {
  term = new Terminal({ allowProposedApi: true, cols: 40, rows: 6 });
  mode = "parameters";
  syntax = "posix";
  await write("$ ");
  prompt = { marker: term.registerMarker(0)!, x: 2 };
  suggest.mockReset().mockResolvedValue([file("main.rs"), file("mod.rs")]);
  history.mockReset().mockResolvedValue([]);
  send.mockReset();
  ask.mockReset().mockReturnValue(null);
  completion = new CommandCompletion(term, {
    prompt: () => prompt,
    syntax: () => syntax,
    mode: () => mode,
    suggest,
    ask,
    history,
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

  it("shows past commands on the shortcut only, and types the rest of one", async () => {
    history.mockResolvedValue(["cat main.rs | wc", "cat mod.rs"]);
    await type("cat m");
    expect(names()).toEqual(["main.rs", "mod.rs"]);
    expect(history).not.toHaveBeenCalled();
    completion.open();
    await settle();
    expect(names()).toEqual(["main.rs", "mod.rs", "cat main.rs | wc", "cat mod.rs"]);
    completion.select(2);
    completion.key("Enter");
    expect(send).toHaveBeenCalledExactlyOnceWith("ain.rs | wc");
  });

  it("lists past commands first where a command starts, and for words only the shell can read", async () => {
    history.mockResolvedValue(["make all"]);
    await type("ma");
    completion.open();
    await settle();
    expect(names()).toEqual(["make all", "main.rs", "mod.rs"]);
    completion.close();
    history.mockResolvedValue(["ma $HOME/x"]);
    await type(" $HO");
    expect(completion.getState()).toBeNull();
    completion.open();
    await settle();
    expect(names()).toEqual(["ma $HOME/x"]);
  });

  it("knows the commands run here, unless the shell keeps no history", async () => {
    const run = async (command: string) => {
      await type(command);
      completion.input("\r");
      await write("\r\n$ ");
      prompt = { marker: term.registerMarker(0)!, x: 2 };
    };
    suggest.mockResolvedValue([]);
    history.mockResolvedValue(["ls -l"]);
    await run("ls -a");
    await run("ls -l");
    await run(" ls secret");
    await run("ls -a");
    await type("ls");
    completion.open();
    await settle();
    expect(names()).toEqual(["ls -a", "ls -l"]);
    history.mockResolvedValue(null);
    completion.open();
    await settle();
    expect(completion.getState()).toBeNull();
  });

  it("opens for long options in fish, but not for ones that are complete as typed", async () => {
    syntax = "fish";
    suggest.mockResolvedValue([{ name: "--all", kind: "argument", description: "Show hidden" }]);
    await type("ls -la");
    expect(completion.getState()).toBeNull();
    await type(" --a");
    expect(names()).toEqual(["--all"]);
  });

  it("shows what a shell that completes the line itself offers, and past commands on the shortcut", async () => {
    const item = { name: "-Recurse", kind: "argument" as const, description: null, input: "urse" };
    ask.mockImplementation(async (line) => ({ line, typed: 4, items: [item] }));
    history.mockResolvedValue(["ls -Rec -File"]);
    await type("ls -Rec");
    expect(ask).toHaveBeenLastCalledWith("ls -Rec", "parameters");
    expect(names()).toEqual(["-Recurse"]);
    expect(completion.getState()?.anchor).toEqual({ x: 5, y: 0 });
    completion.accept(0);
    expect(send).toHaveBeenCalledWith("urse");

    completion.open();
    await settle();
    expect(ask).toHaveBeenLastCalledWith("ls -Rec", "shortcut");
    expect(names()).toEqual(["-Recurse", "ls -Rec -File"]);
    expect(suggest).not.toHaveBeenCalled();
  });
});
