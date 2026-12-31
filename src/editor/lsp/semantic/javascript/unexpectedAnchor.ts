/**
 * IntelliJ's RegExpUnexpectedAnchor inspection for regular expression literals: a `^` that something
 * always comes before, as in `/a^b/`, or a `$` that something always comes after, as in `/a$b/`. As
 * there, it has no quick fix. IDEA looks at the neighbour of the anchor only and also reports `/$^/`;
 * here an anchor is reported when it can't match, so `/(a|^)b/` and `/a?^b/` are left alone.
 */
import { tx } from "@/platform/i18n";
import { REGEXP_UNEXPECTED_ANCHOR_INSPECTION, REGEXP_UNEXPECTED_ANCHOR_PRODUCER } from "@/platform/inspections";
import { classEnd, regExpInspection, type RegExpProblem } from "./regExpInspection";

/** What follows the `(` of a group that isn't a plain capturing one: a lookaround, a name, or modifiers. */
const GROUP_START = /\?(?:(<?[=!])|<[^>]+>|([ims]*(?:-[ims]*)?):)/y;
/** `\012` is one character, an octal escape. */
const ESCAPE = /\\(?:0[0-7]{0,2}|c[a-zA-Z]|x[\da-fA-F]{2}|u[\da-fA-F]{4}|k<[^>]+>|[1-9]\d*|[^])/y;
/** With the `u` or `v` flag; there an escaped surrogate pair is one character. */
const UNICODE_ESCAPE = /\\(?:u[dD][89abAB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}|u\{[\da-fA-F]+\}|[pP]\{[^}]*\})/y;
const QUANTIFIER = /(?:([*+?])|\{(\d+)(,\d*)?\})\??/y;
const LINE_TERMINATORS = ["\n", "\r", "\u2028", "\u2029"];

/** The direction from an anchor to what must not be there. */
type Direction = -1 | 1;

/** A part of a branch. */
interface Item {
  /** Whether it can match without taking a character. */
  nullable: boolean;
  /** The source of a part that takes characters; null when what it takes is not known. */
  atom?: string | null;
  group?: Group;
}

/** A group of any kind, or the whole expression. */
interface Group {
  parent: Group | null;
  /** Where it is in its parent. */
  branch: Item[];
  index: number;
  /** `=`, `!`, `<=` or `<!` for a lookaround. */
  look: string;
  /** Whether it, or a group around it, changes the flags, as `(?m:…)` does. */
  modified: boolean;
  repeated: boolean;
  branches: Item[][];
}

interface Anchor extends RegExpProblem {
  direction: Direction;
  group: Group;
  branch: Item[];
  index: number;
}

/** The anchors of `source` (a literal's text between its slashes) that can't match where they are. */
export function unexpectedAnchors(source: string, flags = ""): RegExpProblem[] {
  const unicode = /[uv]/.test(flags);
  const newGroup = (parent: Group | null, look = "", modified = false): Group => ({
    parent,
    branch: parent?.branches.at(-1) ?? [],
    index: parent?.branches.at(-1)!.length ?? 0,
    look,
    modified,
    repeated: false,
    branches: [[]],
  });
  const anchors: Anchor[] = [];
  let current = newGroup(null);
  for (let i = 0; i < source.length;) {
    const char = source[i]!;
    const branch = current.branches.at(-1)!;
    let item: Item;
    if (char === "|") {
      current.branches.push([]);
      i++;
      continue;
    } else if (char === "(") {
      let look = "";
      let { modified } = current;
      i++;
      if (source[i] === "?") {
        GROUP_START.lastIndex = i;
        const start = GROUP_START.exec(source);
        if (!start) return [];
        i = GROUP_START.lastIndex;
        look = start[1] ?? "";
        modified ||= !!start[2];
      }
      current = newGroup(current, look, modified);
      continue;
    } else if (char === ")") {
      if (!current.parent) return [];
      const nullable = !!current.look || current.branches.some((items) => items.every((it) => it.nullable));
      item = { nullable, group: current };
      i++;
      current = current.parent;
    } else if (char === "^" || char === "$") {
      const direction = char === "^" ? -1 : 1;
      anchors.push({ from: i, to: i + 1, direction, group: current, branch, index: branch.length });
      item = { nullable: true, atom: "" };
      i++;
    } else if (char === "[") {
      const from = i;
      i = classEnd(source, i, flags.includes("v"));
      if (i < 0) return [];
      const atom = source.slice(from, i);
      // `\q{…}` can hold strings, the empty one too.
      item = flags.includes("v") && atom.includes("\\q") ? { nullable: true, atom: null } : { nullable: false, atom };
    } else if (char === "\\") {
      UNICODE_ESCAPE.lastIndex = ESCAPE.lastIndex = i;
      const escape = (unicode && UNICODE_ESCAPE.exec(source)) || ESCAPE.exec(source);
      if (!escape) return [];
      const [atom] = escape;
      i += atom.length;
      if (/^\\[bB]$/.test(atom)) item = { nullable: true, atom: "" };
      // A back reference; one to a group without a match takes nothing.
      else if (/^\\(?:[1-9]|k<)/.test(atom)) item = { nullable: true, atom: null };
      else item = { nullable: false, atom };
    } else {
      const atom = unicode ? String.fromCodePoint(source.codePointAt(i)!) : char;
      item = { nullable: false, atom };
      i += atom.length;
    }
    QUANTIFIER.lastIndex = i;
    const quantifier = QUANTIFIER.exec(source);
    if (quantifier) {
      i = QUANTIFIER.lastIndex;
      const [, sign, min] = quantifier;
      if (sign ? sign !== "+" : Number(min) === 0) item.nullable = true;
      if (item.group) item.group.repeated = sign !== "?";
    }
    current.branches.at(-1)!.push(item);
  }
  if (current.parent) return [];

  /** By the source of an atom: whether it can take a line terminator. */
  const taking = new Map<string, boolean>();
  function takesLineTerminator(atom: string, modified: boolean): boolean {
    const atomFlags = flags.replace(/[^isuv]/g, "") + (modified && !flags.includes("s") ? "s" : "");
    const key = `${atomFlags}/${atom}`;
    let takes = taking.get(key);
    if (takes === undefined) {
      try {
        const expression = new RegExp(`^(?:${atom})$`, atomFlags);
        takes = LINE_TERMINATORS.some((terminator) => expression.test(terminator));
      } catch {
        // Syntax this engine doesn't know.
        takes = true;
      }
      taking.set(key, takes);
    }
    return takes;
  }

  /** Whether the first (`direction` 1) or last (-1) character that `item` takes can be a line terminator. */
  function startsLine({ atom, group }: Item, direction: Direction, modified: boolean): boolean {
    if (!group) return atom === null || (!!atom && takesLineTerminator(atom, modified));
    if (group.look) return false;
    return group.branches.some((items) => {
      for (let i = direction === 1 ? 0 : items.length - 1; i >= 0 && i < items.length; i += direction) {
        const item = items[i]!;
        if (startsLine(item, direction, group.modified)) return true;
        if (!item.nullable) return false;
      }
      return false;
    });
  }

  function canMatch({ direction, group: innermost, branch: own, index: at }: Anchor): boolean {
    // `(?-m:…)` counts as multiline too: that only reports less.
    const multiline = innermost.modified || flags.includes("m");
    let [group, branch, index] = [innermost, own, at];
    for (;;) {
      for (let i = index + direction; i >= 0 && i < branch.length; i += direction) {
        const item = branch[i]!;
        if (multiline && startsLine(item, direction, group.modified)) return true;
        if (!item.nullable) return false;
      }
      // What is before a lookbehind's match, or after a lookahead's, is not in the expression.
      if (!group.parent || (direction === 1 ? /^[=!]/ : /^</).test(group.look)) return true;
      // The previous or the next round of `(…)+`.
      if (multiline && group.repeated && startsLine({ nullable: false, group }, direction, group.modified)) return true;
      ({ branch, index, parent: group } = group as Group & { parent: Group });
    }
  }

  return anchors.filter((anchor) => !canMatch(anchor)).map(({ from, to }) => ({ from, to }));
}

export const unexpectedAnchorExtension = regExpInspection({
  inspection: REGEXP_UNEXPECTED_ANCHOR_INSPECTION,
  producer: REGEXP_UNEXPECTED_ANCHOR_PRODUCER,
  find: unexpectedAnchors,
  message: (text) => tx`Anchor '${text}' in unexpected position: it can never match here`,
}).extension;
