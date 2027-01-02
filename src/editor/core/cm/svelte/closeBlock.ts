/**
 * Typing in Svelte's blocks: `{#if a}` gets its `{/if}`, `{/` the rest of it, and Enter between the two tags
 * opens a line.
 */
import { indentUnit } from "@codemirror/language";
import { EditorSelection, Prec, Text, type ChangeSpec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { editorPrefs } from "@/platform/editorSettings";
import { tagCompleted } from "../closeTagTyping";
import { nextLiveSnippetField } from "../linkedSnippet";
import { CLOSING_BLOCK, matchAt, scanExpressions } from "./scan";

interface Tag {
  from: number;
  to: number;
  /** `#` opens a block, `:` is a branch of it, `/` closes it. */
  sigil: string;
  name: string;
}

/** The finished block tags of the component `text`. */
function blockTags(text: string): Tag[] {
  const tags: Tag[] = [];
  for (const { from, to, closed, place } of scanExpressions(text)) {
    if (!closed || place !== "text") continue;
    const m = /^\{\s*([#:/])(if|each|await|key|snippet|else|then|catch)\b/.exec(text.slice(from, to));
    // `{ /if/.test(a)}` is a regular expression.
    if (!m || (m[1] === "/" && !matchAt(CLOSING_BLOCK, text, from))) continue;
    tags.push({ from, to, sigil: m[1]!, name: m[2]! });
  }
  return tags;
}

/** The branches each block can have. */
const BRANCHES: Record<string, readonly string[]> = {
  if: ["else"],
  each: ["else"],
  await: ["then", "catch"],
};

interface Pairs {
  /** The first branch of each block, or its closing tag. */
  nextOf: Map<Tag, Tag>;
  /** The blocks still open at the end. */
  open: Tag[];
  /** How many tags have no pair or, for a branch, no block. */
  errors: number;
}

function pairTags(tags: readonly Tag[]): Pairs {
  const nextOf = new Map<Tag, Tag>(),
    open: Tag[] = [];
  let errors = 0;
  for (const tag of tags) {
    if (tag.sigil === "#") {
      open.push(tag);
      continue;
    }
    const branch = tag.sigil === ":";
    // The blocks opened inside a closed one and still open end with it.
    const i = branch ? open.length - 1 : open.findLastIndex((block) => block.name === tag.name);
    const block = open[i];
    if (!block || (branch && !BRANCHES[block.name]?.includes(tag.name))) {
      errors++;
      continue;
    }
    if (!nextOf.has(block)) nextOf.set(block, tag);
    if (branch) continue;
    errors += open.length - i - 1;
    open.length = i;
  }
  return { nextOf, open, errors: errors + open.length };
}

const indentAt = (doc: Text, pos: number) => /^[ \t]*/.exec(doc.lineAt(pos).text)![0];
const isBlank = (doc: Text, from: number, to: number) => !doc.sliceString(from, to).trim();

/** Whether the block that `tags[index]` opens lacks its closing tag. */
function lacksClose(doc: Text, tags: readonly Tag[], index: number): boolean {
  const tag = tags[index]!,
    line = doc.lineAt(tag.from),
    { nextOf, errors } = pairTags(tags),
    next = nextOf.get(tag);
  // The next branch or closing tag is this block's on the same line, or on its own line and indented as the
  // block is, even when a block around it isn't closed. Two blocks opened on the line can't be told apart so.
  const outer = pairTags(tags.slice(0, index)).open;
  if (next && !outer.some((block) => block.name === tag.name && block.from >= line.from)) {
    if (next.to <= line.to) return false;
    const aligned =
      isBlank(doc, doc.lineAt(next.from).from, next.from) && indentAt(doc, next.from) === indentAt(doc, tag.from);
    if (aligned && !isBlank(doc, tag.to, next.from)) return false;
  }
  // Else they may be an outer block's, so the whole component decides.
  const added: Tag = { from: tag.to, to: tag.to, sigil: "/", name: tag.name };
  return pairTags([...tags.slice(0, index + 1), added, ...tags.slice(index + 1)]).errors < errors;
}

/** Completes the closing tag whose `{/` ends at `head`: that of the innermost block there, if it has none. */
function completeClose(doc: Text, head: number): { changes: ChangeSpec; caret: number; rest: string } | undefined {
  const from = head - 2,
    next = doc.sliceString(head, head + 1),
    to = next === "}" ? head + 1 : head;
  // The name is there already.
  if (/[\w$]/.test(next)) return;
  // With a word for the tag being typed, which can be read as code up to a `}` further on.
  const before = doc.replace(from, to, Text.of(["x".repeat(to - from)])),
    text = before.toString(),
    tags = blockTags(text),
    after = tags.findIndex((tag) => tag.from >= to),
    at = after < 0 ? tags.length : after,
    block = pairTags(tags.slice(0, at)).open.at(-1);
  if (!block) return;
  // What the block has before the caret, such as its `{:else}`, doesn't close it.
  const index = tags.indexOf(block);
  if (!lacksClose(before, [...tags.slice(0, index + 1), ...tags.slice(at)], index)) return;
  const insert = to > head ? block.name : `${block.name}}`;
  // It is no tag in an expression, a script, a comment or an attribute.
  if (scanExpressions(text).some((expression) => expression.from < from && from < expression.to)) return;
  if (!blockTags(doc.replace(head, head, Text.of([insert])).toString()).some((tag) => tag.from === from)) return;
  // On a line of its own it lines up with the opening tag.
  const start = doc.lineAt(from).from,
    indent = isBlank(doc, start, from) ? indentAt(doc, block.from) : doc.sliceString(start, from),
    changes: ChangeSpec[] = [{ from: head, insert }];
  if (doc.sliceString(start, from) !== indent) changes.unshift({ from: start, to: from, insert: indent });
  return { changes, caret: start + indent.length + `{/${block.name}}`.length, rest: `${block.name}}` };
}

/**
 * Typing the `}` of an opening tag adds the closing tag after the caret, when the component lacks one.
 * A closing tag typed before the added one, with only space between them, replaces it.
 * Typing the `/` of `{/` completes the closing tag.
 */
const closeBlock: Parameters<typeof EditorView.inputHandler.of>[0] = (view, from, to, text, insert) => {
  const { state } = view;
  if (from !== to || state.selection.ranges.length > 1 || state.readOnly) return false;
  if (text !== "}" && (text !== "/" || state.sliceDoc(from - 1, from) !== "{")) return false;
  // The handlers after this one know a `}` to step over from a new one, and record what is typed.
  const handlers = state.facet(EditorView.inputHandler);
  const typed = handlers.slice(handlers.indexOf(closeBlock) + 1).some((h) => h(view, from, to, text, insert));
  if (!typed) view.dispatch(insert());
  // A handler can drop the key, or indent the line after it.
  const { doc, selection } = view.state,
    { head } = selection.main;
  if (view.state === state || doc.sliceString(head - 1, head) !== text) return true;

  const tags = blockTags(doc.toString()),
    index = tags.findIndex((tag) => tag.to === head),
    tag = tags[index],
    next = tags[index + 1];
  let changes: ChangeSpec | undefined,
    caret = head,
    completed: string | undefined;
  if (text === "/") {
    const close = completeClose(doc, head);
    if (close) ({ changes, caret, rest: completed } = close);
  } else if (tag?.sigil === "#") {
    if (lacksClose(doc, tags, index)) changes = { from: head, insert: `{/${tag.name}}` };
  } else if (tag?.sigil === "/" && next?.sigil === "/" && next.name === tag.name && isBlank(doc, head, next.from)) {
    const without = tags.filter((other) => other !== tag);
    if (pairTags(without).errors < pairTags(tags).errors) {
      const line = doc.lineAt(tag.from),
        nextLine = doc.lineAt(next.from);
      if (nextLine.number > line.number && isBlank(doc, line.from, tag.from)) {
        // The added one has a line of its own, at the block's indentation: the caret goes there.
        changes = { from: line.from, to: nextLine.from };
        caret = line.from + next.to - nextLine.from;
      } else changes = { from: head, to: next.to };
    }
  }
  if (!changes) return true;
  const moved = EditorSelection.cursor(caret);
  view.dispatch({
    changes,
    selection: moved,
    effects: completed ? tagCompleted.of({ to: caret, rest: completed }) : [],
    scrollIntoView: true,
    userEvent: "input.type",
  });
  // A caret move makes Vim's `.` forget the added text, which it would repeat before what is typed next.
  if (view.dom.matches("[data-openidea-vim]")) view.dispatch({ selection: moved });
  return true;
};

/** Enter between an opening tag and its closing tag puts the caret on an indented line of its own. */
function enterInBlock(view: EditorView): boolean {
  const { state } = view;
  const { main, ranges } = state.selection;
  if (state.readOnly || ranges.length > 1 || !main.empty || !editorPrefs().smartKeys.smartIndent) return false;
  const { head } = main;
  if (state.sliceDoc(head - 1, head) !== "}" || state.sliceDoc(head, head + 1) !== "{") return false;
  const tags = blockTags(state.doc.toString()),
    index = tags.findIndex((tag) => tag.to === head),
    open = tags[index],
    close = tags[index + 1];
  if (open?.sigil !== "#" || close?.from !== head || close.sigil !== "/" || close.name !== open.name) return false;
  // In a live template Enter goes to the next field.
  if (nextLiveSnippetField(view)) return true;
  // A tag can take several lines: the block is indented as the first one.
  const indent = indentAt(state.doc, open.from),
    inner = indent + state.facet(indentUnit);
  view.dispatch({
    changes: { from: head, insert: Text.of(["", inner, indent]) },
    selection: EditorSelection.cursor(head + 1 + inner.length),
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

export const svelteCloseBlock: Extension = [
  // Before the handler that steps over a closing bracket.
  Prec.highest(EditorView.inputHandler.of(closeBlock)),
  Prec.high(keymap.of([{ key: "Enter", run: enterInBlock }])),
];
