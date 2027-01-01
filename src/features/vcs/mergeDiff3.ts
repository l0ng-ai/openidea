/**
 * Three-way merge behind the merge editor, ported from IntelliJ's merge tool
 * (`MergeRangeUtil.getMergeType`, `SimpleHelper`): the changes between the sides at line
 * level, each classified as one-sided, identical or conflicting, and the word-level merge
 * that resolves a conflict whose sides touched different words.
 */
import type { MergeIgnore } from "./mergeOptions";
import { diff } from "@codemirror/merge";
import { changesBetween, optimizeLineChunks, unchangedBetween } from "./chunkOptimizer";
import { myersDiff } from "./myersDiff";

/** A change between the base (A) and a side (B), in tokens. */
interface Delta {
  fromA: number;
  toA: number;
  fromB: number;
  toB: number;
}

/** A half-open token range. */
type Span = readonly [from: number, to: number];

/** What the sides hold in place of one stretch of the base. */
export interface Cluster {
  left: Span;
  base: Span;
  right: Span;
}

// Tokens are interned into BMP characters so the string diff of @codemirror/merge can
// compare them. Control characters and the surrogate range stay unused.
const FIRST_CHAR = 0x100;
const SURROGATES = 0x800;
const MAX_TOKENS = 0x10000 - FIRST_CHAR - SURROGATES;

const charFor = (id: number) => {
  const code = FIRST_CHAR + id;
  return String.fromCharCode(code < 0xd800 ? code : code + SURROGATES);
};

/**
 * The stretches of the base that either side changed. Changes of the two sides that
 * overlap or touch form one cluster, so two edits next to each other conflict, as in
 * IntelliJ. `null` when there are too many distinct tokens to compare.
 */
export function diff3(
  left: readonly string[],
  base: readonly string[],
  right: readonly string[],
  key: (token: string) => string = (token) => token,
  timeout?: number,
  /** The tokens are lines: move the changes to where a reader expects their boundaries. */
  optimizeLines = false,
): Cluster[] | null {
  const ids = new Map<string, string>();
  const encode = (tokens: readonly string[]): string | null => {
    let out = "";
    for (const token of tokens) {
      const k = key(token);
      let c = ids.get(k);
      if (c === undefined) {
        if (ids.size >= MAX_TOKENS) return null;
        c = charFor(ids.size);
        ids.set(k, c);
      }
      out += c;
    }
    return out;
  };
  const b = encode(base);
  const l = encode(left);
  const r = encode(right);
  if (b === null || l === null || r === null) return null;
  const config = timeout === undefined ? undefined : { timeout };
  const weights = (tokens: readonly string[]) => tokens.map((t) => t.replace(/\s/g, "").length);
  const against = (side: string, sideTokens: readonly string[]): readonly Delta[] => {
    // The shortest diff lines up text the sides share the same way for both; past its cost
    // limit, the diff of @codemirror/merge is quicker and good enough.
    const found = myersDiff(b, side) ?? diff(b, side, config);
    if (!optimizeLines) return found;
    const moved = optimizeLineChunks(
      b,
      side,
      weights(base),
      weights(sideTokens),
      unchangedBetween(
        found.map((c) => [c.fromA, c.toA, c.fromB, c.toB]),
        b.length,
        side.length,
      ),
    );
    return changesBetween(moved, b.length, side.length).map(([fromA, toA, fromB, toB]) => ({ fromA, toA, fromB, toB }));
  };
  const lc = against(l, left);
  const rc = against(r, right);

  const clusters: Cluster[] = [];
  let i = 0;
  let j = 0;
  // How far each side's tokens are shifted from the base's by the changes before the cluster.
  let shiftL = 0;
  let shiftR = 0;
  while (i < lc.length || j < rc.length) {
    const fromLeft = i < lc.length && (j >= rc.length || lc[i]!.fromA <= rc[j]!.fromA);
    const first = fromLeft ? lc[i]! : rc[j]!;
    const start = first.fromA;
    let end = first.toA;
    let growL = 0;
    let growR = 0;
    if (fromLeft) {
      growL += first.toB - first.fromB - (first.toA - first.fromA);
      i++;
    } else {
      growR += first.toB - first.fromB - (first.toA - first.fromA);
      j++;
    }
    for (let progressed = true; progressed;) {
      progressed = false;
      while (i < lc.length && lc[i]!.fromA <= end) {
        const c = lc[i++]!;
        end = Math.max(end, c.toA);
        growL += c.toB - c.fromB - (c.toA - c.fromA);
        progressed = true;
      }
      while (j < rc.length && rc[j]!.fromA <= end) {
        const c = rc[j++]!;
        end = Math.max(end, c.toA);
        growR += c.toB - c.fromB - (c.toA - c.fromA);
        progressed = true;
      }
    }
    clusters.push({
      base: [start, end],
      left: [start + shiftL, end + shiftL + growL],
      right: [start + shiftR, end + shiftR + growR],
    });
    shiftL += growL;
    shiftR += growR;
  }
  return clusters;
}

/** Which sides changed a stretch, and whether the changes agree. */
export type ChangeKind = "left" | "right" | "both" | "conflict";

/**
 * Classifies a stretch from its texts in each version (`MergeRangeUtil.getMergeType`).
 * `same` compares texts; `null` when neither side changed it.
 */
function classify(
  left: string,
  base: string,
  right: string,
  same: (a: string, b: string) => boolean,
): ChangeKind | null {
  if (base === "") {
    if (left === "") return "right";
    if (right === "") return "left";
    return same(left, right) ? "both" : "conflict";
  }
  if (left === "" && right === "") return "both";
  const unchangedLeft = same(base, left);
  const unchangedRight = same(base, right);
  if (unchangedLeft && unchangedRight) return null;
  if (unchangedLeft) return "right";
  if (unchangedRight) return "left";
  return same(left, right) ? "both" : "conflict";
}

/** Lines of `text`, each with its terminator, so joining them gives `text` back. */
export const splitLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+/g) ?? [];

/** One stretch the sides changed, with the text each version has there. */
export interface TextChange {
  /** Offsets of the stretch in the base. */
  baseFrom: number;
  baseTo: number;
  /** Offsets of the stretch in the left and the right version. */
  leftFrom: number;
  leftTo: number;
  rightFrom: number;
  rightTo: number;
  left: string;
  base: string;
  right: string;
  kind: ChangeKind;
  /**
   * The word-level merge of a conflict, when the sides changed different words, or the merge of
   * another change where the sides differ in ignored whitespace.
   */
  auto: string | null;
}

/** Which sides changed a stretch, whitespace included. */
function exactKind(left: string, base: string, right: string): ChangeKind | null {
  if (left === base) return right === base ? null : "right";
  return right === base ? "left" : "both";
}

/**
 * The lines between two clusters are equal under the ignore policy, but may differ in what it
 * ignores. As in IntelliJ (`IgnoringChangeBuilder`) those are changes too: they never conflict,
 * and dropping them would lose, say, the indentation of a block that one side wrapped in an `if`.
 */
function ignoredChanges(
  left: readonly string[],
  base: readonly string[],
  right: readonly string[],
  [l, b, r]: readonly [number, number, number],
  count: number,
): { cluster: Cluster; kind: ChangeKind }[] {
  const out: { cluster: Cluster; kind: ChangeKind }[] = [];
  let start = 0;
  let current: ChangeKind | null = null;
  for (let i = 0; i <= count; i++) {
    const kind = i < count ? exactKind(left[l + i]!, base[b + i]!, right[r + i]!) : null;
    if (kind === current) continue;
    if (current)
      out.push({
        cluster: { left: [l + start, l + i], base: [b + start, b + i], right: [r + start, r + i] },
        kind: current,
      });
    start = i;
    current = kind;
  }
  return out;
}

/** The indentation of a line, its text, and what follows it. */
function lineParts(line: string): [string, string, string] {
  const end = line.trimEnd().length;
  const start = end ? line.length - line.trimStart().length : line.replace("\n", "").length;
  return [line.slice(0, start), line.slice(start, end), line.slice(Math.max(start, end))];
}

/**
 * The merge of a change that is no conflict under the ignore policy, though both sides changed it:
 * the edit of one side with the indentation of the other. Where both changed the same part of a
 * line, `prefer` has it.
 */
function mergeIgnored(left: string, base: string, right: string, prefer: "left" | "right"): string | null {
  const [ls, bs, rs] = [splitLines(left), splitLines(base), splitLines(right)];
  if (ls.length !== bs.length || rs.length !== bs.length) return tryResolve(left, base, right);
  return bs
    .map((line, i) => {
      const [l, b, r] = [lineParts(ls[i]!), lineParts(line), lineParts(rs[i]!)];
      return b.map((part, k) => (l[k] === part || (prefer === "right" && r[k] !== part) ? r[k] : l[k])).join("");
    })
    .join("");
}

/** The changes between the versions line by line; `null` when the files are too different to compare. */
export function mergeChanges(
  left: string,
  base: string,
  right: string,
  ignore: MergeIgnore = "none",
): TextChange[] | null {
  const lines = [splitLines(left), splitLines(base), splitLines(right)] as const;
  // Compare keys only. The ranges and the text applied to Result always come from the originals.
  const key = (line: string) => {
    if (ignore === "none") return line;
    if (ignore === "whitespace") return line.replace(HORIZONTAL_SPACE, "");
    return line.trim() + (line.endsWith("\n") ? "\n" : "");
  };
  const clusters = diff3(lines[0], lines[1], lines[2], key, 3000, true);
  if (!clusters) return null;
  const offsets = (ls: readonly string[]) => {
    const out = [0];
    for (const line of ls) out.push(out[out.length - 1]! + line.length);
    return out;
  };
  const at = [offsets(lines[0]), offsets(lines[1]), offsets(lines[2])] as const;
  const slice = (text: string, side: 0 | 1 | 2, [from, to]: Span) => text.slice(at[side][from], at[side][to]);
  const same = (x: string, y: string) =>
    x === y || (ignore !== "none" && splitLines(x).map(key).join("") === splitLines(y).map(key).join(""));
  const out: TextChange[] = [];
  const add = (c: Cluster, ignored?: ChangeKind) => {
    const l = slice(left, 0, c.left);
    const b = slice(base, 1, c.base);
    const r = slice(right, 2, c.right);
    const kind = ignored ?? classify(l, b, r, same) ?? exactKind(l, b, r);
    if (!kind) return;
    let auto: string | null = null;
    if (b !== "" && l !== "" && r !== "") {
      if (kind === "conflict") auto = tryResolve(l, b, r);
      else if (l !== b && r !== b && l !== r) auto = mergeIgnored(l, b, r, kind === "right" ? "right" : "left");
    }
    out.push({
      baseFrom: at[1][c.base[0]]!,
      baseTo: at[1][c.base[1]]!,
      leftFrom: at[0][c.left[0]]!,
      leftTo: at[0][c.left[1]]!,
      rightFrom: at[2][c.right[0]]!,
      rightTo: at[2][c.right[1]]!,
      left: l,
      base: b,
      right: r,
      kind,
      auto,
    });
  };
  // Where the lines after the last cluster start.
  let after: [number, number, number] = [0, 0, 0];
  const unchangedTo = (baseEnd: number) => {
    if (ignore === "none") return;
    for (const { cluster, kind } of ignoredChanges(...lines, after, baseEnd - after[1])) add(cluster, kind);
  };
  for (const c of clusters) {
    unchangedTo(c.base[0]);
    add(c);
    after = [c.left[1], c.base[1], c.right[1]];
  }
  unchangedTo(lines[1].length);
  return out;
}

const WORDS = /[\p{L}\p{N}\p{M}_]+|\r?\n|[^\S\r\n]+|[\s\S]/gu;
const HORIZONTAL_SPACE = /[^\S\r\n]+/g;

/** Words, punctuation, line breaks and runs of blanks of `text`; joined they give `text` back. */
export const splitWords = (text: string): string[] => text.match(WORDS) ?? [];

/**
 * Merges the three versions word by word, when no word was changed by both sides
 * differently (`MergeResolveUtil.tryResolve`). Tried exactly first, then ignoring the
 * width of blanks, which keeps the whitespace of the side that changed it. `null` when
 * the sides really conflict.
 */
export function tryResolve(left: string, base: string, right: string): string | null {
  return mergeWords(left, base, right, false) ?? mergeWords(left, base, right, true);
}

function mergeWords(left: string, base: string, right: string, ignoreBlanks: boolean): string | null {
  const squash = (token: string) => (ignoreBlanks ? token.replace(HORIZONTAL_SPACE, " ") : token);
  const same = (a: string, b: string) => a === b || (ignoreBlanks && squash(a) === squash(b));
  const tokens = [splitWords(left), splitWords(base), splitWords(right)] as const;
  // A conflict can be large; past the timeout the diff is longer than needed, which only
  // makes the merge more careful, never wrong.
  const clusters = diff3(tokens[0], tokens[1], tokens[2], squash, 1000);
  if (!clusters) return null;
  const text = (side: 0 | 1 | 2, from: number, to: number) => tokens[side].slice(from, to).join("");
  let out = "";
  let l = 0;
  let b = 0;
  let r = 0;
  const gap = (lTo: number, bTo: number, rTo: number) => {
    const gl = text(0, l, lTo);
    const gb = text(1, b, bTo);
    const gr = text(2, r, rTo);
    // Equal under the policy; a side that changed only blanks there keeps its version.
    out += gl !== gb ? gl : gr !== gb ? gr : gb;
  };
  for (const c of clusters) {
    gap(c.left[0], c.base[0], c.right[0]);
    const tl = text(0, c.left[0], c.left[1]);
    const tb = text(1, c.base[0], c.base[1]);
    const tr = text(2, c.right[0], c.right[1]);
    const kind = classify(tl, tb, tr, same);
    if (kind === "conflict") return null;
    out += kind === "right" ? tr : tl;
    [l, b, r] = [c.left[1], c.base[1], c.right[1]];
  }
  gap(tokens[0].length, tokens[1].length, tokens[2].length);
  return out;
}
