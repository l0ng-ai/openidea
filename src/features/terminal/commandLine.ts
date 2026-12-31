/**
 * The word being typed at a shell prompt, and what to type for a suggestion to take its place.
 * Reads as much of the shell's syntax as that needs: quotes, escapes and where a command starts.
 */
import type { IBufferCell, Terminal } from "@xterm/xterm";
import type { TerminalSuggestion } from "@/bindings";
import { quoteForShell } from "./quote";
import { suggested, type PromptEnd } from "./smartCommands";

export type ShellSyntax = "posix" | "fish" | "cmd";

export interface TypedWord {
  /** As typed, with its quotes. */
  raw: string;
  /** As the shell reads it; `~/` stays, and cmd's `\` is a `/`. */
  value: string;
  /** It names the program to run. */
  command: boolean;
  /** Only folders fit (`cd`). */
  directoriesOnly: boolean;
}

/** Words a command follows. */
const BEFORE_COMMAND = new Set(
  "! { and begin builtin command do elif else env exec if not nohup or sudo then time until while".split(" "),
);
const BEFORE_CMD_COMMAND = new Set(["call", "do", "else"]);
const FOLDER_COMMANDS = new Set(["cd", "pushd", "rmdir"]);
const CMD_FOLDER_COMMANDS = new Set(["cd", "chdir", "pushd", "rd", "rmdir"]);
const ASSIGNMENT = /^\w+=/;

/**
 * Whether `next`, the cell at the cursor, continues the text typed before it. An autosuggestion there
 * is grey, or in whatever colour the user's theme gives it: another one than the typed text's.
 */
function typedText(next: IBufferCell | undefined, previous: IBufferCell | undefined): boolean {
  if (!next?.getChars().trim() || suggested(next)) return false;
  if (!previous?.getChars().trim()) return next.isFgDefault();
  return next.getFgColorMode() === previous.getFgColorMode() && next.getFgColor() === previous.getFgColor();
}

/**
 * The text between the prompt and the cursor, across wrapped rows. Null when the cursor is not at
 * the end of a word of a one-line command.
 */
export function textBeforeCursor(term: Terminal, prompt: PromptEnd): string | null {
  const buf = term.buffer.active;
  const first = prompt.marker.line;
  if (buf.type !== "normal" || prompt.marker.isDisposed || first < 0) return null;
  const cursorY = buf.baseY + buf.cursorY;
  if (cursorY < first || (cursorY === first && buf.cursorX < prompt.x)) return null;
  const row = buf.getLine(cursorY);
  if (row && typedText(row.getCell(buf.cursorX), row.getCell(buf.cursorX - 1))) return null;
  let text = "";
  for (let y = first; y <= cursorY; y++) {
    const line = buf.getLine(y);
    if (!line || (y > first && !line.isWrapped)) return null;
    text += line.translateToString(false, y === first ? prompt.x : 0, y === cursorY ? buf.cursorX : line.length);
  }
  return text;
}

/**
 * The word `line` ends in; empty after a blank. Null when only the shell can tell what it is
 * (variables, substitutions, wildcards) or nothing here completes it (comments, options but in fish).
 */
export function typedWord(line: string, syntax: ShellSyntax): TypedWord | null {
  if (syntax === "cmd") return typedCmdWord(line);
  let command = true;
  let program = "";
  let start = 0;
  let value = "";
  let quote = "";
  let known = true;

  const next = (at: number) => {
    start = at;
    value = "";
    known = true;
  };
  const endWord = (at: number) => {
    if (at > start && command && !BEFORE_COMMAND.has(value) && !ASSIGNMENT.test(value)) {
      command = false;
      program = value;
    }
    next(at + 1);
  };

  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      const escapable = quote === '"' ? (syntax === "fish" ? '"$\\' : '"$\\`') : syntax === "fish" ? "'\\" : "";
      if (c === quote) quote = "";
      else if (c === "\\" && i + 1 < line.length && escapable.includes(line[i + 1]!)) value += line[++i]!;
      else {
        if (quote === '"' && (c === "$" || (c === "`" && syntax === "posix"))) known = false;
        value += c;
      }
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "\\") {
      // A trailing backslash waits for the character it escapes.
      if (i + 1 === line.length) known = false;
      else value += line[++i]!;
    } else if (/\s/.test(c)) endWord(i);
    else if (/[|&;()]/.test(c)) {
      next(i + 1);
      command = true;
    } else if (/[<>]/.test(c)) {
      next(i + 1);
      command = false;
      program = "";
    } else if (c === "#" && i === start) return null;
    else {
      if (/[$`*?[{]/.test(c)) known = false;
      value += c;
    }
  }

  const raw = line.slice(start);
  const home = raw.startsWith("~/");
  if (!known || (value.startsWith("-") && syntax !== "fish") || (command && ASSIGNMENT.test(value))) return null;
  // `~user`, and a quoted `~` that is a file's name.
  if (value.startsWith("~") && !home) return null;
  return { raw, value, command, directoriesOnly: FOLDER_COMMANDS.has(program) && !command };
}

/** cmd only quotes with `"`, escapes with `^`, and starts options with `/`. */
function typedCmdWord(line: string): TypedWord | null {
  let command = true;
  let program = "";
  let start = 0;
  let value = "";
  let quoted = false;
  let known = true;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === '"') quoted = !quoted;
    // cmd expands these inside quotes too.
    else if (/[%!*?]/.test(c)) known = false;
    else if (quoted) value += c;
    else if (c === "^") {
      if (i + 1 === line.length) known = false;
      else value += line[++i]!;
    } else if (/[\s,;=|&()<>]/.test(c)) {
      if (/[|&()]/.test(c)) command = true;
      else if (/[<>]/.test(c)) {
        command = false;
        program = "";
      } else if (i > start && command && !BEFORE_CMD_COMMAND.has(value.toLowerCase())) {
        command = false;
        program = value.toLowerCase();
      }
      start = i + 1;
      value = "";
      known = true;
    } else value += c;
  }
  if (!known || /^[-/~]/.test(value)) return null;
  const directoriesOnly = !command && CMD_FOLDER_COMMANDS.has(program);
  return { raw: line.slice(start), value: value.replaceAll("\\", "/"), command, directoriesOnly };
}

/** The part of the word a suggestion's name continues. */
export const lastPart = (word: TypedWord) => word.value.slice(word.value.lastIndexOf("/") + 1);

/**
 * The keys that put `suggestion` in the place of `word`, or null when it cannot be typed safely.
 * Quoted for the shell, so a file's name is never read as anything else.
 */
export function completionInput(word: TypedWord, suggestion: TerminalSuggestion, syntax: ShellSyntax): string | null {
  const folder = word.value.slice(0, word.value.length - lastPart(word).length);
  const path = `${folder}${suggestion.name}${suggestion.kind === "directory" ? "/" : ""}`;
  let text: string;
  try {
    if (syntax === "cmd") text = cmdPath(`${folder}${suggestion.name}`, suggestion.kind === "directory");
    else if (path.startsWith("~/")) text = `~/${quoteForShell(path.slice(2), syntax)}`;
    // The quoting takes a leading `-` for a file's name.
    else if (suggestion.kind === "argument" && /^-[\w=/.,:+-]*$/.test(path)) text = path;
    // A file's name such as `-rf` would be an option, `~a` another user's folder.
    else text = quoteForShell(suggestion.kind !== "argument" && /^[-~]/.test(path) ? `./${path}` : path, syntax);
  } catch {
    return null;
  }
  if (text.startsWith(word.raw)) return text.slice(word.raw.length);
  // Shells don't agree on how many characters Backspace takes off a combined one.
  if (/[\p{M}\u200d]/u.test(word.raw)) return null;
  return "\x7f".repeat([...word.raw].length) + text;
}

function cmdPath(path: string, directory: boolean): string {
  const text = quoteForShell((path.startsWith("-") ? `./${path}` : path).replaceAll("/", "\\"), "cmd");
  // Many programs read `\"` as a quote in the name.
  return directory && !text.endsWith('"') ? `${text}\\` : text;
}
