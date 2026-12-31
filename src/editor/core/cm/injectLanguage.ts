/**
 * IDEA's Inject language and Uninject language (⌥↵ in a string literal): write and remove the
 * `language=` comment (`languageComments.ts`) that names the language of the string.
 */
import { languageDataProp, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { Input, SyntaxNode } from "@lezer/common";
import { intentionProviders, type ContributedIntention } from "@/editor/api";
import { caretAnchor, openPopup } from "@/editor/lsp/popupStore";
import { tx } from "@/platform/i18n";
import {
  commentFragment,
  commentStart,
  fragmentLiterals,
  LANGUAGE_IDS,
  literalsJoinedTo,
  type CommentedString,
  type CommentHost,
} from "./languageComments";

interface HostData {
  host: CommentHost;
  ids: readonly string[];
}

interface CommentTokens {
  line?: string;
  block?: { open: string; close: string };
}

/** Parents whose own string is a path, an ABI or a tag, not text in some language. */
const NOT_TEXT = new Set([
  "ImportDeclaration",
  "ExportDeclaration",
  "ImportSpec",
  "FieldDecl",
  "PreprocDirective",
  "LinkageSpecification",
  "ForeignModItem",
]);

/** Nodes in a literal that are its text; the others are substitutions. */
const TEXT = /^(?:Escape|BlockLiteral|⚠)/;

/** The data of the language `node` is parsed as. */
function hostOf(state: EditorState, node: SyntaxNode): HostData | undefined {
  let top = node;
  while (!top.type.isTop && top.parent) top = top.parent;
  const facet = top.type.prop(languageDataProp);
  const data = facet && state.facet(facet).find((d) => d.languageComments);
  return data?.languageComments as HostData | undefined;
}

const inputOf = (state: EditorState) =>
  ({ read: (from: number, to: number) => state.doc.sliceString(from, to) }) as Input;

/** The literals of the string the caret is in, but not in the code of a substitution. */
function stringAtCaret(state: EditorState): { literals: SyntaxNode[]; data: HostData } | null {
  const pos = state.selection.main.head;
  for (const side of [1, -1] as const) {
    let child: SyntaxNode | null = null;
    // Without the embedded languages: their nodes hide the literal.
    for (let node: SyntaxNode | null = syntaxTree(state).resolve(pos, side); node; child = node, node = node.parent) {
      const data = hostOf(state, node);
      if (!data?.host.literals.has(node.name)) continue;
      if (NOT_TEXT.has(node.parent?.name ?? "") || (child && !TEXT.test(child.name))) break;
      return { literals: literalsJoinedTo(node, 0, inputOf(state), data.host), data };
    }
  }
  return null;
}

/** The nodes a comment before which names the language of `literals`, from the inside out. */
function* targetsOf(literals: readonly SyntaxNode[], host: CommentHost, input: Input): Generator<SyntaxNode> {
  for (let node: SyntaxNode | null = literals[0]!; node && !node.type.isTop; node = node.parent) {
    if (!host.targets.has(node.name) || (host.canTarget && !host.canTarget(node, input))) continue;
    const named = fragmentLiterals(node, input, host);
    if (named?.[0]!.from === literals[0]!.from && named.length === literals.length) yield node;
  }
}

/** The string at the caret in a mode that finds it in the text. */
function textStringAtCaret(state: EditorState): CommentedString | null {
  const { head } = state.selection.main;
  type Find = (state: EditorState, pos: number) => CommentedString | null;
  return state.languageDataAt<Find>("commentedStringAt", head)[0]?.(state, head) ?? null;
}

/** The `language=` comment that names the language of the string at the caret. */
function commentAtCaret(state: EditorState): { from: number; to: number } | null {
  const at = stringAtCaret(state);
  if (!at) return textStringAtCaret(state)?.comment ?? null;
  const input = inputOf(state);
  for (const target of targetsOf(at.literals, at.data.host, input)) {
    const found = commentFragment(target, input, at.data.host);
    if (found) return found.comment;
  }
  return null;
}

/** Whether everything of `target` around `literal` starts on the literal's line: no bracket opened above it. */
function sameLine(state: EditorState, literal: SyntaxNode, target: SyntaxNode): boolean {
  const line = state.doc.lineAt(literal.from).from;
  for (let node = literal; node.from !== target.from || node.to !== target.to; node = node.parent!)
    if (node.from < line) return false;
  return true;
}

/** The comment for `id`, on the line above `above` or else right before `before`. */
function commentAt(
  state: EditorState,
  above: number | null,
  before: number | null,
  { line, block }: CommentTokens,
): ((id: string) => ChangeSpec) | null {
  if (above !== null) {
    const { from } = state.doc.lineAt(above);
    const indent = state.sliceDoc(from, above);
    return (id) => ({ from, insert: `${indent}${line} language=${id}${state.lineBreak}` });
  }
  if (before === null || !block) return null;
  return (id) => ({ from: before, insert: `${block.open} language=${id} ${block.close} ` });
}

/** The comment for `id`: above the declaration, statement or string, or right before the string. */
function insertion(state: EditorState): ((id: string) => ChangeSpec) | null {
  const at = stringAtCaret(state);
  if (!at) {
    const string = textStringAtCaret(state);
    if (!string || string.comment) return null;
    const [tokens] = state.languageDataAt<CommentTokens>("commentTokens", string.before, 1);
    return tokens ? commentAt(state, string.above, string.before, tokens) : null;
  }
  if (commentAtCaret(state)) return null;
  const { literals, data } = at;
  const { host } = data;
  const literal = literals[0]!;
  const input = inputOf(state);
  if (host.embedded?.(literal, input)) return null;

  const { line, block } = state.languageDataAt<CommentTokens>("commentTokens", literal.from, 1)[0] ?? {};
  const inline = block?.open === "/*" ? block : null;
  let before: number | null = null;
  let above: number | null = null;
  for (const target of targetsOf(literals, host, input)) {
    const start = (host.commentStart ?? commentStart)(target);
    if (start === null) continue;
    before ??= start;
    const own = state.doc.lineAt(start);
    if (!line || state.sliceDoc(own.from, start).trim()) continue;
    // A comment can't stand between a line continued with `\` and the next one.
    if (own.number > 1 && state.doc.line(own.number - 1).text.endsWith("\\")) continue;
    if (inline && !sameLine(state, literal, target)) break;
    above = start;
    break;
  }
  return commentAt(state, above, before, { line, block: inline ?? undefined });
}

/** Deletes a comment, with its line when nothing else is on it. */
function removal(state: EditorState): ChangeSpec | null {
  const comment = commentAtCaret(state);
  if (!comment) return null;
  const first = state.doc.lineAt(comment.from);
  const last = state.doc.lineAt(comment.to);
  const before = state.sliceDoc(first.from, comment.from);
  const after = state.sliceDoc(comment.to, last.to);
  if (!before.trim() && !after.trim()) return { from: first.from, to: Math.min(last.to + 1, state.doc.length) };
  const spaces = after.trim() ? /^\s*/.exec(after)![0].length : 0;
  const from = after.trim() ? comment.from : first.from + before.trimEnd().length;
  return { from, to: comment.to + spaces };
}

function chooseLanguage(view: EditorView): void {
  const ids = stringAtCaret(view.state)?.data.ids ?? (textStringAtCaret(view.state) && LANGUAGE_IDS);
  if (!ids) return;
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, view.state.selection.main.head),
    title: tx("Inject Language"),
    items: ids.map((id) => ({
      id,
      label: id,
      run: () => {
        const change = insertion(view.state);
        if (change) view.dispatch({ changes: change(id), userEvent: "input", scrollIntoView: true });
        view.focus();
      },
    })),
  });
}

export function injectLanguageIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || state.selection.ranges.length > 1 || !state.selection.main.empty) return [];
  if (insertion(state))
    return [{ id: "injectLanguage", label: tx("Inject language…"), icon: "bulb", run: () => chooseLanguage(view) }];
  if (!removal(state)) return [];
  return [
    {
      id: "uninjectLanguage",
      label: tx("Uninject language"),
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const changes = removal(view.state);
        if (changes) view.dispatch({ changes, userEvent: "delete", scrollIntoView: true });
      },
    },
  ];
}

export const injectLanguage = intentionProviders.of(injectLanguageIntentions);
