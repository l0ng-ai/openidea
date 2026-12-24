/** The targets and variables a makefile defines and the places that name them, read from its text (LF line breaks). */
import { recipePrefix } from "@/platform/makefile";

export interface Name {
  name: string;
  from: number;
  to: number;
}

export interface Reference extends Name {
  kind: "target" | "variable" | "include";
}

export interface Makefile {
  targets: Name[];
  /** One entry per assignment (`+=` too) and `define`. */
  variables: Name[];
  references: Reference[];
  /** Where the prerequisites of each rule are, up to its recipe or comment, and the targets they belong to. */
  prerequisites: { from: number; to: number; targets: string[] }[];
}

/** A line with the lines a `\` continues it with, their breaks replaced by as many spaces. */
interface Line {
  text: string;
  from: number;
}

const MODIFIERS = String.raw`(?:(?:override|export|private)\s+)*`;
const ASSIGNMENT = new RegExp(String.raw`^(\s*${MODIFIERS})([^\s:#=;]+?)\s*(?::{1,3}|[+?!])?=`);
const DEFINE = new RegExp(String.raw`^(\s*${MODIFIERS}define\s+)([^\s:#=]+?)\s*(?:(?::{1,3}|[+?!])?=\s*)?$`);
const DEFINE_START = new RegExp(String.raw`^\s*${MODIFIERS}define(?:\s|$)`);
const INCLUDE = /^\s*(?:-include|sinclude|include)\s/;
/** Directives followed by variables: `ifdef NAME`; `export`, `unexport` and `undefine` with names alone. */
const NAMING = /^\s*(?:(?:else\s+)?ifn?def|(?:override\s+)?(?:un)?export|(?:override\s+)?undefine)(?:\s|$)/;
const CONDITION = /^\s*(?:else\s+)?ifn?def\s/;
const DIRECTIVE = /^\s*(?:else|endif|ifeq|ifneq)(?:\s|\(|$)/;
/** `.PHONY`, `.DEFAULT` and the like: not targets anyone refers to. */
const SPECIAL_TARGET = /^\.[A-Z_]+$/;
/** Inside `$(`: a variable's name, or a function that takes one. */
const VARIABLE = /^(\s*(?:(?:call|origin|flavor|value)\s+)?)([^\s:#=(){}$,]+)/;

/** Make takes `./name` and `name` for the same file. */
export const plainName = (name: string) => name.replace(/^(?:\.\/+)+(?=.)/, "");

/** The end of the `$(…)`, `${…}`, `$$` or `$x` at `at`; the end of `text` when it isn't closed. */
function referenceEnd(text: string, at: number): number {
  const open = text[at + 1];
  if (open !== "(" && open !== "{") return Math.min(at + 2, text.length);
  const close = open === "(" ? ")" : "}";
  let depth = 0;
  for (let i = at + 1; i < text.length; i++) {
    if (text[i] === open) depth++;
    else if (text[i] === close && --depth === 0) return i + 1;
  }
  return text.length;
}

/** `text` with every `$…` replaced by `$` characters and, outside a recipe, without its comment. */
function codeOf(text: string, recipe: boolean): string {
  let code = "";
  for (let at = 0; at < text.length;) {
    const char = text[at]!;
    if (char === "$") {
      const end = referenceEnd(text, at);
      code += "$".repeat(end - at);
      at = end;
    } else if (char === "#" && !recipe && text[at - 1] !== "\\") break;
    else {
      code += char;
      at++;
    }
  }
  return code;
}

function logicalLines(text: string): Line[] {
  const lines: Line[] = [];
  for (const match of text.matchAll(/(?:\\\n|[^\n])+/g))
    lines.push({ text: match[0].replace(/\\\n/g, "  "), from: match.index });
  return lines;
}

const words = (code: string, offset: number): Name[] =>
  [...code.matchAll(/\S+/g)].map((m) => ({
    name: m[0],
    from: offset + m.index,
    to: offset + m.index + m[0].length,
  }));

/** Words that spell a file or target name in full. */
const literal = ({ name }: Name) => !/[$%*?[\]|]/.test(name);

/** The variables `text` expands: `$(NAME)`, `${NAME:.c=.o}`, `$(call NAME,…)`, `$X`. */
function expansions(text: string, offset: number): Reference[] {
  const found: Reference[] = [];
  for (let at = text.indexOf("$"); at >= 0; at = text.indexOf("$", at)) {
    const open = text[at + 1];
    if (open !== "(" && open !== "{") {
      if (open && /\w/.test(open))
        found.push({ kind: "variable", name: open, from: offset + at + 1, to: offset + at + 2 });
      at += 2;
      continue;
    }
    at += 2;
    const match = VARIABLE.exec(text.slice(at));
    if (!match) continue;
    const from = at + match[1]!.length;
    const to = at + match[0].length;
    // `$(NAME` ends or takes a substitution here; before a space it is a function (`$(wildcard …)`).
    const ends = match[1]!.trim() ? /^\s*(?:[,)}]|$)/ : /^(?:[:)}]|$)/;
    if (ends.test(text.slice(to)))
      found.push({ kind: "variable", name: match[2]!, from: offset + from, to: offset + to });
    at = to;
  }
  return found;
}

/** Whether a recipe can follow: not after `target: NAME = value`. */
function readRule(code: string, from: number, colon: number, file: Makefile): boolean {
  const heads = words(code.slice(0, colon).replace(/&$/, " "), from);
  const targets = heads.filter((t) => literal(t) && !SPECIAL_TARGET.test(t.name));
  file.targets.push(...targets.map((t) => ({ ...t, name: plainName(t.name) })));

  let start = colon + 1 + (code[colon + 1] === ":" ? 1 : 0);
  // `target: NAME = value` sets a variable for that target.
  if (assignment(code.slice(start), from + start, file)) return false;
  const recipe = code.indexOf(";", start);
  const end = recipe < 0 ? code.length : recipe;
  // `targets: target-pattern: prerequisite-patterns`
  const pattern = code.slice(start, end).indexOf(":");
  if (pattern >= 0) start += pattern + 1;
  file.prerequisites.push({ from: from + start, to: from + end, targets: targets.map((t) => plainName(t.name)) });
  for (const word of words(code.slice(start, end), from + start))
    if (literal(word)) file.references.push({ ...word, kind: "target", name: plainName(word.name) });
  return true;
}

function assignment(code: string, offset: number, file: Makefile): boolean {
  const match = ASSIGNMENT.exec(code);
  if (!match) return false;
  const name = match[2]!;
  const from = offset + match[1]!.length;
  if (!name.includes("$")) file.variables.push({ name, from, to: from + name.length });
  return true;
}

export function parseMakefile(text: string): Makefile {
  const file: Makefile = { targets: [], variables: [], references: [], prerequisites: [] };
  let defines = 0;
  let prefix = "\t";
  // The prefix starts a recipe line only after a rule; an assignment or a directive other than a condition ends it.
  // A tab still does under another prefix, which may be set in one branch of a condition only.
  let inRule = false;
  for (const { text: line, from } of logicalLines(text)) {
    const recipe = (line.startsWith(prefix) || line.startsWith("\t")) && (inRule || defines > 0);
    const code = codeOf(line, recipe);
    file.references.push(...expansions(line.slice(0, code.length), from));
    if (recipe && !defines) continue;
    if (DEFINE_START.test(code)) {
      inRule = false;
      const define = DEFINE.exec(code);
      if (!defines++ && define && !define[2]!.includes("$")) {
        const start = from + define[1]!.length;
        file.variables.push({ name: define[2]!, from: start, to: start + define[2]!.length });
      }
      continue;
    }
    if (defines) {
      if (/^\s*endef\s*$/.test(code)) defines--;
      continue;
    }
    if (assignment(code, from, file)) {
      inRule = false;
      prefix = recipePrefix(line, prefix);
      continue;
    }
    const kind: Reference["kind"] | null = INCLUDE.test(code) ? "include" : NAMING.test(code) ? "variable" : null;
    if (kind) {
      if (!CONDITION.test(code)) inRule = false;
      const names = words(code, from).filter(literal);
      file.references.push(
        ...names.slice(names.findIndex((w) => !/^(?:else|override)$/.test(w.name)) + 1).map((w) => ({ ...w, kind })),
      );
      continue;
    }
    const colon = code.indexOf(":");
    if (/^\s*vpath(?:\s|$)/.test(code)) inRule = false;
    else if (colon > 0 && !DIRECTIVE.test(code)) inRule = readRule(code, from, colon, file);
  }
  return file;
}

/** The name at `pos`, its end included. */
export const referenceAt = ({ references }: Makefile, pos: number): Reference | undefined =>
  references.find((r) => r.from <= pos && pos <= r.to);
