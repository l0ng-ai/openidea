/**
 * PyCharm's "Single quoted docstring" inspection: module, class and function docstrings whose
 * delimiters are not triple double quotes are reported at their opening and closing quotes, with
 * a quick fix converting the literal to the triple double-quoted form.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import {
  inspectionControlProviders,
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { inspectionsAt } from "@/editor/lsp/diagnostics";
import { isDocstring } from "@/editor/lsp/semantic/python/quotes";
import { tx } from "@/platform/i18n";
import {
  enabledByDefault,
  inspectionProfile,
  PYTHON_SINGLE_QUOTED_DOCSTRING_INSPECTION,
  PYTHON_SINGLE_QUOTED_DOCSTRING_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts } from "@/platform/ipc";
import { indexedNodes } from "./pythonNodes";
import { isSuppressed, suppressControls } from "./pythonSuppression";
import {
  latestSyntaxFacts,
  latestSyntaxFindings,
  pythonSyntaxInspection,
  pythonSyntaxExtensions,
} from "./pythonSyntaxRunner";

/** Larger documents are not scanned after each edit. */
const MAX_LENGTH = 200_000;

export interface SingleQuotedDocstringFinding {
  literalFrom: number;
  literalTo: number;
  /** The opening and closing quote runs, underlined by the diagnostics. */
  spans: { from: number; to: number }[];
  /** The replacement literal, or null when the conversion would change the value. */
  fix: string | null;
}

interface ParsedLiteral {
  prefix: string;
  quote: "'" | '"';
  triple: boolean;
  body: string;
  openLen: number;
  closeLen: number;
}

/** The source text of a string literal split into prefix, delimiters and body. */
function parseLiteral(text: string): ParsedLiteral | null {
  const prefix = /^[A-Za-z]*/.exec(text)![0];
  const rest = text.slice(prefix.length);
  const quote = rest[0];
  if (quote !== "'" && quote !== '"') return null;
  const tripleQuote = quote.repeat(3);
  if (rest.startsWith(tripleQuote)) {
    if (rest.length < 6 || !rest.endsWith(tripleQuote)) return null;
    return { prefix, quote, triple: true, body: rest.slice(3, -3), openLen: 3, closeLen: 3 };
  }
  if (rest.length < 2 || !rest.endsWith(quote)) return null;
  return { prefix, quote, triple: false, body: rest.slice(1, -1), openLen: 1, closeLen: 1 };
}

function trailingBackslashes(text: string): number {
  let n = 0;
  for (let i = text.length - 1; i >= 0 && text[i] === "\\"; i--) n++;
  return n;
}

/** Backslashes directly before the final character (a quote) of `text`. */
function backslashesBeforeLastQuote(text: string): number {
  let n = 0;
  for (let i = text.length - 2; i >= 0 && text[i] === "\\"; i--) n++;
  return n;
}

/**
 * `body` made safe between triple double quotes: unescaped runs of three or more `"` are escaped
 * and a trailing unescaped `"` is escaped so it cannot merge with the closing delimiter. Raw
 * strings cannot be escaped without changing their value, so they are only converted when safe.
 */
function convertBody(body: string, raw: boolean): string | null {
  // A trailing odd backslash would escape the closing delimiter.
  if (trailingBackslashes(body) % 2 === 1) return null;
  if (raw) {
    if (body.includes('"""') || body.endsWith('"')) return null;
    return body;
  }
  let out = "";
  for (let i = 0; i < body.length;) {
    const ch = body[i]!;
    if (ch === "\\") {
      out += body.slice(i, i + 2);
      i += 2;
    } else if (ch === '"') {
      let end = i;
      while (end < body.length && body[end] === '"') end++;
      const run = end - i;
      out += run >= 3 ? '\\"'.repeat(run) : '"'.repeat(run);
      i = end;
    } else {
      out += ch;
      i++;
    }
  }
  if (out.endsWith('"') && backslashesBeforeLastQuote(out) % 2 === 0) out = `${out.slice(0, -1)}\\"`;
  return out;
}

function findingOf(
  literalFrom: number,
  literalTo: number,
  prefix: string,
  quote: "'" | '"',
  triple: boolean,
  body: string,
  spans: { from: number; to: number }[],
): SingleQuotedDocstringFinding | null {
  // Already triple double quoted (including `r"""…"""` and `u"""…"""`): nothing to report.
  if (triple && quote === '"') return null;
  // Empty docstrings are left to linters such as Ruff D419.
  if (!body) return null;
  const converted = convertBody(body, /r/i.test(prefix));
  const fix = converted === null ? null : `${prefix}"""${converted}"""`;
  return { literalFrom, literalTo, spans, fix };
}

function stringFinding(state: EditorState, node: SyntaxNode): SingleQuotedDocstringFinding | null {
  const parsed = parseLiteral(state.sliceDoc(node.from, node.to));
  if (!parsed) return null;
  const openFrom = node.from + parsed.prefix.length;
  return findingOf(node.from, node.to, parsed.prefix, parsed.quote, parsed.triple, parsed.body, [
    { from: openFrom, to: openFrom + parsed.openLen },
    { from: node.to - parsed.closeLen, to: node.to },
  ]);
}

/**
 * An implicitly concatenated docstring (`'a' 'b'`) converts only when every part is a String with
 * the same prefix and quote style; its parts' bodies are joined into one literal. Comments or
 * other nodes between the parts, mixed styles and non-String children are left alone.
 */
function continuedFinding(state: EditorState, node: SyntaxNode): SingleQuotedDocstringFinding | null {
  const parts: { from: number; to: number; parsed: ParsedLiteral }[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== "String") return null;
    const parsed = parseLiteral(state.sliceDoc(child.from, child.to));
    if (!parsed) return null;
    parts.push({ from: child.from, to: child.to, parsed });
  }
  const first = parts[0];
  if (!first) return null;
  const { prefix, quote, triple } = first.parsed;
  if (parts.some((p) => p.parsed.prefix !== prefix || p.parsed.quote !== quote || p.parsed.triple !== triple))
    return null;
  const last = parts[parts.length - 1]!;
  const body = parts.map((p) => p.parsed.body).join("");
  return findingOf(node.from, node.to, prefix, quote, triple, body, [
    { from: first.from + prefix.length, to: first.from + prefix.length + first.parsed.openLen },
    { from: last.to - last.parsed.closeLen, to: last.to },
  ]);
}

function hasError(node: SyntaxNode): boolean {
  if (node.type.isError) return true;
  for (let child = node.firstChild; child; child = child.nextSibling) if (hasError(child)) return true;
  return false;
}

/**
 * The `String` and `ContinuedString` nodes of `tree`. Reuses the shared node index when an earlier
 * inspection already built it; otherwise walks the tree once without building the full index.
 */
function stringCandidates(tree: Tree): { continued: readonly SyntaxNode[]; strings: readonly SyntaxNode[] } {
  const continued = indexedNodes(tree, "ContinuedString");
  const strings = indexedNodes(tree, "String");
  if (continued && strings) return { continued, strings };
  const continuedList: SyntaxNode[] = [];
  const stringList: SyntaxNode[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name === "ContinuedString") {
        continuedList.push(ref.node);
        return false;
      }
      if (ref.name === "String") stringList.push(ref.node);
      return true;
    },
  });
  return { continued: continuedList, strings: stringList };
}

/** Every non-triple-double-quoted docstring of `state`, in source order. */
export function singleQuotedDocstringFindings(state: EditorState, tree?: Tree): SingleQuotedDocstringFinding[] {
  if (state.doc.length > MAX_LENGTH) return [];
  tree ??= ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const out: SingleQuotedDocstringFinding[] = [];
  const hasContinuedAncestor = (node: SyntaxNode): boolean => {
    for (let parent = node.parent; parent; parent = parent.parent) if (parent.name === "ContinuedString") return true;
    return false;
  };
  const consider = (node: SyntaxNode, continued: boolean) => {
    // isDocstring only accepts a literal whose parent chain (through parentheses) is an
    // ExpressionStatement, so reject everything else before hasError/isDocstring.
    let statement = node.parent;
    while (statement?.name === "ParenthesizedExpression") statement = statement.parent;
    if (statement?.name !== "ExpressionStatement") return;
    if (hasError(node) || !isDocstring(state, node)) return;
    const finding = continued ? continuedFinding(state, node) : stringFinding(state, node);
    if (finding) out.push(finding);
  };
  const { continued, strings } = stringCandidates(tree);
  for (const node of continued) if (!hasContinuedAncestor(node)) consider(node, true);
  for (const node of strings) if (!hasContinuedAncestor(node)) consider(node, false);
  return out.sort((a, b) => a.literalFrom - b.literalFrom);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides) =>
  profile[PYTHON_SINGLE_QUOTED_DOCSTRING_INSPECTION]?.enabled ??
  enabledByDefault(PYTHON_SINGLE_QUOTED_DOCSTRING_INSPECTION);

/** Reports single-quoted docstrings of Python documents and offers to convert them. */
export function pythonSingleQuotedDocstringExtension(ctx: EditorDocContext): Extension {
  return pythonSyntaxExtensions(ctx, [pythonSingleQuotedDocstringInspection]);
}

export const pythonSingleQuotedDocstringInspection = pythonSyntaxInspection<SingleQuotedDocstringFinding>({
  producer: PYTHON_SINGLE_QUOTED_DOCSTRING_PRODUCER,
  debugName: "pythonSingleQuotedDocstring",
  isOn,
  maxLength: MAX_LENGTH,
  find: (state, tree) => singleQuotedDocstringFindings(state, tree),
  report: (doc: Text, findings: readonly SingleQuotedDocstringFinding[], facts: PythonFacts) => {
    const diagnostics: Diagnostic[] = [];
    const visible: SingleQuotedDocstringFinding[] = [];
    for (const finding of findings) {
      let kept = false;
      for (const span of finding.spans) {
        const diagnostic: Diagnostic = {
          range: offsetsToRange(doc, span.from, span.to),
          severity: "info",
          message: tx`Triple double-quoted strings should be used for docstrings.`,
          source: "Python",
          code: PYTHON_SINGLE_QUOTED_DOCSTRING_INSPECTION,
        };
        if (isSuppressed(diagnostic, facts.suppressions)) continue;
        diagnostics.push(diagnostic);
        kept = true;
      }
      if (kept) visible.push(finding);
    }
    return { diagnostics, findings: visible };
  },
  controls: (ctx) => {
    const reports = (doc: Text, pos: number) =>
      inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_SINGLE_QUOTED_DOCSTRING_INSPECTION);

    const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
      if (view.state.readOnly) return [];
      const current = latestSyntaxFindings<SingleQuotedDocstringFinding>(view, PYTHON_SINGLE_QUOTED_DOCSTRING_PRODUCER);
      if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
      const out: ContributedIntention[] = [];
      for (const finding of current.findings) {
        if (finding.fix === null) continue;
        const span = finding.spans.find((s) => from <= s.to && to >= s.from);
        if (!span) continue;
        const pos = Math.max(span.from, Math.min(span.to, from));
        if (!reports(current.doc, pos)) continue;
        out.push({
          id: `python.convertDocstring:${finding.literalFrom}`,
          label: tx`Convert docstring to the triple double-quoted string form`,
          quickFix: true,
          run: () => {
            if (view.state.readOnly || view.state.doc !== current.doc) return;
            const now = inspectionProfile();
            if (!isOn(now)) return;
            const still = singleQuotedDocstringFindings(view.state).find(
              (f) => f.literalFrom === finding.literalFrom && f.literalTo === finding.literalTo && f.fix !== null,
            );
            if (!still || !reports(view.state.doc, still.spans[0]!.from)) return;
            view.dispatch({
              changes: { from: still.literalFrom, to: still.literalTo, insert: still.fix! },
              userEvent: "input",
            });
          },
        });
      }
      return out;
    };

    return [
      inspectionControlProviders.of((view, id) =>
        suppressControls(view, id, latestSyntaxFacts(view, PYTHON_SINGLE_QUOTED_DOCSTRING_PRODUCER)),
      ),
      quickFixProviders.of((view, from, to) => fixes(view, from, to)),
      intentionProviders.of((view) => {
        const { head } = view.state.selection.main;
        return fixes(view, head, head);
      }),
    ];
  },
});
