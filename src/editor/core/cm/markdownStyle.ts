/**
 * Bold, Italic, Strikethrough and Code in Markdown source, like the styling actions of IDEA's Markdown
 * plugin: the selection gets the markers, or loses them when all of it already has the style.
 */
import { markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState, type ChangeSpec, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { IterMode, type SyntaxNode, type Tree } from "@lezer/common";

export type MarkdownStyle = "bold" | "italic" | "strikethrough" | "code";

export interface Span {
  from: number;
  to: number;
}

/** An inline node with the text between its markers. */
interface Inline extends Span {
  name: string;
  content: Span;
}

const STYLES: Record<MarkdownStyle, { node: string; marker: string }> = {
  bold: { node: "StrongEmphasis", marker: "**" },
  italic: { node: "Emphasis", marker: "*" },
  strikethrough: { node: "Strikethrough", marker: "~~" },
  code: { node: "InlineCode", marker: "`" },
};

/** The blocks whose text is inline Markdown. A marker pair cannot reach over two of them. */
export const TEXT_BLOCK = /^(Paragraph|Task|TableCell|ATXHeading\d|SetextHeading\d)$/;
const NO_STYLE =
  /^(FencedCode|CodeBlock|HTMLBlock|CommentBlock|ProcessingInstructionBlock|LinkReference|HorizontalRule)$/;
const STYLED = new Set([...Object.values(STYLES).map((s) => s.node), "Link"]);
/** Markers inside these would be text or would break them. */
export const ATOMS = new Set(["InlineCode", "Image", "Autolink", "URL", "HTMLTag", "Comment", "Entity", "Escape"]);
const MARKERS = new Set([
  "EmphasisMark",
  "StrikethroughMark",
  "CodeMark",
  "LinkMark",
  "URL",
  "LinkTitle",
  "LinkLabel",
  "QuoteMark",
]);
const PUNCTUATION = /[\p{P}\p{S}]/u;
export const PARSE_BUDGET_MS = 200;

export interface Block {
  text: Span;
  inlines: Inline[];
  markers: Span[];
  /** The `>` of a quote on the block's further lines. */
  quotes: Span[];
}

function children(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

const blank = (state: EditorState, from: number, to: number) => !state.sliceDoc(from, to).trim();

export function trim(state: EditorState, { from, to }: Span): Span {
  const text = state.sliceDoc(from, to);
  const start = from + text.length - text.trimStart().length;
  return { from: start, to: Math.max(start, from + text.trimEnd().length) };
}

function contentOf(state: EditorState, node: SyntaxNode): Span {
  const first = node.firstChild;
  const last = node.name === "Link" ? node.getChildren("LinkMark")[1] : node.lastChild;
  if (!first || !last || last.from < first.to) return { from: node.from, to: node.to };
  const content = { from: first.to, to: last.from };
  if (node.name !== "InlineCode") return content;
  // One space on each side only separates the text from the backticks.
  const text = state.sliceDoc(content.from, content.to);
  return /^ .*\S.* $/s.test(text) ? { from: content.from + 1, to: content.to - 1 } : content;
}

export function readBlock(state: EditorState, block: SyntaxNode): Block {
  const text = { from: block.from, to: block.to };
  for (const child of children(block)) {
    if (child.name !== "HeaderMark" && child.name !== "TaskMarker") continue;
    if (blank(state, block.from, child.from)) text.from = child.to;
    else text.to = child.from;
  }
  const inlines: Inline[] = [];
  const markers: Span[] = [];
  const quotes: Span[] = [];
  block.cursor(IterMode.IgnoreMounts | IterMode.IgnoreOverlays).iterate((ref) => {
    const { name, from, to } = ref;
    // The address of a bare or `<…>` link is its text.
    const marks = name === "URL" ? /^(Link|Image)$/.test(ref.node.parent!.name) : MARKERS.has(name);
    if (marks) markers.push({ from, to });
    if (name === "QuoteMark") quotes.push({ from, to });
    if (STYLED.has(name) || ATOMS.has(name)) inlines.push({ name, from, to, content: contentOf(state, ref.node) });
    return name !== "Image";
  });
  return { text: trim(state, text), inlines, markers, quotes };
}

/** Widens `span` until no link, code span or other style is cut in half. */
export function widen(span: Span, block: Block, node: string): Span {
  let { from, to } = span;
  for (let changed = true; changed;) {
    changed = false;
    for (const inline of block.inlines) {
      if (inline.to <= from || inline.from >= to || (from <= inline.from && inline.to <= to)) continue;
      const { content } = inline;
      const inside = content.from <= from && to <= content.to;
      if (inline.name === node) {
        // Its own markers move as a whole. The rest is what gets restyled.
        const start = from > inline.from && from < content.from ? inline.from : from;
        const end = to < inline.to && to > content.to ? inline.to : to;
        if (start === from && end === to) continue;
        [from, to] = [start, end];
      } else {
        const splits = block.inlines.some((o) => o.name === node && o.from < inline.from && inline.to < o.to);
        if (inside && !ATOMS.has(inline.name) && !splits) continue;
        [from, to] = [Math.min(from, inline.from), Math.max(to, inline.to)];
      }
      changed = true;
    }
  }
  return { from, to };
}

function merge(spans: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const { from, to } of [...spans].sort((a, b) => a.from - b.from)) {
    const last = out.at(-1);
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else out.push({ from, to });
  }
  return out;
}

function subtract(span: Span, cuts: readonly Span[]): Span[] {
  const left: Span[] = [];
  let from = span.from;
  for (const cut of merge(cuts)) {
    if (cut.to <= from) continue;
    if (cut.from >= span.to) break;
    if (cut.from > from) left.push({ from, to: cut.from });
    from = cut.to;
  }
  if (from < span.to) left.push({ from, to: span.to });
  return left;
}

/**
 * Whether all text of `span` has the style, null without any text. Spaces and punctuation next to styled
 * text may lack it.
 */
function isStyled(state: EditorState, span: Span, styled: readonly Inline[], markers: readonly Span[]) {
  const length = (spans: Span[]) =>
    spans.reduce((sum, s) => sum + state.sliceDoc(s.from, s.to).replace(/\s/g, "").length, 0);
  const text = length(subtract(span, markers));
  if (!text) return null;
  const plain = subtract(span, [...markers, ...styled.map((s) => s.content)]);
  return length(plain) < text && !plain.some((s) => /[^\s\p{P}\p{S}]/u.test(state.sliceDoc(s.from, s.to)));
}

/** The document around the markers to insert, read as if the `removed` ones were already gone. */
class Remaining {
  private readonly ends = new Map<number, number>();
  private readonly starts = new Map<number, number>();
  constructor(
    private readonly state: EditorState,
    readonly removed: readonly Span[],
  ) {
    for (const { from, to } of merge(removed)) {
      this.ends.set(from, to);
      this.starts.set(to, from);
    }
  }
  /** Skips the removed markers at `pos`, forwards (1) or backwards (-1). */
  skip(pos: number, dir: 1 | -1): number {
    return (dir === 1 ? this.ends : this.starts).get(pos) ?? pos;
  }
  char(pos: number, dir: 1 | -1): string {
    const at = this.skip(pos, dir);
    return dir === 1 ? this.state.sliceDoc(at, at + 1) : this.state.sliceDoc(Math.max(0, at - 1), at);
  }
  /** What to insert before a marker at `pos` so that a backslash there does not escape it. */
  escape(pos: number): string {
    const at = this.skip(pos, -1);
    const slashes = /\\*$/.exec(this.state.sliceDoc(this.state.doc.lineAt(at).from, at))![0].length;
    return slashes % 2 ? "\\" : "";
  }
}

export const isWord = (char: string) => !!char.trim() && !PUNCTUATION.test(char);

/**
 * Moves one end of the text to wrap to where a marker works: not next to a space or a quote's `>`, and
 * with no punctuation inside it when a letter is outside (`**Note:**text` is not bold). Punctuation is left
 * out. A link or code at that end cannot be: `grow` takes in the rest of the word, otherwise it is left out too.
 */
function markerEnd(text: Remaining, block: Block, start: number, limit: number, dir: 1 | -1, grow: boolean): number {
  const near = (s: Span) => (dir === 1 ? s.from : s.to);
  const far = (s: Span) => (dir === 1 ? s.to : s.from);
  let pos = start;
  while ((limit - pos) * dir > 0) {
    const past = text.skip(pos, dir);
    const quote = block.quotes.find((q) => near(q) === past);
    const char = text.char(pos, dir);
    if (quote) pos = far(quote);
    else if (!char.trim()) pos = past + dir;
    else if (PUNCTUATION.test(char) && isWord(text.char(pos, -dir as 1 | -1))) {
      const inline = block.inlines.find((i) => near(i) === past);
      if (inline && grow) {
        while (isWord(text.char(pos, -dir as 1 | -1))) pos = text.skip(pos, -dir as 1 | -1) - dir;
        return pos;
      }
      pos = inline ? far(inline) : past + dir;
    } else if (
      PUNCTUATION.test(char) &&
      text.char(pos, -dir as 1 | -1) === "*" &&
      !block.inlines.some((i) => near(i) === past)
    )
      // The markers would join that run, which cannot open or close before punctuation.
      pos = past + dir;
    else return pos;
  }
  return limit;
}

/** The markers to put around `span`. */
function markersAround(state: EditorState, block: Block, span: Span, style: MarkdownStyle, text: Remaining) {
  if (style === "code") {
    const code = subtract(span, text.removed)
      .map((s) => state.sliceDoc(s.from, s.to))
      .join("");
    const runs = (value: string) => (value.match(/`+/g) ?? []).map((run) => run.length);
    let length = Math.max(0, ...runs(code)) + 1;
    // A lone run of the same length elsewhere in the block would pair up with the new one.
    const others = subtract(block.text, [span, ...block.inlines.filter((i) => i.name === "InlineCode")]);
    const lone = new Set(others.flatMap((s) => runs(state.sliceDoc(s.from, s.to))));
    while (lone.has(length)) length++;
    const ticks = "`".repeat(length);
    const space = code.startsWith("`") || code.endsWith("`") ? " " : "";
    return { open: ticks + space, close: space + ticks };
  }
  let { marker } = STYLES[style];
  const before = text.char(span.from, -1);
  const after = text.char(span.to, 1);
  // Next to the asterisks of another run the markers would be read as one longer run.
  if ((before === "*") !== (after === "*") && !isWord(before) && !isWord(after)) marker = marker.replace(/\*/g, "_");
  return { open: marker, close: marker };
}

function wrap(
  state: EditorState,
  block: Block,
  span: Span,
  style: MarkdownStyle,
  text: Remaining,
  grow: boolean,
): ChangeSpec[] {
  let { from, to } = span;
  if (style === "code") {
    const rest = subtract(span, block.quotes).filter((s) => !blank(state, s.from, s.to));
    if (!rest.length) return [];
    from = trim(state, rest[0]!).from;
    to = trim(state, rest.at(-1)!).to;
  } else {
    from = markerEnd(text, block, from, to, 1, grow);
    to = markerEnd(text, block, to, from, -1, grow);
  }
  if (from >= to) return [];
  const { open, close } = markersAround(state, block, { from, to }, style, text);
  const changes: ChangeSpec[] = [
    { from, insert: text.escape(from) + open },
    { from: to, insert: (style === "code" ? "" : text.escape(to)) + close },
  ];
  if (style === "code") return changes;
  const char = STYLES[style].marker[0]!;
  // `~~` beside a lone `~` would be another marker, or open a code fence.
  if (char === "~" && (text.char(from, -1) === char || text.char(to, 1) === char)) return [];
  // The same character in the text would pair up with the markers.
  const atoms = block.inlines.filter((i) => ATOMS.has(i.name));
  for (const part of subtract({ from, to }, [...text.removed, ...block.markers, ...atoms])) {
    const value = state.sliceDoc(part.from, part.to);
    for (let i = value.indexOf(char); i >= 0; i = value.indexOf(char, i + 1))
      changes.push({ from: part.from + i, insert: "\\" });
  }
  return changes;
}

/** The length of the empty marker pair around the caret (`**|**`), 0 without one. */
function emptyPair(state: EditorState, tree: Tree, pos: number, style: MarkdownStyle): number {
  const { marker } = STYLES[style];
  const line = state.doc.lineAt(pos);
  const at = pos - line.from;
  let before = 0;
  while (line.text[at - before - 1] === marker[0]) before++;
  let after = 0;
  while (line.text[at + after] === marker[0]) after++;
  // The longer side has the marker of a style around the pair (`**bold *|***`); three are bold and italic.
  const run = Math.min(before, after);
  const matches = run === marker.length || (marker[0] === "*" && run === 3);
  return matches && canStyleAt(tree, pos, pos - before) ? marker.length : 0;
}

/**
 * Whether markers at the caret would be Markdown. In code they are text, and in a link the caret's shortcut
 * is left to Go to Declaration. A block that starts at `pair` is only an empty pair read as one (`~~~~`).
 */
function canStyleAt(tree: Tree, pos: number, pair = -1): boolean {
  for (const side of [-1, 1] as const)
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.from === pair) continue;
      if (NO_STYLE.test(node.name)) return false;
      if ((ATOMS.has(node.name) || node.name === "Link") && node.from < pos && pos < node.to) return false;
    }
  return true;
}

/**
 * Where a marker pair for the caret goes: at the caret, or after the `#`, `-`, `>` or `[ ]` it is in front of,
 * which would no longer start the line. Null where a pair would break a heading, a table or code.
 */
export function pairPosition(state: EditorState, tree: Tree, head: number, marker: string): number | null {
  const line = state.doc.lineAt(head);
  let start = line.from;
  let fits = true;
  tree.iterate({
    from: line.from,
    to: line.to,
    mode: IterMode.IgnoreMounts | IterMode.IgnoreOverlays,
    enter: ({ name, from, to, node }) => {
      if (name === "TableHeader" || name === "TableRow") {
        const outside =
          (head <= from && state.sliceDoc(from, from + 1) === "|") ||
          (head >= to && state.sliceDoc(to - 1, to) === "|");
        if (outside) fits = false;
      } else if (name === "TableDelimiter" && to - from > 1) fits = false;
      if (!/^(HeaderMark|ListMark|QuoteMark|TaskMarker)$/.test(name) || from < line.from) return;
      if (!blank(state, start, from)) {
        if (from < head && head < to) fits = false;
      } else if (node.parent!.name.startsWith("Setext")) fits = false;
      else {
        const space = /^[ \t]*/.exec(state.sliceDoc(to, line.to))![0].length;
        if (!space && name !== "QuoteMark" && head <= to) fits = false;
        start = to + space;
      }
    },
  });
  const pos = Math.max(head, start);
  const beside =
    marker === "~~" && (state.sliceDoc(pos, pos + 1) === "~" || state.sliceDoc(Math.max(0, pos - 1), pos) === "~");
  // `**|**` alone on its line is read as a rule.
  const pair = /^\*+$/.test(line.text) && head - line.from === line.to - head ? line.from : -1;
  return fits && !beside && canStyleAt(tree, pos, pair) ? pos : null;
}

/** The end of the YAML between `---` lines at the start of the file, which the parser reads as Markdown. */
export function frontMatterEnd(state: EditorState): number {
  const { doc } = state;
  if (doc.line(1).text.trimEnd() !== "---") return -1;
  for (let n = 2; n <= doc.lines; n++) {
    const line = doc.line(n);
    if (/^(---|\.\.\.)\s*$/.test(line.text)) return line.to;
  }
  return -1;
}

/**
 * Widens a selection in a code span over the links and styles its text would have without the backticks, as
 * the selection did when it became code.
 */
function widenInCode(state: EditorState, code: Inline, span: Span): Span {
  const { from, to } = code.content;
  const text = state.sliceDoc(from, to);
  const inner = markdownLanguage.parser.parse(text).topNode.firstChild;
  if (inner?.name !== "Paragraph") return span;
  const block = readBlock(EditorState.create({ doc: text }), inner);
  const wide = widen({ from: Math.max(from, span.from) - from, to: Math.min(to, span.to) - from }, block, "InlineCode");
  return { from: Math.min(span.from, wide.from + from), to: Math.max(span.to, wide.to + from) };
}

interface StyledBlock {
  block: Block;
  styled: Inline[];
  spans: Span[];
}

/** The change that puts `style` on every selection, or takes it off when all of them have it. Null where no text can have it. */
export function markdownStyleChange(state: EditorState, style: MarkdownStyle): TransactionSpec | null {
  if (state.readOnly) return null;
  const { ranges } = state.selection;
  const tree = ensureSyntaxTree(state, ranges.at(-1)!.to, PARSE_BUDGET_MS) ?? syntaxTree(state);
  const { node, marker } = STYLES[style];

  const blocks = new Map<number, StyledBlock>();
  /** Where each caret that lacks the style goes: into a new pair, or into the styled text it touches. */
  const carets = new Map<number, { at: number; pair: boolean }>();
  const metadata = frontMatterEnd(state);
  const pairs: Span[] = [];
  let styledText = false;
  let plainText = false;
  for (const range of ranges) {
    const { head } = range;
    const pair = range.empty ? emptyPair(state, tree, head, style) : 0;
    if (pair) {
      pairs.push({ from: head - pair, to: head + pair });
      continue;
    }
    let styledCaret = false;
    let touching: Inline | undefined;
    tree.iterate({
      from: range.from,
      to: range.to,
      mode: IterMode.IgnoreMounts | IterMode.IgnoreOverlays,
      enter: (ref) => {
        if (!TEXT_BLOCK.test(ref.name) || ref.from <= metadata) return;
        let entry = blocks.get(ref.from);
        if (!entry) {
          const block = readBlock(state, ref.node);
          entry = { block, styled: block.inlines.filter((i) => i.name === node), spans: [] };
          blocks.set(ref.from, entry);
        }
        const { block, styled, spans } = entry;
        if (range.empty) {
          const around = styled.find((s) => s.from < head && head < s.to);
          if (around) {
            styledCaret = styledText = true;
            spans.push(around.content);
          } else touching ??= styled.find((s) => s.from === head || s.to === head);
          return false;
        }
        const selected = trim(state, {
          from: Math.max(range.from, block.text.from),
          to: Math.min(range.to, block.text.to),
        });
        if (selected.from >= selected.to) return false;
        const span = widen(selected, block, node);
        const has = isStyled(state, span, styled, block.markers);
        if (has === null) return false;
        spans.push(span);
        if (has) styledText = true;
        else plainText = true;
        return false;
      },
    });
    if (!range.empty || styledCaret || head <= metadata) continue;
    const at = touching
      ? touching.to === head
        ? touching.content.to
        : touching.content.from
      : pairPosition(state, tree, head, marker);
    if (at !== null) carets.set(head, { at, pair: !touching });
  }
  const allStyled = !plainText && !carets.size && (styledText || pairs.length > 0);
  const entries = [...blocks.values()].filter((entry) => entry.spans.length);
  if (!pairs.length && !carets.size && !entries.length) return null;

  const changes: ChangeSpec[] = [];
  if (allStyled) changes.push(...pairs);
  const untouched = new Remaining(state, []);
  for (const { at, pair } of carets.values())
    if (pair) changes.push({ from: at, insert: untouched.escape(at) + marker + marker });
  for (const { block, styled, spans: selected } of entries) {
    const spans =
      allStyled && style === "code"
        ? selected.map((span) =>
            styled
              .filter((s) => s.from < span.to && span.from < s.to)
              .reduce((wide, s) => widenInCode(state, s, wide), span),
          )
        : selected;
    const contains = (s: Inline, span: Span) => s.content.from <= span.from && span.to <= s.content.to;
    const added = allStyled ? spans : spans.filter((span) => !styled.some((s) => contains(s, span)));
    const touched = styled.filter((s) =>
      added.some((span) => (allStyled ? s.from < span.to && span.from < s.to : s.from <= span.to && span.from <= s.to)),
    );
    const text = new Remaining(
      state,
      touched.flatMap((s) => [
        { from: s.from, to: s.content.from },
        { from: s.content.to, to: s.to },
      ]),
    );
    // Inlines come in document order, an outer one before those inside it.
    let end = -1;
    const outer = touched.filter((s) => s.from >= end && (end = s.to) > 0);
    const kept = allStyled ? outer.flatMap((s) => subtract(s.content, spans)) : merge([...added, ...touched]);
    changes.push(...text.removed, ...kept.flatMap((span) => wrap(state, block, span, style, text, !allStyled)));
  }
  const set = state.changes(changes);
  return {
    changes: set,
    selection: EditorSelection.create(
      ranges.map((range) => {
        if (range.empty) {
          const target = carets.get(range.head);
          if (target?.pair)
            return EditorSelection.cursor(
              set.mapPos(target.at, -1) + untouched.escape(target.at).length + marker.length,
            );
          return EditorSelection.cursor(set.mapPos(target?.at ?? range.head, 1));
        }
        const from = set.mapPos(range.from, 1);
        const to = Math.max(from, set.mapPos(range.to, -1));
        return range.anchor <= range.head ? EditorSelection.range(from, to) : EditorSelection.range(to, from);
      }),
      state.selection.mainIndex,
    ),
    userEvent: "input.format",
    scrollIntoView: true,
  };
}

export function toggleMarkdownStyle(view: EditorView, style: MarkdownStyle): boolean {
  const change = markdownStyleChange(view.state, style);
  if (change) view.dispatch(change);
  return !!change;
}
