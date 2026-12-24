/**
 * Linked editing for matching HTML, XML and JSX tags, as in IDEA's Simultaneous
 * `<tag></tag>` editing (on by default) and VS Code's Linked Editing: editing
 * the name in an opening (or closing) tag renames the matching tag of the same
 * element as you type. Done from the syntax tree — `@lezer/html`'s and
 * `@lezer/xml`'s `OpenTag`/`CloseTag` elements, shared by every HTML- and
 * XML-based mode, and `@lezer/javascript`'s `JSXOpenTag`/`JSXCloseTag` — so it
 * works without a language server. Naming a JSX fragment also names its matching
 * tag. After both names are deleted, the next document edit can restore the pair
 * from either side.
 *
 * A transaction whose change lies inside one tag's name is extended with
 * the same edit at the same offset in the counterpart's name — one
 * transaction, so undo takes both back together. Without a matching tag (void
 * and self-closing tags, unclosed elements, a stray close tag), with either tag
 * missing its `>` (a tag being deleted piece by piece), or with the two names
 * already different (malformed markup) nothing follows: the tags stay as they are.
 */
import { StateEffect, StateField, EditorState, type Extension, type Transaction } from "@codemirror/state";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { SyntaxNode, Tree } from "@lezer/common";
import { isExternalChange } from "@/editor/api";

/** A JSX tag's whole name — `div`, `Foo`, `Foo.Bar`, `svg:rect` — as a direct child of its tag. */
const JSX_NAMES = new Set(["JSXIdentifier", "JSXBuiltin", "JSXMemberExpression", "JSXNamespacedName"]);
// An opening tag cut off by the end of the tree also parses as a self-closing one.
const JSX_TAGS = new Set(["JSXOpenTag", "JSXCloseTag", "JSXSelfClosingTag"]);

/** The JSX tag name `n` lies in, or null outside one. */
function jsxNameOf(n: SyntaxNode | null): SyntaxNode | null {
  while (n?.parent && !JSX_TAGS.has(n.parent.name)) n = n.parent;
  return n?.parent && JSX_NAMES.has(n.name) ? n : null;
}

function jsxTagName(tag: SyntaxNode | null): SyntaxNode | null {
  for (let child = tag?.firstChild; child; child = child.nextSibling) {
    if (JSX_NAMES.has(child.name)) return child;
  }
  return null;
}

/** The tag name a changed range edits — an insertion at either edge extends the name. */
function tagNameAround(tree: Tree, from: number, to: number): SyntaxNode | null {
  for (const side of [-1, 1] as const) {
    const inner = tree.resolveInner(from, side);
    const n = inner.name === "TagName" ? inner : jsxNameOf(inner);
    if (n && n.from <= from && to <= n.to) return n;
  }
  return null;
}

/**
 * Whether a tag still ends in its `>`. A tag that lost it — `</div` while Backspace
 * works through `</div>` — is being deleted, not renamed.
 */
function isComplete(tag: SyntaxNode | null): tag is SyntaxNode {
  const last = tag?.lastChild?.name;
  return last === "EndTag" || last === "JSXEndTag";
}

function isOpeningTag(tag: SyntaxNode | null): tag is SyntaxNode {
  return tag !== null && (tag.name === "JSXOpenTag" || /^Open/.test(tag.name));
}

/** The top node of the (possibly mounted overlay) tree containing `node`. */
function treeRootOf(node: SyntaxNode): SyntaxNode {
  let cur = node;
  while (!cur.type.isTop && cur.parent) cur = cur.parent;
  return cur;
}

/**
 * Whether `mountRoot` sits on the live outer parse frontier (e.g. a top-level template
 * overlay), as opposed to a finished nested mount like `<script type="text/html">...</script>`
 * whose enclosing element already ended before `treeLength`.
 */
function mountCanExtend(mountRoot: SyntaxNode, treeLength: number): boolean {
  for (let cur = mountRoot.parent; cur; cur = cur.parent) {
    if (cur.to < treeLength) return false;
  }
  return true;
}

/**
 * Quick backward check on the current line when an interrupted `parseMixed` tree has not
 * mounted the overlay through `pos` yet: avoids forcing a parse on ordinary prose edits.
 */
function looksLikeTagNameEdit(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos);
  const start = Math.max(line.from, pos - 128);
  return /<\/?[\p{L}\p{M}\p{N}_$.:-]*$/u.test(state.sliceDoc(start, pos));
}

/**
 * Quantized 64 KiB-aligned parse horizon 64–128 KiB past `pos`.
 * Keeping the horizon aligned to a fixed grid ensures consecutive keystrokes inside
 * an unclosed opening tag reuse the same frontier instead of marching through the file.
 */
const PARSE_BLOCK = 64 * 1024;
function clippedParseLimit(docLength: number, pos: number): number {
  return Math.min(docLength, (Math.floor(pos / PARSE_BLOCK) + 2) * PARSE_BLOCK);
}

/** Characters parsed past an edit: a tree cut right at the caret misreads the tag being edited. */
const TAG_LOOKAHEAD = 1024;

/**
 * The tree through `pos`, however long the parse takes. `syntaxTree` stays at what
 * the state was created with, even after its parser has been taken further.
 */
function treeThrough(state: EditorState, pos: number): Tree {
  return ensureSyntaxTree(state, Math.min(state.doc.length, pos), Infinity) ?? syntaxTree(state);
}

/** Opening-tag spans already proven unclosed within `clippedParseLimit` on a previous keystroke. */
const markUnclosedOpenTag = StateEffect.define<{ from: number; to: number }>({
  map: (span, change) => ({ from: change.mapPos(span.from, 1), to: change.mapPos(span.to, -1) }),
});

const unclosedOpenTags = StateField.define<Array<{ from: number; to: number }>>({
  create: () => [],
  update(spans, tr) {
    let next = spans;
    if (tr.docChanged) {
      if (isExternalChange(tr)) {
        next = [];
      } else if (next.length) {
        // Any edit outside the unclosed opening tag's interior (including inserting `</tag>` right after `>`) invalidates the cache.
        const edits: Array<{ from: number; to: number }> = [];
        tr.changes.iterChanges((from, to) => edits.push({ from, to }));
        next = next
          .filter((span) => edits.every((e) => e.from > span.from && e.to < span.to))
          .map((span) => ({ from: tr.changes.mapPos(span.from, 1), to: tr.changes.mapPos(span.to, -1) }));
      }
    }
    for (const effect of tr.effects) {
      if (effect.is(markUnclosedOpenTag)) {
        if (!next.some((s) => s.from === effect.value.from && s.to === effect.value.to)) {
          next = [...next, effect.value];
        }
      }
    }
    return next;
  },
});

/** The matching tag's name of the same element, or null without one or while either tag is incomplete. */
function counterpartName(name: SyntaxNode): SyntaxNode | null {
  const tag = name.parent;
  const element = tag?.parent;
  if (!isComplete(tag) || !element) return null;
  if (element.name === "JSXElement") {
    const other = element.getChild(tag.name === "JSXOpenTag" ? "JSXCloseTag" : "JSXOpenTag");
    if (!isComplete(other)) return null;
    return jsxTagName(other);
  }
  if (element.name !== "Element") return null;
  const other = element.getChild(
    /^Open/.test(tag.name) ? tag.name.replace("Open", "Close") : tag.name.replace("Close", "Open"),
  );
  return isComplete(other) ? other.getChild("TagName") : null;
}

/**
 * Resolves the edited tag name and its counterpart, extending a clipped syntax tree once up to
 * `parseLimit` when an opening tag's element reaches the end of its (possibly mounted) tree.
 * Bound extra parsing by document distance so machine speed never changes behavior.
 */
function findCounterpart(
  state: EditorState,
  tree: Tree,
  edit: { from: number; to: number },
  unclosedOut?: Array<{ from: number; to: number }>,
): { tree: Tree; name: SyntaxNode; other: SyntaxNode } | null {
  // Already proven unclosed within `clippedParseLimit` on a prior keystroke: avoid re-parsing
  // even if `LanguageState.apply` left an overlay tree unfinished.
  if (state.field(unclosedOpenTags).some((s) => edit.from > s.from && edit.to < s.to)) return null;
  let name = tagNameAround(tree, edit.from, edit.to);
  // `LanguageState.apply` / `init` may have run out of time before the edit, or before mounting
  // the overlay there: finish parsing just past it before concluding we're outside a tag.
  if (!name && looksLikeTagNameEdit(state, edit.from)) {
    tree = treeThrough(state, edit.to + TAG_LOOKAHEAD);
    name = tagNameAround(tree, edit.from, edit.to);
  }
  if (!name) return null;
  let other = counterpartName(name);
  const tag = name.parent;
  const element = tag?.parent;
  if (!other && tag && element && (isOpeningTag(tag) || !isComplete(tag))) {
    const parseLimit = clippedParseLimit(state.doc.length, edit.to);
    const mountRoot = treeRootOf(element);
    // Near the end of the tree, a tag may miss its `>` only because the parse stopped there.
    const cutOff = mountRoot.to - tag.to <= TAG_LOOKAHEAD || isComplete(tag);
    if (cutOff && element.to >= mountRoot.to && mountRoot.to < parseLimit && mountCanExtend(mountRoot, tree.length)) {
      tree = treeThrough(state, parseLimit);
      name = tagNameAround(tree, edit.from, edit.to);
      if (!name) return null;
      other = counterpartName(name);
      if (!other && isOpeningTag(name.parent) && isComplete(name.parent)) {
        unclosedOut?.push({ from: name.parent.from, to: name.parent.to });
      }
    }
  }
  return other ? { tree, name, other } : null;
}

type NameSlot = { at: number; tagFrom: number; tagTo: number };
type UnnamedPair = { kind: "jsx" | "markup"; open: NameSlot; close: NameSlot };

// Keep the proven pair across cursor moves until the next document edit.
const emptyPairs = StateField.define<UnnamedPair[]>({
  create: () => [],
  update(pairs, tr) {
    if (!tr.docChanged) return pairs;
    if (isExternalChange(tr)) return [];
    const edits: { from: number; to: number; empty: boolean }[] = [];
    tr.changes.iterChanges((from, to, _a, _b, inserted) => edits.push({ from, to, empty: !inserted.length }));
    if (edits.length < 2 || !edits.some((e) => e.empty)) return [];
    let tree = syntaxTree(tr.startState);
    const result: UnnamedPair[] = [];
    const indices = new Map(edits.map((edit, index) => [edit.from, index]));
    for (const [index, edit] of edits.entries()) {
      if (!edit.empty) continue;
      const match = findCounterpart(tr.startState, tree, edit);
      if (!match) continue;
      tree = match.tree;
      const { name, other } = match;
      if (!isOpeningTag(name.parent) || name.from !== edit.from || name.to !== edit.to) continue;
      if (!other.parent || tr.startState.sliceDoc(name.from, name.to) !== tr.startState.sliceDoc(other.from, other.to))
        continue;
      const indexOfClose = indices.get(other.from);
      if (indexOfClose === undefined || !edits[indexOfClose]?.empty || edits[indexOfClose]?.to !== other.to) continue;
      // Changes to children can delete nested pairs independently. Only the
      // immediately adjacent edits can also touch either of these two tags.
      const touched = (i: number, tag: SyntaxNode) =>
        (edits[i - 1]?.to ?? 0) > tag.from || (edits[i + 1]?.from ?? Infinity) < tag.to;
      if (touched(index, name.parent) || touched(indexOfClose, other.parent)) continue;
      const gap = (n: SyntaxNode, tag: SyntaxNode): NameSlot => ({
        at: tr.changes.mapPos(n.from),
        tagFrom: tr.changes.mapPos(tag.from, 1),
        tagTo: tr.changes.mapPos(tag.to, -1),
      });
      result.push({
        kind: name.parent.name === "JSXOpenTag" ? "jsx" : "markup",
        open: gap(name, name.parent),
        close: gap(other, other.parent),
      });
    }
    return result;
  },
});

// Lezer represents {/* comment */} as an escape with a missing expression,
// followed by a JSXText node beginning with the actual closing brace.
function isCommentEscape(state: EditorState, escape: SyntaxNode | null): boolean {
  if (
    escape?.name !== "JSXEscape" ||
    !escape.lastChild?.type.isError ||
    state.sliceDoc(escape.to, escape.to + 1) !== "}"
  )
    return false;
  let child = escape.firstChild?.nextSibling;
  if (child?.name !== "BlockComment" && child?.name !== "LineComment") return false;
  while (child?.name === "BlockComment" || child?.name === "LineComment") child = child.nextSibling;
  return !!child?.type.isError && child.from === child.to && !child.nextSibling;
}

function hasMatchingJsxTags(state: EditorState, element: SyntaxNode): boolean {
  const open = element.firstChild;
  const close = element.lastChild;
  if (open?.name === "JSXSelfClosingTag") return open.lastChild?.name === "JSXSelfCloseEndTag";
  if (close?.name !== "JSXCloseTag" || !isComplete(close)) return false;
  if (open?.name === "JSXFragmentTag") return state.sliceDoc(close.from, close.to) === "</>";
  if (open?.name !== "JSXOpenTag") return false;
  const openingName = jsxTagName(open);
  const closingName = jsxTagName(close);
  if (!openingName || !closingName) return false;
  return state.sliceDoc(openingName.from, openingName.to) === state.sliceDoc(closingName.from, closingName.to);
}

function fragmentPair(state: EditorState, tree: Tree, at: number, roots: Map<number, boolean>): UnnamedPair | null {
  const tag = tree.resolveInner(at, -1).parent;
  const element = tag?.parent;
  if (element?.name !== "JSXElement") return null;
  const open = element.firstChild;
  const close = element.lastChild;
  if (open?.name !== "JSXFragmentTag" || state.sliceDoc(open.from, open.to) !== "<>") return null;
  if (close?.name !== "JSXCloseTag" || state.sliceDoc(close.from, close.to) !== "</>") return null;
  if (at !== open.from + 1 && at !== close.from + 2) return null;

  // In recovered code a fragment can borrow another element's closing delimiter.
  // Trust only intact JSX ancestors and a fragment at a JS expression boundary.
  let root = element;
  for (let node = element.parent; node; node = node.parent) {
    if (node.name === "JSXElement") {
      root = node;
      if (!hasMatchingJsxTags(state, node)) return null;
    }
    // Angle brackets may have been recovered as comparison operators.
    const op = node.name === "BinaryExpression" && node.getChild("CompareOp");
    if (op && ["<", ">"].includes(state.sliceDoc(op.from, op.to))) return null;
    if (node.nextSibling?.type.isError && node.nextSibling.to > node.nextSibling.from) return null;
    let previous = node.prevSibling;
    // An intervening JSX expression can recover as a standalone JS block.
    while (previous?.name === "Block") previous = previous.prevSibling;
    if (previous?.type.isError || (previous?.lastChild?.type.isError && !isCommentEscape(state, previous))) return null;
  }
  let intact = roots.get(root.from);
  if (intact === undefined) {
    intact = true;
    root.cursor().iterate((node) => {
      if (node.type.isError && !isCommentEscape(state, node.node.parent)) intact = false;
      return intact;
    });
    roots.set(root.from, intact);
  }
  if (!intact) return null;
  // A separator in literal JSX text may belong to an unfinished JS expression.
  for (const text of element.getChildren("JSXText")) {
    const from = text.from + (isCommentEscape(state, text.prevSibling) ? 1 : 0);
    const content = state.sliceDoc(from, text.to).trimStart();
    if (!/^[)\]}:,;?`]/.test(content)) continue;
    const expression = text.prevSibling;
    const afterExpression = expression?.name === "JSXEscape" && expression.lastChild?.name === "}";
    const next = text.nextSibling;
    // A separator between JSX children can belong to their displayed text.
    if (
      /^[:,]\s*$/.test(content) &&
      (afterExpression || expression?.name === "JSXElement") &&
      (next?.name === "JSXEscape" || next?.name === "JSXElement")
    )
      continue;
    if (afterExpression) {
      if (!content.startsWith(")") && !content.startsWith("]")) return null;
      // Find the opening bracket around a comma-separated list of expressions.
      let before = expression.prevSibling;
      while (before?.name === "JSXText" && state.sliceDoc(before.from, before.to).trim() === ",") {
        const previous = before.prevSibling;
        if (previous?.name !== "JSXEscape" || previous.lastChild?.name !== "}") break;
        before = previous.prevSibling;
      }
      if (before?.name === "JSXText") {
        const prefix = state.sliceDoc(before.from, before.to).trimEnd();
        if ((prefix.endsWith("(") && content.startsWith(")")) || (prefix.endsWith("[") && content.startsWith("]")))
          continue;
      }
    }
    return null;
  }
  return {
    kind: "jsx",
    open: { at: open.from + 1, tagFrom: open.from, tagTo: open.to },
    close: { at: close.from + 2, tagFrom: close.from, tagTo: close.to },
  };
}

// JSX permits hyphens in member names such as Foo.my-comp, even though TypeScript rejects them.
const JSX_NAME_PART = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}-]*$/u;
const JSX_NAME_CHARS = /^[$\u200c\u200d\p{ID_Continue}.:-]*$/u;
const JSX_NAME_START = /^[$_\p{ID_Start}]/u;

function isJsxName(text: string): boolean {
  const namespaced = text.includes(":");
  const parts = text.split(namespaced ? ":" : ".");
  return (!namespaced || parts.length === 2) && parts.every((part) => JSX_NAME_PART.test(part));
}

// HTML/XML tag name characters (including Unicode combining marks `\p{M}` per XML 1.0 NameChar);
// disallow structural delimiters (`#`, `@`, `%`, `?`, `!`, `,`, …) and leading non-start
// characters (`1`, `-`, `.`, `:`) so invalid edits stay local and undoable.
const MARKUP_NAME_CHARS = /^[\p{L}\p{M}\p{N}_.:-]*$/u;
const MARKUP_NAME_START = /^[\p{L}_]/u;
const MARKUP_NAME = /^[\p{L}_][\p{L}\p{M}\p{N}_.-]*(?::[\p{L}_][\p{L}\p{M}\p{N}_.-]*)?$/u;

function isValidPairName(kind: UnnamedPair["kind"], text: string): boolean {
  return kind === "jsx" ? isJsxName(text) : MARKUP_NAME.test(text);
}

/** Whether `insert` is legal inside (or replacing) an existing tag name. */
function isValidNameEdit(name: SyntaxNode, editFrom: number, editTo: number, insert: string): boolean {
  if (!insert) return true;
  const jsx = JSX_TAGS.has(name.parent?.name ?? "");
  if (editFrom === name.from && editTo === name.to) return isValidPairName(jsx ? "jsx" : "markup", insert);
  if (jsx) return JSX_NAME_CHARS.test(insert) && (editFrom > name.from || JSX_NAME_START.test(insert));
  return MARKUP_NAME_CHARS.test(insert) && (editFrom > name.from || MARKUP_NAME_START.test(insert));
}

/**
 * Editing the name of an opening (or closing) HTML, XML or JSX tag renames its matching
 * tag, from the syntax tree — no language server. Installed while Smart Keys ›
 * Simultaneous `<tag></tag>` editing is on (the default).
 */
export const linkedTags: Extension = [
  emptyPairs,
  unclosedOpenTags,
  EditorState.transactionFilter.of((tr: Transaction) => {
    const state = tr.startState;
    if (!tr.docChanged || state.readOnly || isExternalChange(tr) || tr.isUserEvent("undo") || tr.isUserEvent("redo"))
      return tr;
    let tree = syntaxTree(state);
    const edits: { from: number; to: number; insert: string }[] = [];
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) =>
      edits.push({ from: fromA, to: toA, insert: inserted.toString() }),
    );
    const parsedTo = tree.length;
    const mirrored: { from: number; to: number; insert: string }[] = [];
    const newlyUnclosed: Array<{ from: number; to: number }> = [];
    const targets = new Set<number>();
    const roots = new Map<number, boolean>();
    for (const edit of edits) {
      if (edit.from === edit.to) {
        let pair =
          state.field(emptyPairs).find((p) => p.open.at === edit.from || p.close.at === edit.from) ??
          fragmentPair(state, tree, edit.from, roots);
        // A clipped JSX ancestor can be missing its close. Bound extra parsing by
        // document distance so machine speed doesn't decide which tags get edited.
        if (
          !pair &&
          isJsxName(edit.insert) &&
          /<\/?>$/.test(state.sliceDoc(Math.max(0, edit.from - 2), edit.from + 1))
        ) {
          tree = treeThrough(state, edit.from + TAG_LOOKAHEAD);
          roots.clear();
          pair = fragmentPair(state, tree, edit.from, roots);
          const tag = tree.resolveInner(edit.from, -1).parent;
          if (
            !pair &&
            tag &&
            ((tag.name === "JSXFragmentTag" && edit.from === tag.from + 1) ||
              (tag.name === "JSXCloseTag" && edit.from === tag.from + 2))
          ) {
            const fragmentParseLimit = Math.min(state.doc.length, Math.max(parsedTo, edit.from) + 128 * 1024);
            for (let step = 4096; tree.length < fragmentParseLimit; step *= 2) {
              const upto = Math.min(fragmentParseLimit, tree.length + step);
              const extended = ensureSyntaxTree(state, upto, Infinity);
              if (!extended || extended.length <= tree.length) break;
              tree = extended;
              roots.clear();
              pair = fragmentPair(state, tree, edit.from, roots);
              if (pair) break;
            }
          }
        }
        if (pair && isValidPairName(pair.kind, edit.insert)) {
          const target = pair.open.at === edit.from ? pair.close : pair.open;
          // Edits just outside the delimiter can coexist with the mirror.
          const source = target === pair.close ? pair.open : pair.close;
          if (
            edits.some(
              (e) =>
                e !== edit &&
                ((e.from < target.tagTo && target.tagFrom < e.to) || (e.from < source.tagTo && source.tagFrom < e.to)),
            )
          )
            continue;
          mirrored.push({ from: target.at, to: target.at, insert: edit.insert });
          continue;
        }
      }
      // Fast reject before walking/extending the syntax tree when the inserted text cannot live in any tag name.
      if (edit.insert && !MARKUP_NAME_CHARS.test(edit.insert) && !JSX_NAME_CHARS.test(edit.insert)) continue;
      const match = findCounterpart(state, tree, edit, newlyUnclosed);
      if (!match) continue;
      tree = match.tree;
      const { name, other } = match;
      if (!isValidNameEdit(name, edit.from, edit.to, edit.insert)) continue;
      // Names that already differ mean malformed markup: leave the tags alone.
      if (state.sliceDoc(name.from, name.to) !== state.sliceDoc(other.from, other.to)) continue;
      // Both ends edited at once (a second caret, undo of a linked edit): already in step.
      if (edits.some((e) => e.from <= other.to && other.from <= e.to)) continue;
      // Two carets in one name: their offsets would not line up; skip rather than guess.
      if (targets.has(other.from)) return tr;
      targets.add(other.from);
      mirrored.push({
        from: other.from + (edit.from - name.from),
        to: other.from + (edit.to - name.from),
        insert: edit.insert,
      });
    }
    const effects = newlyUnclosed.map((span) =>
      markUnclosedOpenTag.of({
        from: tr.changes.mapPos(span.from, 1),
        to: tr.changes.mapPos(span.to, -1),
      }),
    );
    if (!mirrored.length) return effects.length ? [tr, { effects, sequential: true }] : tr;
    return [
      tr,
      {
        changes: mirrored
          .map((m) => ({ from: tr.changes.mapPos(m.from, -1), to: tr.changes.mapPos(m.to, 1), insert: m.insert }))
          .sort((a, b) => a.from - b.from),
        ...(effects.length && { effects }),
        sequential: true,
      },
    ];
  }),
];
