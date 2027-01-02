/** Pure composer helpers: `@` / `/` completion, attachments, history recall, settings. */
import type {
  AgentCapabilities,
  AgentCommand,
  AgentCommandChoice,
  AgentConfigOption,
  AgentContextCategory,
  AgentCost,
  AgentEntry,
  AgentImage,
  AgentLimit,
  AgentPrompt,
  AgentRetry,
  AgentTokens,
  AgentUsage,
  NewTaskApprovals,
  TokenTotals,
} from "@/bindings";
import { tx, txPart } from "@/platform/i18n";
import { imagePlaceholders, imagesInPromptOrder } from "./composerImages";

export interface FileRef {
  /** Absolute path (in the task's directory). */
  path: string;
  /** As written after `@`; the file name when `attached`. */
  rel: string;
  /** Sent without an `@` mention: a file from outside the project, shown as a chip. */
  attached?: boolean;
  /** Known file size in bytes (when uploaded or probed). */
  size?: number;
  /** Known MIME type (e.g. `"application/pdf"`, `"video/mp4"`). */
  mimeType?: string;
  /** True when staged as a read-only copy on the agent host. */
  staged?: boolean;
}

export interface ComposerDraft {
  /** A removal lasts through this draft, then until the editor changes files. */
  removedEditor?: { path: string; untilSend: boolean };
  targetProvider?: string;
  targetConfig?: AgentPrompt["targetConfig"];
  swarm?: boolean;
  text: string;
  files: FileRef[];
  images: AgentImage[];
  /** The highest label allocated in this draft, including images removed since. */
  imageSequence?: number;
}

export const emptyDraft = (): ComposerDraft => ({
  removedEditor: undefined,
  targetProvider: undefined,
  targetConfig: undefined,
  swarm: undefined,
  text: "",
  files: [],
  images: [],
});

export type MessageToken = { kind: "text" | "file" | "command"; value: string };

/**
 * How a message names one of Claude Code's subagents, in the two forms it reads: `@agent-` takes
 * ASCII letters, digits, `_`, `:`, `.`, `@` and `-`, any other name goes in quotes. `null` for a
 * name that holds a `"`, which neither form can.
 */
export function subagentMention(name: string): string | null {
  if (/^[\w:.@-]*\w$/.test(name)) return `@agent-${name}`;
  return name.includes('"') ? null : `@"${name} (agent)"`;
}

/** Whether a reference {@link messageTokens} found is the quoted form of {@link subagentMention}. */
const isQuotedSubagent = (token: string) => token.endsWith(' (agent)"');

/**
 * A message's text split into plain runs, `@file` references and `/command` skills. A
 * command is a `/word` at the start or after whitespace; a reference likewise after `@`.
 * Punctuation that ends either belongs to the text. A {@link subagentMention} is one reference
 * too, the only kind that can hold a space or a second `@`.
 */
export function messageTokens(text: string): MessageToken[] {
  const out: MessageToken[] = [];
  let last = 0;
  // Full-width punctuation ends one too, as Chinese text runs on without a space after it.
  // （） stay inside: file names carry them ("报告（终稿）.md"); a trailing `（…）` note
  // after an extension still ends it ("@a.md（见附件）" → "@a.md").
  for (const match of text.matchAll(
    /(^|\s)(@"[^"\n]+ \(agent\)"|(?:@agent-[\w:.@-]*|[@/])[^\s@，。；：！？、【】《》「」『』]+)/g,
  )) {
    let token = match[2]!;
    // An unmatched `（` opens a note, not a path: cut there ("@a.md（见附件" → "@a.md").
    const open = isQuotedSubagent(token) ? -1 : token.lastIndexOf("（");
    if (open >= 0 && !token.slice(open + 1).includes("）")) token = token.slice(0, open);
    // Punctuation after it ends the sentence, not the path: "see @a.ts, then /review."
    // A `）` that closes a `（` in the path stays: "@报告（终稿）" keeps its name.
    while (!isQuotedSubagent(token) && /[,.;:!?)\]}>'"，。；：！？、）】》」』]$/.test(token)) {
      if (token.endsWith("）") && token.slice(0, -1).includes("（")) break;
      token = token.slice(0, -1);
    }
    // A parenthetical note ends a path that has an extension (or lines): "@a.md（见附件）" → "@a.md".
    while (/^(.+?\.[A-Za-z0-9]{1,8}(?::\d+(?:-\d+)?)?)（[^（）]*）$/.test(token))
      token = token.replace(/（[^（）]*）$/, "");
    const start = match.index! + match[1]!.length;
    const command = /^\/[A-Za-z][\w:.-]*$/.test(token);
    if (token.startsWith("/") && !command) continue;
    if (start > last) out.push({ kind: "text", value: text.slice(last, start) });
    out.push({ kind: command ? "command" : "file", value: token });
    last = start + token.length;
  }
  if (last < text.length) out.push({ kind: "text", value: text.slice(last) });
  return out;
}

export type Completion =
  | { kind: "file"; query: string; from: number; to: number }
  | { kind: "command"; query: string; from: number; to: number }
  /** First (or second) argument of a leading `/command …` at `caret`. */
  | { kind: "commandArg"; command: string; subcommand?: string; query: string; from: number; to: number }
  /** A `!` command line's completion: an earlier command, or a path for the word at the caret. */
  | { kind: "shell"; query: string; from: number; to: number; command: boolean }
  /** A `#` pull request reference (`#123` or `#auth`). */
  | { kind: "pr"; query: string; from: number; to: number };

/**
 * The `@file` or `/command` being typed at `caret`, if any; both may follow other text. In a
 * `!` command line, the word at `caret` instead. After a leading `/command `, completes the
 * command's first (or second) argument.
 */
export function completionAt(text: string, caret: number): Completion | null {
  const before = text.slice(0, caret);
  if (text.startsWith("!") && caret > 0) {
    if (before.includes("\n")) return null;
    const query = /\S*$/.exec(before.slice(1))![0];
    const from = caret - query.length;
    return { kind: "shell", query, from, to: caret, command: !before.slice(1, from).trim() };
  }
  const word = /(^|\s)([@/])([^\s@]*)$/.exec(before);
  if (word) {
    const from = caret - word[3]!.length - 1;
    return {
      kind: word[2] === "/" ? "command" : "file",
      query: word[3]!,
      from,
      to: caret,
    };
  }
  const pr = /(^|\s)#([^\s#@]*)$/.exec(before);
  if (pr) {
    const query = pr[2]!;
    return {
      kind: "pr",
      query,
      from: caret - query.length - 1,
      to: caret,
    };
  }
  if (before.includes("\n")) return null;
  const firstArg = /^\s*\/([A-Za-z][\w:.-]*)\s+([^\s]*)$/.exec(before);
  if (firstArg) {
    const query = firstArg[2]!;
    return {
      kind: "commandArg",
      command: firstArg[1]!,
      query,
      from: caret - query.length,
      to: caret,
    };
  }
  const secondArg = /^\s*\/([A-Za-z][\w:.-]*)\s+([^\s]+)\s+([^\s]*)$/.exec(before);
  if (secondArg) {
    const query = secondArg[3]!;
    return {
      kind: "commandArg",
      command: secondArg[1]!,
      subcommand: secondArg[2]!,
      query,
      from: caret - query.length,
      to: caret,
    };
  }
  return null;
}

/**
 * The earlier `!` commands (newest first, without the `!`) that extend `query`, each once.
 */
export function shellHistoryMatches(history: readonly string[], query: string, max: number): string[] {
  const out: string[] = [];
  for (const line of history) {
    if (!line.startsWith("!") || line.includes("\n")) continue;
    const command = line.slice(1).trim();
    if (command && command !== query.trim() && command.startsWith(query) && !out.includes(command)) out.push(command);
    if (out.length >= max) break;
  }
  return out;
}

/** At most `max` subagents whose name holds `query`: those that start with it first, then by name. */
export function matchSubagents<T extends { name: string }>(subagents: readonly T[], query: string, max: number): T[] {
  const q = query.toLowerCase();
  if (!q) return [];
  const rank = (s: T) => (s.name.toLowerCase().startsWith(q) ? 0 : 1);
  return subagents
    .filter((s) => s.name.toLowerCase().includes(q))
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
    .slice(0, max);
}

/** Replaces the completion with `insert` plus a space; returns the text and the caret after it. */
export function applyCompletion(text: string, c: Completion, insert: string): { text: string; caret: number } {
  const after = text.slice(c.to);
  const glue = after.startsWith(" ") ? "" : " ";
  const next = text.slice(0, c.from) + insert + glue + after;
  return { text: next, caret: c.from + insert.length + 1 };
}

/**
 * Commands matching `query`: prefix matches first (a plugin's "plugin:name" also by its
 * name), then substrings, then names holding its letters in order ("trig" → "triage").
 */
export function matchCommands(commands: readonly AgentCommand[], query: string): AgentCommand[] {
  const q = query.toLowerCase();
  const rank = (name: string) => {
    const n = name.toLowerCase();
    if (n.startsWith(q) || n.slice(n.lastIndexOf(":") + 1).startsWith(q)) return 0;
    if (n.includes(q)) return 1;
    return inOrder(n, q) ? 2 : -1;
  };
  return commands
    .map((command) => ({ command, rank: rank(command.name) }))
    .filter((m) => m.rank >= 0)
    .sort((a, b) => Number(a.command.source === "skill") - Number(b.command.source === "skill") || a.rank - b.rank)
    .map((m) => m.command);
}

function inOrder(text: string, query: string): boolean {
  let i = 0;
  for (const ch of text) if (ch === query[i]) i++;
  return i >= query.length;
}

const LITERAL_CHOICE = /^[a-z][a-z0-9_-]*$/;

/**
 * Fixed first-argument choices for `command`: structured `choices` reported by the agent, or
 * literal pipe-separated options parsed from a leading `[a|b|c]` / `(a|b|c)` hint (skipping
 * `<placeholder>` tokens and prose).
 */
export function commandChoices(command: AgentCommand): readonly AgentCommandChoice[] {
  if (command.choices && command.choices.length > 0) return command.choices;
  const hint = command.hint?.trim();
  if (!hint) return [];
  const group = /^[[(]([^\]()]+)[\])]/.exec(hint);
  if (!group || !group[1]!.includes("|")) return [];
  const seen = new Set<string>();
  const out: AgentCommandChoice[] = [];
  for (const raw of group[1]!.split("|")) {
    const parts = raw.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) continue;
    const head = parts[0]!;
    if (!LITERAL_CHOICE.test(head)) continue;
    // Allow a literal subcommand followed by flags/placeholders (`collect --run`, `advance <commit>`),
    // but skip multi-word prose (`pull request`).
    if (parts.length > 1 && !/^[-<[]/.test(parts[1]!)) continue;
    const key = head.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: head, description: "" });
  }
  return out;
}

/** Matches argument choices: prefix first, then segment prefix (`-`, `_`, `:`), then substring (2+ chars). */
export function matchCommandChoices(choices: readonly AgentCommandChoice[], query: string): AgentCommandChoice[] {
  if (!query) return [...choices];
  const q = query.toLowerCase();
  const rank = (name: string) => {
    const n = name.toLowerCase();
    if (n.startsWith(q)) return 0;
    if (n.split(/[-_:]/).some((part) => part.startsWith(q))) return 1;
    if (q.length >= 2 && n.includes(q)) return 2;
    return -1;
  };
  return choices
    .map((choice) => ({ choice, rank: rank(choice.name) }))
    .filter((m) => m.rank >= 0)
    .sort((a, b) => a.rank - b.rank)
    .map((m) => m.choice);
}

function findCommand(commands: readonly AgentCommand[], name: string): AgentCommand | undefined {
  const lower = name.toLowerCase();
  return (
    commands.find((c) => c.source !== "skill" && c.name.toLowerCase() === lower) ??
    commands.find((c) => c.name.toLowerCase() === lower)
  );
}

/**
 * Suggestions for the first or second argument of a leading `/command …`.
 * First-arg suggestions come from `commandChoices`; second-arg suggestions complete active
 * skills for `/skills info <skill>` and `/skills remove <skill>` when supported by the command.
 */
export function commandArgSuggestions(
  commands: readonly AgentCommand[],
  commandName: string,
  subcommand: string | undefined,
  query: string,
): AgentCommandChoice[] {
  const cmd = findCommand(commands, commandName);
  if (!cmd) return [];
  const choices = commandChoices(cmd);
  if (subcommand === undefined) return matchCommandChoices(choices, query);
  const sub = subcommand.toLowerCase();
  if (!choices.some((c) => c.name.toLowerCase() === sub)) return [];
  if (cmd.name.toLowerCase() === "skills" && (sub === "info" || sub === "remove")) {
    const seen = new Set<string>();
    const skills: AgentCommandChoice[] = [];
    for (const c of commands) {
      if (c.source !== "skill") continue;
      const name = c.name.replace(/^\$/, "");
      const key = name.toLowerCase();
      if (!name || seen.has(key)) continue;
      seen.add(key);
      skills.push({ name, description: c.description });
    }
    return matchCommandChoices(skills, query);
  }
  return [];
}

/** Inline argument hint shown after a leading `/command ` when the caret sits at the end. */
export function commandArgHintAt(text: string, caret: number, commands: readonly AgentCommand[]): string | null {
  if (caret !== text.length || text.includes("\n")) return null;
  const match = /^\s*\/([A-Za-z][\w:.-]*)\s+$/.exec(text);
  if (!match) return null;
  const hint = findCommand(commands, match[1]!)?.hint?.trim();
  return hint || null;
}

/** Whether an `@` query is a typed-out path (`../x`, `./x`, `/x`) rather than a project file search. */
export const isPathQuery = (query: string) => /^(\.\.?(\/|$)|\/)/.test(query);

const isDrive = (part: string | undefined) => !!part && /^[A-Za-z]:$/.test(part);

/** `rel` (as typed after `@`) resolved against `root`, `.` and `..` folded lexically. */
export function resolveTyped(root: string, rel: string): string {
  const out: string[] = [];
  const path = rel.startsWith("/") ? rel : `${root.replace(/\\/g, "/")}/${rel}`;
  for (const part of path.split("/")) {
    if (part === "..") {
      // Never fold away a Windows drive (`C:`).
      if (out.length > 1 || !isDrive(out[0])) out.pop();
    } else if (part && part !== ".") out.push(part);
  }
  return isDrive(out[0]) ? out.join("/") : `/${out.join("/")}`;
}

/** `abs` relative to the first of `bases` it is under ("." for the base itself). */
export function relativeTo(bases: readonly string[], abs: string): string | null {
  const source = resolveTyped("", abs.replace(/\\/g, "/"));
  const base = bases
    .filter(Boolean)
    .map((path) => resolveTyped(path, "."))
    .find((path) => source === path || source.startsWith(`${path}/`));
  if (!base) return null;
  return source === base ? "." : source.slice(base.length + 1);
}

export interface ReferenceRoots {
  /** The folder the agent works in. */
  root: string;
  /** The project `root` is a worktree of (or `root` itself): its files are referenced inside `root`. */
  projectRoot: string;
  /** The workspace's projects: the files of another one are referenced by path, named by that project. */
  members?: readonly string[];
}

/** How the composer references `abs`: the path it sends and the name written after `@`. */
export function referenceOf(roots: ReferenceRoots, abs: string): { path: string; rel: string } | null {
  const own = relativeTo([roots.root, roots.projectRoot], abs);
  if (own !== null) return { path: resolveTyped(roots.root, own), rel: own };
  const source = resolveTyped("", abs.replace(/\\/g, "/"));
  for (const member of roots.members ?? []) {
    const rel = relativeTo([member], source);
    if (rel === null) continue;
    const name = resolveTyped(member, ".").split("/").pop() ?? "";
    return { path: source, rel: rel === "." ? name : `${name}/${rel}` };
  }
  return null;
}

interface IndexMatch {
  path: string;
  relPath: string;
  score: number;
  /** Matched UTF-16 indices of `relPath`. */
  indices?: number[];
}

/**
 * Index file and folder matches as one list, best first (files first on a tie); folders'
 * `rel` loses the trailing `/` the index gives them.
 */
export function mergeMatches(
  files: readonly IndexMatch[],
  dirs: readonly IndexMatch[],
  limit: number,
): {
  path: string;
  rel: string;
  dir: boolean;
  score: number;
  indices: number[];
}[] {
  return [
    ...files.map((f) => ({
      path: f.path,
      rel: f.relPath,
      dir: false,
      score: f.score,
      indices: f.indices ?? [],
    })),
    ...dirs.map((d) => ({
      path: d.path,
      rel: d.relPath.replace(/\/$/, ""),
      dir: true,
      score: d.score,
      indices: d.indices ?? [],
    })),
  ]
    .sort((a, b) => b.score - a.score || Number(a.dir) - Number(b.dir))
    .slice(0, limit);
}

export interface Mention {
  /** As written after `@`; a folder keeps its trailing `/`. */
  rel: string;
  dir: boolean;
  /** 1-based lines, when the mention names a range. */
  lines?: { from: number; to: number };
}

/** `@src/a.rs:10-20` → its path and lines; `null` for an empty `@` and for a quoted subagent. */
export function parseMention(token: string): Mention | null {
  if (isQuotedSubagent(token)) return null;
  const m = /^@(.+?)(?::(\d+)(?:-(\d+))?)?$/.exec(token);
  if (!m) return null;
  const rel = m[1]!;
  const from = m[2] ? Number(m[2]) : undefined;
  const lines = from === undefined ? undefined : { from, to: m[3] ? Math.max(from, Number(m[3])) : from };
  return { rel, dir: rel.endsWith("/"), ...(lines && { lines }) };
}

/** "10" or "10–20". */
export const linesLabel = (lines: { from: number; to: number }) =>
  lines.from === lines.to ? String(lines.from) : `${lines.from}–${lines.to}`;

/** Lines of `text` that start with `>`: a quoted reply or selection, drawn as a block. */
export const isQuoteLine = (line: string) => /^>( |$)/.test(line);

export interface Fence {
  /** Line indexes (0-based) of the opening and the closing fence. */
  open: number;
  close: number;
  /** After the opening fence: a language, or `terminal <title>`. */
  info: string;
}

/** The closed ``` blocks among `lines`. */
export function fencedBlocks(lines: readonly string[]): Fence[] {
  const out: Fence[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^(`{3,})([^`]*)$/.exec(lines[i]!);
    if (!open) continue;
    const ticks = open[1]!.length;
    const close = lines.findIndex((l, j) => j > i && new RegExp(`^\`{${ticks},}\\s*$`).test(l));
    if (close < 0) break;
    out.push({ open: i, close, info: open[2]!.trim() });
    i = close;
  }
  return out;
}

/** Whether `pos` sits inside a fenced code block (including an unclosed fence being typed). */
export function insideFencedBlock(text: string, pos: number): boolean {
  const lines = text.slice(0, pos).split("\n");
  let openTicks = 0;
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i]!;
    if (openTicks === 0) {
      const m = /^(`{3,})[^`]*$/.exec(line);
      if (m) openTicks = m[1]!.length;
    } else if (new RegExp(`^\`{${openTicks},}\\s*$`).test(line)) {
      openTicks = 0;
    }
  }
  return openTicks > 0;
}

const FENCE_OPEN = /^`{3,}[^`]*$/;
const FENCE_CLOSE = /^`{3,}\s*$/;

/**
 * The change that turns the two backticks before `pos` into an auto-created code block. Used
 * from keydown, where a dead-key input source has not committed the third backtick yet: the
 * line holds exactly two backticks with the caret at its end. `null` otherwise.
 */
export function fenceAutoCreateAt(
  text: string,
  pos: number,
): { from: number; to: number; insert: string; caret: number } | null {
  const { start, end } = lineBoundsAt(text, pos);
  if (text.slice(start, pos) !== "``" || pos !== end) return null;
  if (insideFencedBlock(text, pos)) return null;
  if (text.slice(end).startsWith("\n```")) return null;
  return { from: start, to: pos, insert: "```\n\n```", caret: start + 4 };
}

/**
 * The change that turns the third backtick into an auto-created code block after the character
 * landed in the document: `oldText`/`oldPos` before the insert, `newText`/`newPos` after. The
 * line was exactly two backticks with the caret at its end, and is now exactly three with the
 * caret at its end. `null` for any other change. This runs after an input method commits the
 * character, where a keydown trigger cannot act: WebKit keeps the composition open and a
 * dispatch during it gets reconciled away.
 */
export function fenceAutoCreateAfterInsert(
  oldText: string,
  oldPos: number,
  newText: string,
  newPos: number,
): { from: number; to: number; insert: string; caret: number } | null {
  const nb = lineBoundsAt(newText, newPos);
  if (newText.slice(nb.start, newPos) !== "```" || newPos !== nb.end) return null;
  if (insideFencedBlock(newText, newPos)) return null;
  if (newText.slice(nb.end).startsWith("\n```")) return null;
  const ob = lineBoundsAt(oldText, oldPos);
  if (oldText.slice(ob.start, oldPos) !== "``" || oldPos !== ob.end) return null;
  return { from: nb.start, to: newPos, insert: "```\n\n```", caret: nb.start + 4 };
}

/**
 * The change that turns a complete ```` ``` ```` line with the caret at its end into an
 * auto-created code block, for when the commit of the third backtick landed while an input
 * method kept a composition open and the transform had to wait for `compositionend`.
 * `null` when the line is not exactly three backticks with the caret at its end.
 */
export function fenceAutoCreateAtLine(
  text: string,
  pos: number,
): { from: number; to: number; insert: string; caret: number } | null {
  const { start, end } = lineBoundsAt(text, pos);
  if (text.slice(start, end) !== "```" || pos !== end) return null;
  if (insideFencedBlock(text, pos)) return null;
  if (text.slice(end).startsWith("\n```")) return null;
  return { from: start, to: end, insert: "```\n\n```", caret: start + 4 };
}

/**
 * The change Backspace makes on an auto-created code block: all three lines at once, so
 * no stray closing fence remains. Fires on the empty middle line, or at the end of the
 * opening fence when the next line is empty and the one after it closes the block.
 * `null` elsewhere.
 */
export function fenceBlockDeleteAt(
  text: string,
  pos: number,
): { from: number; to: number; insert: string; caret: number } | null {
  const { start, end, line } = lineBoundsAt(text, pos);
  const lineEnd = (i: number) => {
    const nl = text.indexOf("\n", i);
    return nl < 0 ? text.length : nl;
  };
  const prev = start === 0 ? null : lineBoundsAt(text, start - 1);
  const nextStart = end < text.length ? end + 1 : -1;
  if (prev) {
    if (FENCE_OPEN.test(prev.line) && line === "" && nextStart >= 0) {
      const next = text.slice(nextStart, lineEnd(nextStart));
      if (FENCE_CLOSE.test(next))
        return { from: prev.start, to: nextStart + next.length, insert: "", caret: prev.start };
    }
  }
  if (line && FENCE_OPEN.test(line) && nextStart >= 0) {
    const next = text.slice(nextStart, lineEnd(nextStart));
    if (next === "" && lineEnd(nextStart) < text.length) {
      const afterStart = lineEnd(nextStart) + 1;
      const after = text.slice(afterStart, lineEnd(afterStart));
      if (FENCE_CLOSE.test(after)) return { from: start, to: afterStart + after.length, insert: "", caret: start };
    }
  }
  // Protect established fenced blocks from being broken when deleting lines outside them.
  const lines = text.split("\n");
  for (const fence of fencedBlocks(lines)) {
    const firstCodeStart = lineOffset(lines, fence.open + 1);
    const closeStart = lineOffset(lines, fence.close);
    const closeEnd = closeStart + (lines[fence.close]?.length ?? 0);
    const afterCloseStart = closeEnd + 1;
    // Backspace at the start of the first code line of a non-empty block: keep opening fence intact.
    if (pos === firstCodeStart && fence.close > fence.open + 1) {
      return { from: pos, to: pos, insert: "", caret: pos };
    }
    // Backspace at the start of the line immediately after the closing fence.
    if (fence.close < lines.length - 1 && pos === afterCloseStart) {
      const afterLine = lines[fence.close + 1] ?? "";
      if (afterLine === "") {
        // Delete just this empty line after the block and move caret to the end of the last code line.
        const lastCodeEnd = closeStart - 1;
        return { from: closeEnd, to: afterCloseStart, insert: "", caret: Math.max(firstCodeStart, lastCodeEnd) };
      }
      // Non-empty line: never merge its text onto the closing fence.
      return { from: pos, to: pos, insert: "", caret: pos };
    }
  }
  return null;
}

/**
 * Protects established fenced blocks from forward Delete at the end of the line immediately
 * before an opening fence. Removes only that blank line if empty; otherwise prevents merging
 * the preceding text onto the opening fence.
 */
export function fenceForwardDeleteAt(
  text: string,
  pos: number,
): { from: number; to: number; insert: string; caret: number } | null {
  const lines = text.split("\n");
  for (const fence of fencedBlocks(lines)) {
    if (fence.open === 0) continue;
    const prevStart = lineOffset(lines, fence.open - 1);
    const prevEnd = prevStart + (lines[fence.open - 1]?.length ?? 0);
    if (pos !== prevEnd) continue;
    if ((lines[fence.open - 1] ?? "") === "") {
      return { from: prevStart, to: prevEnd + 1, insert: "", caret: prevStart };
    }
    return { from: pos, to: pos, insert: "", caret: pos };
  }
  return null;
}

function lineOffset(lines: readonly string[], index: number): number {
  let offset = 0;
  for (let i = 0; i < index; i++) offset += (lines[i]?.length ?? 0) + 1;
  return offset;
}

/**
 * Moves the caret outside a fenced code block when the user presses ArrowLeft at the start
 * of the first code line or ArrowUp on the first code line. If a line already precedes the
 * opening fence, jumps to its end without modifying text; if the block starts the document,
 * inserts a blank line above it.
 */
export function fenceExitBeforeAt(
  text: string,
  pos: number,
  onWholeLine = false,
): { from: number; to: number; insert: string; caret: number } | null {
  const lines = text.split("\n");
  for (const fence of fencedBlocks(lines)) {
    const firstCodeIdx = fence.open + 1;
    if (firstCodeIdx >= fence.close) continue;
    const firstCodeStart = lineOffset(lines, firstCodeIdx);
    const firstCodeEnd = firstCodeStart + (lines[firstCodeIdx]?.length ?? 0);
    if (onWholeLine ? pos < firstCodeStart || pos > firstCodeEnd : pos !== firstCodeStart) continue;
    if (fence.open > 0) {
      return { from: pos, to: pos, insert: "", caret: lineOffset(lines, fence.open) - 1 };
    }
    return { from: 0, to: 0, insert: "\n", caret: 0 };
  }
  return null;
}

/**
 * Moves the caret outside a fenced code block when the user presses ArrowRight at the end
 * of the last code line or ArrowDown on the last code line. If a line already follows the
 * closing fence, jumps to its start without modifying text; if the block ends the document,
 * inserts a blank line below it.
 */
export function fenceExitAfterAt(
  text: string,
  pos: number,
  onWholeLine = false,
): { from: number; to: number; insert: string; caret: number } | null {
  const lines = text.split("\n");
  for (const fence of fencedBlocks(lines)) {
    const lastCodeIdx = fence.close - 1;
    if (lastCodeIdx <= fence.open) continue;
    const lastCodeStart = lineOffset(lines, lastCodeIdx);
    const lastCodeEnd = lastCodeStart + (lines[lastCodeIdx]?.length ?? 0);
    if (onWholeLine ? pos < lastCodeStart || pos > lastCodeEnd : pos !== lastCodeEnd) continue;
    if (fence.close < lines.length - 1) {
      return { from: pos, to: pos, insert: "", caret: lineOffset(lines, fence.close + 1) };
    }
    return { from: text.length, to: text.length, insert: "\n", caret: text.length + 1 };
  }
  return null;
}

const UNORDERED_LIST_LINE = /^([ \t]*)([-*+])( \[[ xX]\])? (.*)$/;
const ORDERED_LIST_LINE = /^([ \t]*)(\d+)([.)]) (.*)$/;

function lineBoundsAt(text: string, pos: number): { start: number; end: number; line: string } {
  const start = text.lastIndexOf("\n", Math.max(0, pos - 1)) + 1;
  const nextNl = text.indexOf("\n", pos);
  const end = nextNl < 0 ? text.length : nextNl;
  return { start, end, line: text.slice(start, end) };
}

/**
 * Markdown list continuation for a newline at `pos`: continues `- `, `* `, `- [ ] `, `1. ` on the
 * next line, or exits the list by clearing the marker when the current item is empty.
 */
export function listContinuationAt(
  text: string,
  pos: number,
): { from: number; to: number; insert: string; caret: number } | null {
  if (insideFencedBlock(text, pos)) return null;
  const { start, line } = lineBoundsAt(text, pos);
  const before = text.slice(start, pos);
  const unordered = UNORDERED_LIST_LINE.exec(before);
  if (unordered) {
    const [, indent = "", bullet = "-", checkbox, body = ""] = unordered;
    const after = text.slice(pos, lineBoundsAt(text, pos).end);
    if (!body.trim() && !after.trim()) {
      return { from: start, to: pos, insert: "", caret: start };
    }
    const prefix = checkbox ? `${indent}${bullet} [ ] ` : `${indent}${bullet} `;
    const insert = `\n${prefix}`;
    return { from: pos, to: pos, insert, caret: pos + insert.length };
  }
  const ordered = ORDERED_LIST_LINE.exec(before);
  if (ordered) {
    const [, indent = "", digits = "1", delim = ".", body = ""] = ordered;
    const after = line.slice(pos - start);
    if (!body.trim() && !after.trim()) {
      return { from: start, to: pos, insert: "", caret: start };
    }
    const next = Number(digits) + 1;
    const insert = `\n${indent}${next}${delim} `;
    return { from: pos, to: pos, insert, caret: pos + insert.length };
  }
  return null;
}

/**
 * Indents or outdents the line at `pos` when inside a fenced code block or on a Markdown list line.
 * Returns `null` elsewhere so `Shift+Tab` keeps cycling the agent's mode.
 */
export function indentLineChange(
  text: string,
  pos: number,
  outdent: boolean,
): { from: number; to: number; insert: string; caret: number } | null {
  const { start, line } = lineBoundsAt(text, pos);
  const inList = UNORDERED_LIST_LINE.test(line) || ORDERED_LIST_LINE.test(line);
  if (!inList && !insideFencedBlock(text, pos)) return null;
  if (!outdent) {
    return { from: start, to: start, insert: "  ", caret: pos + 2 };
  }
  const leading = /^( {2}|\t| )/.exec(line)?.[0];
  if (!leading) return { from: start, to: start, insert: "", caret: pos };
  const removed = leading.length;
  return { from: start, to: start + removed, insert: "", caret: Math.max(start, pos - removed) };
}

/** `text` as a ``` block on its own lines, fenced longer than any run of backticks in it. */
export function fenced(text: string, info: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${info}\n${text.replace(/\r\n?/g, "\n").replace(/\s+$/, "")}\n${fence}`;
}

export type FenceKind = "terminal" | "problems" | "trace" | "text" | "code";

/**
 * A block's kind and label: `terminal zsh` → a terminal named zsh, `problems`, `trace` (an
 * error's stack), `text` (a long paste); anything else is code in that language (`ts`).
 */
export function fenceLabel(info: string): { kind: FenceKind; label: string; language: string | null } {
  const [first = "", ...rest] = info.split(/\s+/);
  if (first === "terminal" || first === "problems" || first === "trace" || first === "text")
    return { kind: first, label: rest.join(" "), language: null };
  return { kind: "code", label: info, language: first || null };
}

/** An error's stack trace or a crash: pasted as a block, its project lines as references. */
export function looksLikeTrace(text: string): boolean {
  if (!text.trim().includes("\n")) return false;
  return [
    /^\s+at\s+\S/m, // JavaScript, Java, C#
    /^Traceback \(most recent call last\)/m,
    /^\s*File ".+", line \d+/m,
    /panicked at /,
    /^goroutine \d+ \[/m,
    /^\s*\d+: .+\n\s+at \S+:\d+/m, // Rust backtrace
    /^(?:Uncaught |Unhandled )?[\w.$]*(?:Error|Exception)\b.*\n\s+(?:at|File|in) /m,
  ].some((re) => re.test(text));
}

/** Long pasted text goes in as a block rather than filling the box. */
export const LONG_PASTE_LINES = 30;

/**
 * `path:line` places in output (`src/a.ts:12`, `/abs/a.go:34:5`, `(a.js:3:9)`,
 * `File "a.py", line 7`), each once, at most `limit`, dependency paths left out.
 */
export function placesInText(text: string, limit = 8): { path: string; line: number }[] {
  const out: { path: string; line: number }[] = [];
  const seen = new Set<string>();
  const add = (raw: string, line: string) => {
    const path = raw.replace(/^file:\/\//, "");
    if (/(^|[\\/])(node_modules|site-packages|\.cargo|\.rustup|go[\\/]pkg[\\/]mod)[\\/]/.test(path)) return;
    const key = `${path}:${line}`;
    if (seen.has(key) || out.length >= limit) return;
    seen.add(key);
    out.push({ path, line: Number(line) });
  };
  for (const m of text.matchAll(/File "([^"]+)", line (\d+)/g)) add(m[1]!, m[2]!);
  for (const m of text.matchAll(/(?:file:\/\/)?((?:[A-Za-z]:)?[\w.@+\-\\/]*[\w-]\.[A-Za-z0-9]{1,8}):(\d+)(?::\d+)?/g))
    add(m[1]!, m[2]!);
  return out;
}

/**
 * Pasted absolute paths, one per line (`/abs/a.rs`, `/abs/a.rs:10-20`, `/abs/a.rs:10:5`,
 * quoted, or `file://` URLs); `null` when any line is something else.
 */
export function pastedPaths(text: string): { path: string; lines?: { from: number; to: number } }[] | null {
  const rows = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!rows.length) return null;
  const out: { path: string; lines?: { from: number; to: number } }[] = [];
  for (let row of rows) {
    row = row.replace(/^(["'])(.*)\1$/, "$2");
    if (row.startsWith("file://")) {
      try {
        row = decodeURIComponent(new URL(row).pathname).replace(/^\/([A-Za-z]:)/, "$1");
      } catch {
        return null;
      }
    }
    const m = /^((?:\/|[A-Za-z]:[\\/]).*?)(?::(\d+)(?:(?:-(\d+))|(?::\d+))?)?$/.exec(row);
    if (!m) return null;
    const from = m[2] ? Number(m[2]) : undefined;
    out.push({
      path: m[1]!.replace(/[\\/]+$/, "") || m[1]!,
      ...(from !== undefined && { lines: { from, to: m[3] ? Math.max(from, Number(m[3])) : from } }),
    });
  }
  return out;
}

/** `@rel` with a line range suffix when given ("@src/a.rs:10-20"). */
export function mentionOf(rel: string, lines?: { from: number; to: number }): string {
  if (!lines) return `@${rel}`;
  return lines.from === lines.to ? `@${rel}:${lines.from}` : `@${rel}:${lines.from}-${lines.to}`;
}

/** Whether `text` holds exactly `mention` (as made by {@link mentionOf}): same file, same lines. */
export const hasMention = (text: string, mention: string) =>
  new RegExp(`(?:^|\\s)${escapeRe(mention)}(?=\\s|$)`).test(text);

/** Whether `text` still holds the `@rel` mention, with or without a line range. */
export const isMentioned = (text: string, rel: string) => new RegExp(`@${escapeRe(rel)}(?!\\.*[\\w/-])`).test(text);

/** A selection chip needs both a registered file and a line mention still in the draft. */
export function hasLineReference(draft: ComposerDraft, file: FileRef): boolean {
  if (!draft.files.some((ref) => ref.path === file.path && ref.rel === file.rel)) return false;
  return messageTokens(draft.text).some((token) => {
    const mention = token.kind === "file" ? parseMention(token.value) : null;
    return mention?.rel === file.rel && !!mention.lines;
  });
}

/** The prompt to send: attached files, files still mentioned in the text (each once), and the images. */
export function toPrompt(draft: ComposerDraft): AgentPrompt {
  const seen = new Set<string>();
  const files = draft.files.filter((f) => {
    if (seen.has(f.path) || !(f.attached || isMentioned(draft.text, f.rel))) return false;
    seen.add(f.path);
    return true;
  });
  return {
    ...(draft.targetProvider && { targetProvider: draft.targetProvider }),
    ...(draft.swarm && { swarm: true }),
    text: draft.text.trim(),
    files: files.map((f) => f.path),
    images: imagesInPromptOrder(draft.text, draft.images),
  };
}

export function queuedPromptText(prompt: AgentPrompt, roots: ReferenceRoots): string {
  const text = imagePlaceholders(prompt.text, prompt.images)
    .reverse()
    .reduce((preview, { from, to }) => preview.slice(0, from) + preview.slice(to), prompt.text);
  if (!prompt.files.length) return text.trim();

  const references = new Set<string>();
  for (const file of prompt.files) {
    references.add(file.replaceAll("\\", "/").replace(/\/$/, ""));
    const reference = referenceOf(roots, file);
    if (reference) references.add(reference.rel);
  }
  return messageTokens(text)
    .filter(({ kind, value }) => {
      if (kind !== "file") return true;
      const path = parseMention(value)?.rel.replaceAll("\\", "/").replace(/\/$/, "");
      return path === undefined || !references.has(path);
    })
    .map(({ value }) => value)
    .join("")
    .trim();
}

/**
 * The shell command of a message starting with `!` (Claude Code's bash mode): it runs in the
 * task's folder instead of going to the agent. `null` for any other message.
 */
export function shellCommand(d: ComposerDraft): string | null {
  if (!d.text.startsWith("!") || d.images.length > 0 || d.files.some((f) => f.attached)) return null;
  return d.text.slice(1).trim() || null;
}

export const canSend = (d: ComposerDraft) => !!d.text.trim() || d.images.length > 0 || d.files.some((f) => f.attached);

/**
 * ↑ / ↓ through sent messages (newest first). `index` −1 is the unsent draft. Returns the
 * new index, or `null` when the key should move the caret instead.
 */
export function recall(history: readonly string[], index: number, dir: -1 | 1): number | null {
  const next = index + (dir < 0 ? 1 : -1);
  if (next < -1 || next >= history.length) return null;
  return next;
}

/** Whether ↑ / ↓ recalls history: the caret is on the first / last line. */
export function atEdgeLine(text: string, caret: number, dir: -1 | 1): boolean {
  return dir < 0 ? !text.slice(0, caret).includes("\n") : !text.slice(caret).includes("\n");
}

export const isContextOption = (id: string) => /^(context|context_tier|contextTier)$/.test(id);

export const isFastOption = (id: string) => id === "fast";

/** Whether a raw config option id belongs to the selected model rather than the provider. */
export const isPerModelOptionId = (id: string) =>
  /^(effort|reasoning_effort|thinking|reasoning|service_tier)$/.test(id) || isFastOption(id) || isContextOption(id);

/** Whether an option's available values and default belong to the selected model rather than the provider. */
export const isPerModelOption = (o: AgentConfigOption) =>
  o.category === "thought_level" ||
  o.category === "context_tier" ||
  o.category === "model_config" ||
  isFastOption(o.id) ||
  isContextOption(o.id) ||
  o.id === "service_tier";

const isModelConfig = (o: AgentConfigOption) =>
  o.category === "model_config" || o.category === "context_tier" || isFastOption(o.id) || isContextOption(o.id);

const composerCategories = ["model", "mode", "collaboration_mode", "permissions", "approval", "thought_level"];

export function isUncategorizedBooleanOption(o: AgentConfigOption): boolean {
  return !!o.boolean && !isModelConfig(o) && !composerCategories.includes(o.category ?? "");
}

/** Cursor / ACP model parameters (`fast`, `context`, `contextTier`…), separate from the model id itself. */
export function modelConfigOptions(config: readonly AgentConfigOption[]): AgentConfigOption[] {
  return config.filter(isModelConfig);
}

/** The model option of an agent that reported none. */
export const UNREPORTED_MODEL: AgentConfigOption = {
  id: "model",
  name: "Model",
  category: "model",
  description: null,
  current: null,
  values: [],
  via: "option",
};

/**
 * Adds the model IDs typed in for the agent to the models it lists, or to an empty list when it
 * reported none. `null`: the agent only takes the models it lists.
 */
export function withCustomModels(
  config: readonly AgentConfigOption[],
  models: readonly string[] | null,
): readonly AgentConfigOption[] {
  if (!models) return config;
  const listed = config.some((o) => o.category === "model") ? config : [...config, UNREPORTED_MODEL];
  return listed.map((o) =>
    o.category === "model"
      ? {
          ...o,
          values: [
            ...o.values,
            ...models
              .filter((id) => !o.values.some((v) => v.value === id))
              .map((id) => ({ value: id, name: id, description: null })),
          ],
        }
      : o,
  );
}

/** The settings shown in the composer, in toolbar order. */
export function mainOptions(config: readonly AgentConfigOption[]): AgentConfigOption[] {
  return [
    ...composerCategories.flatMap((category) => config.filter((o) => o.category === category).slice(0, 1)),
    ...modelConfigOptions(config),
    ...config.filter(isUncategorizedBooleanOption),
  ];
}

/** Cursor defaults to Fast; prefer standard speed unless the user chose otherwise. */
export function cursorModelDefaults(
  providerId: string | undefined,
  config: readonly AgentConfigOption[],
): Record<string, string> {
  if (providerId !== "cursor") return {};
  const fast = config.find((o) => isFastOption(o.id));
  if (fast?.values.some((v) => v.value === "false")) return { [fast.id]: "false" };
  return {};
}

export const modeOption = (config: readonly AgentConfigOption[]) => config.find((o) => o.category === "mode");

/**
 * An icon per permission mode, by what it lets the agent do (mode ids differ per agent:
 * Claude `acceptEdits`, Gemini `auto_edit`, Codex `full-access`…). Unknown modes ask. Codex's
 * `auto-review` has its own icon: a reviewer agent answers the requests `auto` puts to the user.
 */
export function modeIcon(mode: string, base?: string): string {
  const m =
    mode
      .toLowerCase()
      .split(/[#/]/)
      .at(-1)
      ?.replace(/[^a-z]/g, "") ?? "";
  if (m.includes("plan") || m === "architect") return "todo";
  if (m.includes("bypass") || m === "yolo" || m.includes("fullaccess") || m === "dangerous") return "unlock";
  // Codex's Ask writes to the workspace once approved; elsewhere "ask" only answers questions.
  if (m === "ask" && base === "codex") return "lock";
  if (m.includes("readonly") || m === "ask" || m === "chat") return "eye";
  if (m.includes("edit") || m === "code") return "edit";
  if (m === "autoreview") return "toolwindow-inspection";
  if (m === "auto" || m === "agent" || m.includes("autopilot")) return "run";
  return "lock";
}

const isBypassOptionValue = (category: string | null | undefined, value: string): boolean => {
  if (category === "mode") return modeIcon(value) === "unlock";
  if (category === "permissions") return /^(on|true)$/i.test(value);
  if (category === "approval") return value.toLowerCase() === "bypass";
  return false;
};

export const TASK_ONLY_APPROVAL = "openidea.approval";

/** The settings that approve everything without asking (a bypass mode, permissions, or approvals), by option id. */
export function bypassDefaults(config: readonly AgentConfigOption[]): Record<string, string> {
  const out: Record<string, string> = {};
  const mode = modeOption(config);
  const unlock = mode?.values.find((v) => modeIcon(v.value) === "unlock");
  if (mode && unlock) out[mode.id] = unlock.value;
  const permissions = config.find((o) => o.category === "permissions");
  const allowAll = permissions?.values.find((v) => /^(on|true)$/i.test(v.value));
  if (permissions && allowAll) out[permissions.id] = allowAll.value;
  // Newly supported client-side approvals require a task-level choice.
  const approval = config.find((o) => o.category === "approval" && o.id !== TASK_ONLY_APPROVAL);
  if (approval?.values.some((v) => v.value === "bypass")) out[approval.id] = "bypass";
  return out;
}

/**
 * The mode in which something other than the user decides what needs asking, by agent: the ids
 * don't tell (Codex's `auto` is Workspace access, which puts its requests to the user).
 */
const AUTO_MODES: Readonly<Record<string, string>> = {
  claude: "auto",
  "claude-acp": "auto",
  codex: "auto-review",
  "codex-acp": "auto-review",
};

/** Moves approval-bearing options away from bypass when `agents.newTaskApprovals` is `"ask"`. */
export function askApprovalDefaults(config: readonly AgentConfigOption[], base?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const o of config) {
    if (o.category !== "mode" && o.category !== "permissions" && o.category !== "approval") continue;
    const nativeAuto = o.category === "mode" && base !== undefined ? AUTO_MODES[base] : undefined;
    const unattended = (v: string) => isBypassOptionValue(o.category, v) || v === nativeAuto;
    if (o.current !== null && !unattended(o.current)) continue;
    const asking = o.values.filter((v) => !unattended(v.value));
    const agentDefault = o.defaultValue && asking.find((v) => v.value === o.defaultValue);
    const picked =
      agentDefault ?? asking.find((v) => v.value === "default") ?? asking.find((v) => v.value === "ask") ?? asking[0];
    if (picked) out[o.id] = picked.value;
  }
  return out;
}

/** The auto mode of agent `base`; an agent that offers none asks. */
function autoApprovalDefaults(config: readonly AgentConfigOption[], base: string | undefined): Record<string, string> {
  const out = askApprovalDefaults(config);
  const mode = modeOption(config);
  const auto = mode?.values.find((v) => base !== undefined && v.value === AUTO_MODES[base]);
  if (mode && auto) out[mode.id] = auto.value;
  return out;
}

/** Effective approval overrides of agent `base` from `agents.newTaskApprovals`, by option id. */
export function approvalDefaults(
  config: readonly AgentConfigOption[],
  newTaskApprovals: NewTaskApprovals = "ask",
  base?: string,
): Record<string, string> {
  if (newTaskApprovals === "auto") return autoApprovalDefaults(config, base);
  return newTaskApprovals === "ask" ? askApprovalDefaults(config, base) : bypassDefaults(config);
}

/** Shift+Tab: the mode after the current one. */
export function nextValue(option: AgentConfigOption, current = option.current): string | null {
  if (!option.values.length) return null;
  const i = option.values.findIndex((v) => v.value === current);
  return option.values[(i + 1) % option.values.length]!.value;
}

/** A pending API retry: "3/10" (or "3" when the agent gives no limit) and the seconds left. */
export function retryParts(r: AgentRetry, now: number): { attempt: string; wait: number } {
  return {
    attempt: r.maxRetries != null ? `${r.attempt}/${r.maxRetries}` : String(r.attempt),
    wait: r.retryAtMs == null ? 0 : Math.max(0, Math.ceil((r.retryAtMs - now) / 1000)),
  };
}

/** "167k/1M (17%)" of the context window and a tooltip with the exact counts. */
export function usageLabel(u: AgentUsage): {
  short: string;
  percent: number;
  detail: string;
} {
  const percent = Math.min(100, Math.round((u.used / u.size) * 100));
  return {
    short: `${tokenCount(u.used)}/${tokenCount(u.size)} (${percent}%)`,
    percent,
    detail: tx`${tokenCount(u.used)} / ${tokenCount(u.size)} tokens`,
  };
}

/** The usage-limit windows agents report, by the name they give them; others show that name. */
const LIMIT_WINDOWS: Record<string, { short: string; name: string }> = {
  five_hour: { short: "5h", name: "5-hour limit" },
  plan_usage: { short: "Plan", name: "Plan usage" },
  key_limit: { short: "Key", name: "API key limit" },
  cursor_auto: { short: "Auto", name: "Auto" },
  cursor_api: { short: "API", name: "Other models" },
  tokens: { short: "Tokens", name: "Tokens" },
  requests: { short: "Requests", name: "Requests" },
  monthly: { short: "1mo", name: "Monthly limit" },
  seven_day: { short: "7d", name: "Weekly limit" },
  seven_day_opus: { short: "7d Opus", name: "Weekly Opus limit" },
  seven_day_sonnet: { short: "7d Sonnet", name: "Weekly Sonnet limit" },
  chat: { short: "Chat", name: "Chat" },
  completions: { short: "Completions", name: "Completions" },
  premium_interactions: { short: "Premium", name: "Premium requests" },
};

const SYSTEM_CATEGORY_NAMES = new Set([
  "System prompt",
  "Custom instructions",
  "Tool Definitions",
  "System tools",
  "System tools (deferred)",
  "MCP tools",
  "MCP tools (deferred)",
  "MCP server instructions",
  "Custom agents",
]);

/** Known user-context categories from Claude Code and Copilot (kept explicit so translations stay active). */
const USER_CONTEXT_CATEGORY_NAMES = new Set([
  "Tool Results",
  "Messages",
  "Memory files",
  "Skills",
  "Sub-agents",
  "Plugins",
]);

const FREE_CATEGORY_NAMES = new Set(["Free space"]);

/** Splits context categories into `System` and `User Context` sections plus any buffer tokens. */
export function groupContextCategories(categories: readonly AgentContextCategory[]): {
  system: AgentContextCategory[];
  userContext: AgentContextCategory[];
  bufferTokens: number;
} {
  const system: AgentContextCategory[] = [];
  const userContext: AgentContextCategory[] = [];
  let bufferTokens = 0;
  for (const c of categories) {
    if (
      c.tokens <= 0 ||
      c.kind === "free" ||
      c.kind === "deferred" ||
      FREE_CATEGORY_NAMES.has(c.name) ||
      c.name.endsWith(" (deferred)")
    ) {
      continue;
    }
    if (c.name === "Autocompact buffer") {
      bufferTokens += c.tokens;
      continue;
    }
    const group =
      c.group ??
      (SYSTEM_CATEGORY_NAMES.has(c.name)
        ? "System"
        : USER_CONTEXT_CATEGORY_NAMES.has(c.name)
          ? "User Context"
          : "User Context");
    if (group === "System") system.push(c);
    else userContext.push(c);
  }
  return { system, userContext, bufferTokens };
}

/** Share of the context window as a compact percentage ("2.0%", "20.3%", "<0.1%"). */
export function contextShareLabel(used: number, max: number): string {
  if (max <= 0 || used <= 0) return "0.0%";
  const pct = (used / max) * 100;
  if (pct < 0.05) return "<0.1%";
  return `${pct.toFixed(1)}%`;
}

/** Visual severity for a usage percentage meter: quiet until nearing the cap. */
export type MeterTone = "warning" | "danger";

export function meterTone(percent: number): MeterTone | undefined {
  if (percent >= 95) return "danger";
  if (percent >= 80) return "warning";
  return undefined;
}

/** Structured fields for a usage-limit window, shared by the tooltip and usage details. */
export function limitParts(
  l: AgentLimit,
  now: number,
): {
  windowShort: string;
  name: string;
  percent: number;
  resetIn: string | null;
  detail: string;
} {
  const separator = l.window.lastIndexOf(" · ");
  const prefix = separator < 0 ? "" : l.window.slice(0, separator + 3);
  const id = l.window.slice(prefix.length);
  const known = Object.hasOwn(LIMIT_WINDOWS, id) ? LIMIT_WINDOWS[id] : undefined;
  const windowShort = known ? prefix + known.short : l.window;
  const percent = Math.min(100, Math.round(l.usedPercent ?? 0));
  const name = known ? prefix + tx(known.name) : l.window;
  const used = tx`${known && !prefix ? txPart(known.name) : name}: ${percent}% used`;
  if (l.resetsMs == null) {
    return { windowShort, name, percent, resetIn: null, detail: used };
  }
  const resetIn = untilReset(Math.max(0, l.resetsMs - now));
  return {
    windowShort,
    name,
    percent,
    resetIn,
    detail: tx`${used}, resets in ${resetIn}`,
  };
}

/** "5h 19%" for a usage-limit window, and a tooltip saying when it resets. */
export function limitLabel(l: AgentLimit, now: number): { short: string; percent: number; detail: string } {
  const { windowShort, percent, detail } = limitParts(l, now);
  return {
    short: `${windowShort} ${percent}%`,
    percent,
    detail,
  };
}

/** `45m`, `2h 51m`, `5d 3h`. */
export function untilReset(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "$0.42" or "4,211.4 credits": what the session has cost so far. */
export function costLabel(c: AgentCost): string {
  if (c.currency === "credits") {
    const amount = c.amount ?? 0;
    const formatted = new Intl.NumberFormat("en-US", {
      minimumFractionDigits: amount > 0 && amount < 10 ? 1 : 0,
      maximumFractionDigits: 1,
    }).format(amount);
    return tx`${formatted} credits`;
  }
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: c.currency,
    }).format(c.amount ?? 0);
  } catch {
    // Not an ISO 4217 code.
    return `${(c.amount ?? 0).toFixed(2)} ${c.currency}`;
  }
}

/** A turn's or a session's tokens: "in 77.3k · cached 51.3k · out 509". */
export function turnTokensLabel(t: AgentTokens | TokenTotals): string {
  const parts = [tx`in ${tokenCount(t.input)}`];
  if (t.cached) parts.push(tx`cached ${tokenCount(t.cached)}`);
  parts.push(tx`out ${tokenCount(t.output)}`);
  return parts.join(" · ");
}

/** `850`, `83.1k`, `1M`. */
export function tokenCount(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${+(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return `${Math.round(n)}`;
}

/** Time the agent spent on the task's turns; a running one counts up to `now` (`null` when idle). */
export function workTime(entries: readonly AgentEntry[], now: number | null): number {
  const users = entries.filter((e): e is Extract<AgentEntry, { type: "user" }> => e.type === "user");
  let total = 0;
  users.forEach((e, i) => {
    if (e.sentMs == null) return;
    const end = e.doneMs ?? (i === users.length - 1 ? now : null);
    if (end != null && end > e.sentMs) total += end - e.sentMs;
  });
  return total;
}

/** `data:image/png;base64,AAA` → an image attachment. */
export function imageFromDataUrl(url: string, name?: string): AgentImage | null {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (!m || !m[1]!.startsWith("image/")) return null;
  return { mimeType: m[1]!, data: m[2]!, name: name ?? null };
}

export const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|bmp|avif|heic|heif|tiff?)$/i;
/** Larger images are downscaled/re-encoded to fit before sending. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Maximum size of a client-to-host attachment upload (remote / web / mobile). */
export const MAX_UPLOAD_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** Compact human-readable byte size for attachment chips and tooltips. */
export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  avif: "image/avif",
  heic: "image/heic",
  heif: "image/heif",
  tif: "image/tiff",
  tiff: "image/tiff",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/opus",
  flac: "audio/flac",
  weba: "audio/webm",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
};

/** Infers a MIME type from a file path or filename extension when known. */
export function attachmentMimeFromPath(path: string): string | null {
  const base = path.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  return MIME_BY_EXT[base.slice(dot + 1).toLowerCase()] ?? null;
}

export interface AttachmentNotice {
  level: "info" | "warning";
  message: string;
}

/**
 * Non-blocking capability hint for an attached file relative to the active agent's reported
 * capabilities. Returns `null` when the file is natively handled or ordinary text/code.
 */
export function attachmentCapabilityNotice(
  file: Pick<FileRef, "path" | "mimeType">,
  capabilities?: AgentCapabilities | null,
): AttachmentNotice | null {
  const mime = (file.mimeType || attachmentMimeFromPath(file.path) || "").toLowerCase();
  if (!mime) return null;
  if (mime.startsWith("video/")) {
    return {
      level: "warning",
      message: "Video is sent as a file reference; the active agent may not inspect video natively",
    };
  }
  if (mime.startsWith("audio/") && capabilities && !capabilities.audio) {
    return {
      level: "warning",
      message: "Audio is sent as a file reference; this agent does not accept inline audio",
    };
  }
  if (mime === "application/pdf" && capabilities && !capabilities.documents) {
    return {
      level: "info",
      message: "PDF is sent as a file reference; the agent will read it with tools if available",
    };
  }
  if (mime.startsWith("image/") && capabilities && !capabilities.images) {
    return {
      level: "warning",
      message: "This agent does not accept image attachments",
    };
  }
  return null;
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
