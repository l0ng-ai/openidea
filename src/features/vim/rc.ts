/**
 * `~/.openideavimrc` / `~/.ideavimrc`: the safe subset IdeaVim users keep in
 * their rc file — `set` options, `map` variants, `let mapleader` / `maplocalleader` — plus
 * IdeaVim's `:action <id>` / `<Action>(id)` mappings, which run OpenIDEA
 * actions. `source` reads another file by the same rules, and `if` picks the
 * lines to read. Everything else is reported as ignored, never executed.
 */

import { IDEA_ACTIONS } from "@/platform/ideaActions";
import { usePlatform } from "@/platform/platformInfo";
import { bareCommand, blockWord, evaluateCondition, heredocEnd, statementsOf } from "./rcScript";

/** codemirror-vim mapping context; undefined = Normal, Visual and Operator-pending. */
export type MapMode = "normal" | "insert" | "visual" | "operatorPending" | undefined;

export type RcCommand =
  /** `op` is Vim's `+=` (append to a list, add to a number), `-=` (remove, subtract) or `^=` (prepend, multiply). */
  | { kind: "set"; name: string; value: string | boolean; op?: SetOp }
  | { kind: "map"; mode: MapMode; noremap: boolean; lhs: string; rhs: string }
  /** A key mapped to one Ex command, e.g. `<Action>(ReformatCode)` → `action ReformatCode`. */
  | { kind: "mapEx"; mode: MapMode; lhs: string; ex: string };

export type SetOp = "+=" | "-=" | "^=";

export interface RcIgnored {
  /** The sourced file it came from, as written after `source`; absent for the rc file itself. */
  file?: string;
  line: number;
  text: string;
  reason: string;
}

export interface RcParseResult {
  commands: RcCommand[];
  ignored: RcIgnored[];
}

export const RC_FILES = [".openideavimrc", ".ideavimrc"] as const;

const SOURCE_RE = /^so(?:urce)?\s+(.+?)(?:\s+".*)?$/;
/** Name, the shortest abbreviation Vim accepts, and mode: `nn`, `nno`… all mean `nnoremap`. */
const MAP_COMMANDS: [name: string, shortest: string, mode: MapMode][] = [
  ["map", "map", undefined],
  ["nmap", "nm", "normal"],
  ["vmap", "vm", "visual"],
  ["xmap", "xm", "visual"],
  ["imap", "im", "insert"],
  ["omap", "om", "operatorPending"],
  ["noremap", "no", undefined],
  ["nnoremap", "nn", "normal"],
  ["vnoremap", "vn", "visual"],
  ["xnoremap", "xn", "visual"],
  ["inoremap", "ino", "insert"],
  ["onoremap", "ono", "operatorPending"],
];
/**
 * Vim special-key names are case-insensitive (`<esc>`, `<Esc>`, `<CR>`, `<cr>`…), but
 * codemirror-vim compares the exact canonical spelling, so a lowercase `<esc>` in a mapping
 * never matches and the mapping does nothing. Canonical names, keyed by lower-cased name.
 */
const SPECIAL_KEYS: Record<string, string> = {
  esc: "Esc",
  return: "CR",
  enter: "CR",
  cr: "CR",
  bs: "BS",
  backspace: "BS",
  del: "Del",
  delete: "Del",
  ins: "Ins",
  insert: "Ins",
  space: "Space",
  tab: "Tab",
  lt: "lt",
  bar: "|",
  bslash: "\\",
  left: "Left",
  right: "Right",
  up: "Up",
  down: "Down",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
};

/** Rewrites `<esc>`/`<cr>`/`<c-c>`… to the exact `<Esc>`/`<CR>`/`<C-c>` codemirror-vim matches. */
function normalizeVimKeys(keys: string, rhs = false): string {
  return keys.replace(/<([^<>\s]+)>/g, (whole, inner: string) => {
    const m = /^((?:[csamd]-)*)(.+)$/i.exec(inner);
    if (!m) return whole;
    const prefixes = m[1]!.toUpperCase().split("-");
    const name = m[2]!;
    const lower = name.toLowerCase();
    let canonical = Object.hasOwn(SPECIAL_KEYS, lower)
      ? SPECIAL_KEYS[lower]!
      : /^f(?:[1-9]|1[0-2])$/.test(lower)
        ? name.toUpperCase()
        : prefixes.length > 1 && name.length === 1
          ? name
          : null;
    if (canonical === null) return whole;
    if (canonical === "lt") canonical = rhs ? "<lt>" : "<";
    // Vim's M- aliases Alt; D- is Command (the engine's M-).
    const mods = [
      prefixes.includes("C") ? "C-" : "",
      prefixes.includes("A") || prefixes.includes("M") ? "A-" : "",
      prefixes.includes("D") ? "M-" : "",
    ].join("");
    const shift = prefixes.includes("S");
    if (shift && canonical.length === 1) canonical = canonical.toUpperCase();
    if (!mods && canonical.length === 1) return canonical;
    if (!mods && canonical === "<lt>") return canonical;
    return `<${mods}${shift ? "S-" : ""}${canonical}>`;
  });
}
/** Options the Vim engine implements (others, e.g. IdeaVim's `ideajoin`, are reported as ignored). */
const SUPPORTED_OPTIONS = new Set([
  "textwidth",
  "tw",
  "pcre",
  "insertModeEscKeysTimeout",
  "langmap",
  "lmap",
  "clipboard",
  "cb",
  "number",
  "nu",
  "relativenumber",
  "rnu",
  "ignorecase",
  "ic",
  "smartcase",
  "scs",
]);
/** Options the engine has no switch for because it always works that way: turning them on is no problem to report. */
const ALWAYS_ON_OPTIONS = new Set(["hlsearch", "hls", "incsearch", "is"]);
/** Flags stand before the left-hand side only, in any order, with or without spaces: `<nowait><silent>gd`. */
const MAP_FLAGS_RE = /^(?:\s*<(?:silent|unique|nowait|buffer|expr|script|special)>)*/i;

function leaderKeys(value: string): string {
  if (value === " " || /^\\?<space>$/i.test(value)) return "<Space>";
  return value;
}

/** `let mapleader = ","` / `"\<Space>"` / `' '`, with or without a trailing comment: the quoted value, or null. */
function parseLetValue(rest: string): string | null {
  const m = /^=\s*(?:"((?:\\.|[^"\\])*\\?)"|'([^']*)')\s*(?:".*)?$/.exec(rest);
  if (!m) return null;
  return m[1] !== undefined ? m[1].replace(/\\(<[^>]+>)/g, "$1").replace(/\\(["\\])/g, "$1") : m[2]!;
}

function splitArgs(s: string): string[] {
  return s.trim().split(/\s+/).filter(Boolean);
}

/** `<Action>(id)` or `:action id<CR>` (also `:<C-u>action`) as an Ex command line. */
export function exOfRhs(rhs: string): string | null {
  const action = /^<Action>\(([^)\s]+)\)$/i.exec(rhs);
  if (action) return `action ${action[1]}`;
  const ex = /^:(?:<C-u>)?([^<]+)<(?:CR|Enter|Return)>$/i.exec(rhs);
  return ex ? ex[1]!.trim() : null;
}

/** The file's lines, trimmed, each with the `\` continuation lines after it; `"\ ` lines between those are comments. */
function logicalLines(text: string): { line: number; text: string }[] {
  const lines: { line: number; text: string }[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const continued = /^\s*\\(.*)$/.exec(raw);
    const last = lines.at(-1);
    if (continued && last) last.text += continued[1]!;
    else if (!/^\s*"\\ /.test(raw)) lines.push({ line: i + 1, text: raw });
  });
  return lines.map(({ line, text: joined }) => ({ line, text: bareCommand(joined) }));
}

/** What `source` lines name, for reading them ahead of the synchronous parse. */
export function sourcedPaths(text: string): string[] {
  return logicalLines(text)
    .flatMap((line) => statementsOf(line.text))
    .flatMap((statement) => {
      const m = SOURCE_RE.exec(statement);
      return m ? [m[1]!.trim()] : [];
    });
}

/** `sources` holds the text of sourced files by the path written in the rc file; null = unreadable. */
export function parseVimrc(text: string, sources?: ReadonlyMap<string, string | null>): RcParseResult {
  const commands: RcCommand[] = [];
  const ignored: RcIgnored[] = [];
  let leader = "\\";
  let localLeader = "\\";
  const assigned = new Set<string>();

  const runCommand = (line: string, ignore: (reason: string) => void) => {
    // Flags may follow a map command without a space: `nmap<silent> gd x`.
    const word = /^(?:[a-z]+(?=<)|\S+)/.exec(line)![0];
    const rest = line.slice(word.length);

    if (word === "set" || word === "se") {
      // A quote inside a word stays: `langmap` values can hold one.
      const options = splitArgs(rest.replace(/\s".*$/, ""));
      if (!options.length) return ignore("set without options");
      for (const opt of options) {
        const eq = /^([a-zA-Z]+)([-+^]?)=(.*)$/.exec(opt);
        let cmd: RcCommand | null = null;
        if (eq) {
          cmd = { kind: "set", name: eq[1]!, value: eq[3]!, ...(eq[2] ? { op: `${eq[2]}=` as SetOp } : {}) };
        } else if (/^[a-zA-Z]+$/.test(opt)) {
          const negated = !SUPPORTED_OPTIONS.has(opt) && opt.startsWith("no") && SUPPORTED_OPTIONS.has(opt.slice(2));
          cmd = { kind: "set", name: negated ? opt.slice(2) : opt, value: !negated };
        }
        if (ALWAYS_ON_OPTIONS.has(opt)) continue;
        if (!cmd) ignore(`unsupported option syntax: ${opt}`);
        else if (!SUPPORTED_OPTIONS.has(cmd.name)) ignore(`option not supported: ${cmd.name}`);
        else commands.push(cmd);
      }
      return;
    }

    if (word === "let") {
      const m = /^let\s+(?:g:)?map(local)?leader\s*(=.*)$/.exec(line);
      const value = m ? parseLetValue(m[2]!) : null;
      if (value === null || value === "") return ignore("only `let mapleader` and `let maplocalleader` are supported");
      if (m![1]) localLeader = leaderKeys(value);
      else leader = leaderKeys(value);
      return;
    }

    const map = MAP_COMMANDS.find(([name, shortest]) => name.startsWith(word) && word.startsWith(shortest));
    if (map) {
      const flags = MAP_FLAGS_RE.exec(rest)![0];
      const sides = /^\s*(\S+)\s+(.+)$/.exec(rest.slice(flags.length));
      if (!sides) return ignore("mapping needs a left and right side");
      // The right-hand side is a Vim script expression, not keys to type.
      if (/<expr>/i.test(flags)) return ignore("<expr> mappings are not supported");
      const withLeader = (keys: string) =>
        keys.replace(/<(local)?leader>/gi, (_, local?: string) => (local ? localLeader : leader));
      const lhs = normalizeVimKeys(withLeader(sides[1]!));
      const rawRhs = withLeader(sides[2]!);
      const [name, , mode] = map;
      const ex = exOfRhs(rawRhs);
      if (ex) commands.push({ kind: "mapEx", mode, lhs, ex });
      else
        commands.push({
          kind: "map",
          mode,
          noremap: name.endsWith("noremap"),
          lhs,
          // Typed in Insert mode, `<Nop>` would be five characters.
          rhs: /^<nop>$/i.test(rawRhs) ? "" : normalizeVimKeys(rawRhs, true),
        });
      return;
    }

    ignore(`unsupported command: ${word}`);
  };

  const runFile = (fileText: string, file?: string, active: readonly string[] = []) => {
    /** The open `if`s: one waits for a branch to run, runs it, or is done with it. All branches of an unknown one run. */
    const ifs: { state: "waiting" | "running" | "done" | "unknown"; ignore: (reason: string) => void }[] = [];
    /** The function, loop or `catch` being skipped, with how many blocks deep the line is. */
    let skipped: { depth: number; word: string; ignore: (reason: string) => void } | null = null;
    /** The text in another language being skipped. */
    let heredoc: { marker: string; ignore: (reason: string) => void } | null = null;

    for (const { line, text: whole } of logicalLines(fileText)) {
      if (heredoc) {
        if (whole === heredoc.marker) heredoc = null;
        continue;
      }
      if (!whole || whole.startsWith('"')) continue;
      for (const statement of statementsOf(whole)) {
        const ignore = (reason: string) => {
          ignored.push({ ...(file === undefined ? {} : { file }), line, text: statement, reason });
        };
        const current = ifs.at(-1);
        const running = !skipped && (!current || current.state === "running" || current.state === "unknown");
        const block = blockWord(statement);
        const word = block?.word;
        const marker = heredocEnd(statement);
        if (running && /^(?:let|cons|unl)/.test(statement))
          for (const [name] of statement.matchAll(/\w+/g)) assigned.add(name);
        if (marker !== null) {
          if (running) ignore(`unsupported command: ${/^\w+/.exec(statement)![0]}`);
          heredoc = { marker, ignore };
        } else if (skipped) {
          if (word === "function" || word === "loop" || word === "try") skipped.depth++;
          else if (word === "end" || (word === "finally" && skipped.depth === 1)) skipped.depth--;
          if (!skipped.depth) skipped = null;
        } else if (word === "function" || word === "loop" || word === "catch") {
          if (running) ignore(`unsupported command: ${/^\w+/.exec(statement)![0]}`);
          skipped = { depth: 1, word, ignore };
        } else if (word === "if" || word === "elseif") {
          if (word === "elseif" && !current) {
            ignore("elseif without if");
            continue;
          }
          const evaluate = word === "if" ? running : current!.state === "waiting";
          const value = evaluate && evaluateCondition(block!.rest, { os: usePlatform.getState().os, assigned });
          if (value === undefined) ignore("condition not supported");
          const state = !evaluate ? "done" : value === undefined ? "unknown" : value ? "running" : "waiting";
          if (word === "if") ifs.push({ state, ignore });
          else if (current!.state !== "unknown") current!.state = state;
        } else if (word === "else") {
          const trailing = !/^\s*(?:"|$)/.test(block!.rest);
          if (!current) ignore("else without if");
          else if (current.state === "running") current.state = "done";
          else if (current.state === "waiting") {
            // `else if x` is not `elseif x`: Vim rejects the line.
            if (trailing) ignore("unexpected text after else");
            current.state = trailing ? "done" : "running";
          }
        } else if (word === "endif") {
          if (!ifs.pop()) ignore("endif without if");
        } else if (!running) {
          continue;
        } else if (word === "finish") {
          if (!ifs.some((open) => open.state === "unknown")) return;
          ignore("finish under a condition that is not supported");
        } else {
          const path = SOURCE_RE.exec(statement)?.[1]!.trim();
          if (path === undefined) {
            runCommand(statement, ignore);
            continue;
          }
          const sourced = sources?.get(path);
          if (active.includes(path)) ignore("file sources itself");
          else if (typeof sourced !== "string") ignore("cannot read file");
          else runFile(sourced, path, [...active, path]);
        }
      }
    }
    if (heredoc) heredoc.ignore(`missing ${heredoc.marker}`);
    else if (skipped) skipped.ignore(`missing end of ${skipped.word}`);
    else for (const open of ifs) open.ignore("missing endif");
  };

  runFile(text);
  return { commands, ignored };
}

/** The OpenIDEA action for an `:action` argument: an IdeaVim id, or one of ours as is. */
export function resolveActionId(id: string): string {
  return IDEA_ACTIONS[id] ?? id;
}
