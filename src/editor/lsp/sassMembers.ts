/**
 * Sass functions, mixins and variables of other files (`@use`, `@forward`, `@import`, and the
 * `additionalData` a bundler puts before every stylesheet): Go to Declaration and completion. The
 * language server knows those of the open stylesheet only.
 */
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { whenSynced } from "@/editor/api";
import { call, commands, isTauri, type SassMember, type SassMemberKind } from "@/platform/ipc";
import { inComponentStyle } from "./cssVariables";
import { lspDoc } from "./lsp";

const COMPONENTS = new Set(["vue", "svelte"]);

export interface SassReference {
  kind: SassMemberKind;
  namespace: string | null;
  /** Without the `$` of a variable. */
  name: string;
}

/** `utils.$gap`, `calcSize`, or the start of one; a minus may stand before a variable. */
const MEMBER = /^(?:-(?=\$|[\w-]+\.\$))?(?:([A-Za-z_][\w-]*)\.)?(\$?[\w-]*)$/;
const COMMENT = /(?:^|[^:])\/\//;

/** The member named at column `col` of `line`; null on a declaration, a comment and anything else. */
export function sassReferenceAt(line: string, col: number): SassReference | null {
  const comment = line.search(COMMENT);
  if (comment >= 0 && col > comment) return null;
  for (const word of line.matchAll(/[\w$@#.-]+/g)) {
    const end = word.index + word[0].length;
    if (col < word.index || col > end) continue;
    const m = MEMBER.exec(word[0]);
    if (!m?.[2]) return null;
    const before = line.slice(0, word.index);
    const after = line.slice(end);
    const namespace = m[1] ?? null;
    if (m[2].startsWith("$")) {
      // Before a colon: a declaration or the argument a call names (the mixin's parameter), but a map's key is read.
      const named = !namespace && /^\s*:/.test(after) && !/(?:^|[:(,])\s*\([^()]*$/.test(before);
      return named ? null : { kind: "variable", namespace, name: m[2].slice(1) };
    }
    if (/@include\s+$/.test(before) || /^\s*\+$/.test(before)) return { kind: "mixin", namespace, name: m[2] };
    if (after.startsWith("(") && !/@(?:function|mixin)\s+$|^=$/.test(before))
      return { kind: "function", namespace, name: m[2] };
    return null;
  }
  return null;
}

/** Sass reads `-` and `_` in a name as the same character. */
const plain = (name: string) => name.replaceAll("_", "-");

/** Text that declares nothing: comments, strings, addresses and interpolations. */
const INERT =
  /\/\*[\s\S]*?\*\/|\/\/.*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#\{[^{}]*\}|(^|[^\w-])url\((?:#\{[^{}]*\}|[^"'(){}])*\)/gm;
/** Innermost parentheses, with what makes them a list of parameters. */
const PARENS = /((?:@(?:function|mixin)\s+|^=)[^\s(){};]+\s*|\busing\s*)?\(([^(){};]*)\)/gm;
const BARE_PARAMETER = /((?:^|,)\s*\$[\w-]+)\s*(?:\.{3}\s*)?(?=,|$)/g;

/** `text` with a colon after a variable only where it is declared, parameters without a default included. */
function declarationsOnly(text: string): string {
  let code = text.replace(INERT, "$1 ");
  for (let before = ""; before !== code;) {
    before = code;
    code = code.replace(PARENS, (_, head: string | undefined, inside: string) =>
      head ? `${head} ${inside.replace(BARE_PARAMETER, "$1:")} ` : " ",
    );
  }
  return code;
}

/** Whether `text` declares the member itself, as a parameter or a local variable too: the server's to resolve. */
export function declaresSassMember(text: string, { kind, name }: SassReference): boolean {
  const same = `${plain(name).replaceAll("-", "[-_]")}(?![\\w-])`;
  const declaration = {
    function: `@function\\s+${same}`,
    mixin: `(?:@mixin\\s+|^=)${same}`,
    // The last one is a header without its closing parenthesis yet.
    variable: `\\$${same}\\s*:|@for\\s+\\$${same}|@each\\s(?:(?!\\sin\\s)[^{};])*\\$${same}|@(?:function|mixin)\\s[^(){};]*\\([^(){};]*\\$${same}`,
  }[kind];
  return new RegExp(declaration, "m").test(declarationsOnly(text));
}

function inSass(state: EditorState, pos: number): boolean {
  const language = state.facet(lspDoc)?.language ?? "";
  // The server of `.sass` files follows their imports itself.
  return language === "scss" || (COMPONENTS.has(language) && inComponentStyle(state, pos));
}

/** The stylesheet around `pos`: the document, or the `<style>` block of a component. */
function stylesheetAt(state: EditorState, pos: number): string {
  const text = state.doc.toString();
  if (!COMPONENTS.has(state.facet(lspDoc)?.language ?? "")) return text;
  const end = text.indexOf("</style", pos);
  return text.slice(Math.max(text.lastIndexOf("<style", pos), 0), end < 0 ? undefined : end);
}

async function membersOf(doc: number, view: EditorView | undefined): Promise<SassMember[]> {
  if (view) await whenSynced(view);
  return call(commands.webSassMembers(doc)).catch(() => []);
}

/** The Sass member at `offset`, when another file declares it. */
export async function sassDeclaration(view: EditorView, offset: number): Promise<SassMember | null> {
  const doc = view.state.facet(lspDoc);
  if (!doc || doc.virtual || !isTauri() || !inSass(view.state, offset)) return null;
  const line = view.state.doc.lineAt(offset);
  const at = sassReferenceAt(line.text, offset - line.from);
  if (!at || (!at.namespace && declaresSassMember(stylesheetAt(view.state, offset), at))) return null;
  const name = plain(at.name);
  const members = await membersOf(doc.doc, view);
  return members.find((m) => m.kind === at.kind && m.namespace === at.namespace && plain(m.name) === name) ?? null;
}

/** The kinds of member that can go on at the end of `before`, the line up to the caret. */
export function sassPrefixAt(
  before: string,
): { kinds: SassMemberKind[]; namespace: string | null; from: number } | null {
  if (COMMENT.test(before)) return null;
  const word = /[\w$@#.-]*$/.exec(before)![0];
  const m = MEMBER.exec(word);
  if (!m) return null;
  const typed = m[2]!;
  const namespace = m[1] ?? null;
  const head = before.slice(0, before.length - word.length);
  const from = before.length - typed.length;
  if (/@include\s+$/.test(head)) return { kinds: ["mixin"], namespace, from };
  // A value: after `prop:`, in parentheses, or in a Sass rule that takes an expression.
  if (!/[:(,]|@(?:return|if|else if|while|each|for|debug|warn|error)\b/.test(head)) return null;
  if (/@(?:use|forward|import|function|mixin)\b/.test(head)) return null;
  return { kinds: typed.startsWith("$") ? ["variable"] : ["variable", "function"], namespace, from };
}

/** An option with a variable's value in the type column. */
type MemberOption = Completion & { typeText?: string };

function memberOption(m: SassMember): MemberOption {
  if (m.kind === "variable") return { label: `$${m.name}`, type: "variable", ...(m.detail && { typeText: m.detail }) };
  // `@include card;` needs no parentheses.
  const parens = m.kind === "function" || m.detail !== "";
  const text = parens ? `${m.name}()` : m.name;
  return {
    label: m.name,
    ...(parens && { detail: `(${m.detail})` }),
    type: "function",
    apply: (view, _completion, from, to) =>
      view.dispatch({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length - (m.detail ? 1 : 0) },
        userEvent: "input.complete",
      }),
  };
}

export async function sassMemberSource(ctx: CompletionContext): Promise<CompletionResult | null> {
  const doc = ctx.state.facet(lspDoc);
  if (!doc || doc.virtual || doc.readOnly || !isTauri() || !inSass(ctx.state, ctx.pos)) return null;
  const line = ctx.state.doc.lineAt(ctx.pos);
  const at = sassPrefixAt(line.text.slice(0, ctx.pos - line.from));
  if (!at || (!ctx.explicit && !at.namespace && line.from + at.from === ctx.pos)) return null;
  const members = await membersOf(doc.doc, ctx.view);
  if (ctx.aborted) return null;
  const options = members.filter((m) => at.kinds.includes(m.kind) && m.namespace === at.namespace).map(memberOption);
  return options.length ? { from: line.from + at.from, options, validFor: /^\$?[\w-]*$/ } : null;
}
