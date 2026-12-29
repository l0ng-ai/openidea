/** Create Link in Markdown source, like the action of IDEA's Markdown plugin. On a link it leaves the text. */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection, type ChangeSpec, type EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { IterMode, type SyntaxNode, type Tree } from "@lezer/common";
import { readClipboardPlainText } from "@/platform/clipboard";
import {
  ATOMS,
  isWord,
  pairPosition,
  PARSE_BUDGET_MS,
  readBlock,
  TEXT_BLOCK,
  trim,
  widen,
  type Block,
  type Span,
} from "./markdownStyle";
import { frontMatterEnd } from "./markdownFrontMatter";

/** `text` as a link's address when it is a URL, else null. */
function linkAddress(text: string): string | null {
  const url = text.trim().replace(/^<(.*)>$/, "$1");
  if (!/^(?:[a-z][a-z\d+.-]*:\/\/|mailto:)[^\s<>]+$/i.test(url)) return null;
  // A pipe would end a table cell, a backslash would escape what follows.
  const address = url.replace(/[|\\]/g, encodeURIComponent);
  let depth = 0;
  for (const char of address) {
    if (char === "(") depth++;
    else if (char === ")" && --depth < 0) break;
  }
  return depth ? address.replace(/\(/g, "%28").replace(/\)/g, "%29") : address;
}

/** The address a selected URL stands for: a backslash before punctuation is Markdown, not a part of it. */
function selectedAddress(text: string): string | null {
  return linkAddress(text.startsWith("<") ? text : text.replace(/\\([!-/:-@[-`{-~])/g, "$1"));
}

/** Whether a backslash at the end of the line's text before `pos` escapes what follows. */
function escaped(state: EditorState, pos: number): boolean {
  return /\\*$/.exec(state.sliceDoc(state.doc.lineAt(pos).from, pos))![0].length % 2 > 0;
}

const isInlineLink = (node: SyntaxNode) => node.name === "Link" && node.getChildren("LinkMark").length > 2;

const normalizedLabel = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();

/** The document as one run of the action reads it. What takes a pass over all of it is read once. */
class Source {
  readonly metadata: number;
  private definitions: Set<string> | undefined;
  constructor(
    readonly state: EditorState,
    readonly tree: Tree,
  ) {
    this.metadata = frontMatterEnd(state);
  }

  /** Whether the brackets at `from` and `to` name a definition, which may be anywhere in the file. */
  private isDefined(from: number, to: number): boolean {
    if (!this.definitions) {
      this.definitions = new Set();
      // The parser may not have reached the end of a long file.
      for (const line of this.state.doc.iterLines()) {
        const label = /^(?:[\s>]|[-*+]\s|\d+[.)]\s)*\[((?:[^\]\\]|\\.)+)\]:/.exec(line)?.[1];
        if (label) this.definitions.add(normalizedLabel(label));
      }
    }
    return this.definitions.has(normalizedLabel(this.state.sliceDoc(from + 1, to - 1)));
  }

  linkAround({ from, to }: Span): SyntaxNode | null {
    if (from <= this.metadata) return null;
    for (let node: SyntaxNode | null = this.tree.resolveInner(from, 1); node; node = node.parent)
      if (isInlineLink(node) && to <= node.to && (from < to || node.from < from)) return node;
    return null;
  }

  /** Whether `span` touches a link or a footnote. The parser also reads brackets without a definition as a link. */
  hasLink(span: Span, autolinks: boolean): boolean {
    let found = false;
    this.tree.iterate({
      ...span,
      enter: ({ name, node, from, to }) => {
        if (found || from >= span.to || to <= span.from) return false;
        if (name === "Autolink") found = autolinks;
        if (name !== "Link") return;
        const reference = node.getChild("LinkLabel");
        const [open, close] = node.getChildren("LinkMark");
        const label = reference && reference.to - reference.from > 2 ? reference : { from: open!.from, to: close!.to };
        found =
          isInlineLink(node) || this.state.sliceDoc(from, from + 2) === "[^" || this.isDefined(label.from, label.to);
      },
    });
    return found;
  }

  /** Whether text at `pos` would continue a bare URL, which only a space or `<` ends. */
  continuesUrl(pos: number): boolean {
    let found = false;
    this.tree.iterate({
      from: this.state.doc.lineAt(pos).from,
      to: pos,
      enter: ({ name, node, to }) => {
        if (name === "URL" && to <= pos && !/^(Link|Image|Autolink|LinkReference)$/.test(node.parent!.name))
          found ||= !/[\s<]/.test(this.state.sliceDoc(to, pos));
      },
    });
    return found;
  }

  /** The only paragraph, heading or table cell with text in `span`. */
  blockOf(span: Span): { block: Block; selected: Span } | null {
    const found: { block: Block; selected: Span }[] = [];
    this.tree.iterate({
      ...span,
      mode: IterMode.IgnoreMounts | IterMode.IgnoreOverlays,
      enter: (ref) => {
        if (found.length > 1) return false;
        if (!TEXT_BLOCK.test(ref.name) || ref.from <= this.metadata) return;
        const block = readBlock(this.state, ref.node);
        let selected = trim(this.state, {
          from: Math.max(span.from, block.text.from),
          to: Math.min(span.to, block.text.to),
        });
        for (const { from, to } of block.quotes)
          if (from <= selected.from && selected.from < to) selected = trim(this.state, { from: to, to: selected.to });
        for (const { from, to } of [...block.quotes].reverse())
          if (from < selected.to && selected.to <= to) selected = trim(this.state, { from: selected.from, to: from });
        if (selected.from < selected.to) found.push({ block, selected });
        return false;
      },
    });
    return found.length === 1 ? found[0]! : null;
  }
}

/**
 * Takes in the markers of a style that would stop working next to a bracket: between a letter and
 * punctuation they are text (`un**[believ](u)**able`).
 */
function widenOverMarkers(state: EditorState, block: Block, span: Span): Span {
  let { from, to } = span;
  // The innermost style comes last.
  for (const style of block.inlines.filter((i) => /^(StrongEmphasis|Emphasis|Strikethrough)$/.test(i.name)).reverse()) {
    const before = /[^*_~]?(?=[*_~]*$)/.exec(state.sliceDoc(Math.max(block.text.from, style.from - 9), style.from))![0];
    const after = /^[*_~]*([^*_~]?)/.exec(state.sliceDoc(style.to, Math.min(block.text.to, style.to + 9)))![1]!;
    if ((from === style.content.from && isWord(before)) || (to === style.content.to && isWord(after)))
      ({ from, to } = widen({ from: style.from, to: style.to }, block, "Link"));
  }
  return { from, to };
}

interface NewLink extends Span {
  changes: ChangeSpec[];
  /** The caret's distance from what is inserted at `from`, or at `to` when `caretAtEnd`. */
  caret: number;
  caretAtEnd: boolean;
}

function newLink(source: Source, range: Span): NewLink | null {
  const { state, tree, metadata } = source;
  let { from, to } = range;
  let address: string | null = null;
  const escapes: ChangeSpec[] = [];
  if (from === to) {
    const at = pairPosition(state, tree, from, "[]()");
    if (at === null || at <= metadata || source.continuesUrl(at)) return null;
    from = to = at;
  } else {
    const target = source.blockOf(range);
    if (!target) return null;
    const { block, selected } = target;
    ({ from, to } = widenOverMarkers(state, block, widen(selected, block, "Link")));
    address = selectedAddress(state.sliceDoc(from, to));
    if (source.hasLink({ from, to }, address === null)) return null;
    if (address === null) {
      // Brackets in a bare URL count as the link's own.
      const atoms = block.inlines.filter((i) => ATOMS.has(i.name) && i.name !== "URL");
      for (const { index } of state.sliceDoc(from, to).matchAll(/[[\]]/g)) {
        const at = from + index;
        if (!atoms.some((a) => a.from <= at && at < a.to)) escapes.push({ from: at, insert: "\\" });
      }
    }
  }
  const changes: ChangeSpec[] = [];
  // `![` would open an image, `][` the label of a reference.
  const previous = state.sliceDoc(Math.max(0, from - 1), from);
  if ((previous === "!" || previous === "]") && !escaped(state, from - 1)) {
    if (previous === "]") {
      if (tree.resolveInner(from, -1).parent?.name === "Image") return null;
      if (source.hasLink({ from: from - 1, to: from }, true)) return null;
    }
    changes.push({ from: from - 1, insert: "\\" });
  }
  const open = escaped(state, from) ? "\\[" : "[";
  if (address !== null) {
    changes.push({ from, to, insert: `${open}](${address})` });
    return { from, to, changes, caret: open.length, caretAtEnd: false };
  }
  if (from === to) {
    changes.push({ from, insert: `${open}]()` });
    return { from, to, changes, caret: open.length + 2, caretAtEnd: false };
  }
  const close = escaped(state, to) ? "\\]()" : "]()";
  changes.push({ from, insert: open }, ...escapes, { from: to, insert: close });
  return { from, to, changes, caret: close.length - 1, caretAtEnd: true };
}

/** The change that makes every selection a link, or leaves only the text when all of them are in one. */
export function markdownLinkChange(state: EditorState): TransactionSpec | null {
  if (state.readOnly) return null;
  const { ranges, mainIndex } = state.selection;
  const source = new Source(state, ensureSyntaxTree(state, ranges.at(-1)!.to, PARSE_BUDGET_MS) ?? syntaxTree(state));
  const around = ranges.map((range) => source.linkAround(range.empty ? range : trim(state, range)));
  if (around.every((link) => link !== null)) {
    const links = new Map(around.map((link) => [link.from, link]));
    return {
      changes: [...links.values()].flatMap((link) => {
        const [open, close] = link.getChildren("LinkMark");
        return [
          { from: open!.from, to: open!.to },
          { from: close!.from, to: link.to },
        ];
      }),
      userEvent: "input.format",
      scrollIntoView: true,
    };
  }
  if (around.some((link) => link !== null)) return null;

  const links: NewLink[] = [];
  for (const range of ranges) {
    const link = newLink(source, range);
    if (!link || link.from <= (links.at(-1)?.to ?? -1)) return null;
    links.push(link);
  }
  const changes = state.changes(links.flatMap((link) => link.changes));
  return {
    changes,
    selection: EditorSelection.create(
      links.map((link) =>
        EditorSelection.cursor(changes.mapPos(link.caretAtEnd ? link.to : link.from, -1) + link.caret),
      ),
      mainIndex,
    ),
    userEvent: "input.format",
    scrollIntoView: true,
  };
}

/** Puts `address` into the empty parentheses at the carets: selected, or with the caret in a missing text. */
function fillAddress(view: EditorView, address: string) {
  const { state } = view;
  const change = state.changeByRange((range) => {
    const { from } = range;
    if (state.sliceDoc(Math.max(0, from - 2), from + 1) !== "]()") return { range };
    const noText = state.sliceDoc(Math.max(0, from - 3), from) === "[](" && !escaped(state, from - 3);
    return {
      changes: { from, insert: address },
      range: noText ? EditorSelection.cursor(from - 2) : EditorSelection.range(from, from + address.length),
    };
  });
  // Without a user event the history joins this to the new link, as one step to undo.
  if (!change.changes.empty) view.dispatch(change);
}

/** Makes a link of the selection, with the address in the clipboard if there is one, or removes the link. */
export async function toggleMarkdownLink(view: EditorView): Promise<void> {
  const change = markdownLinkChange(view.state);
  if (!change) return;
  view.dispatch(change);
  if (!change.selection) return;
  const { doc, selection } = view.state;
  const address = linkAddress(await readClipboardPlainText().catch(() => ""));
  // The clipboard can take a while, and typing goes on meanwhile.
  if (address && view.state.doc.eq(doc) && view.state.selection.eq(selection)) fillAddress(view, address);
}
