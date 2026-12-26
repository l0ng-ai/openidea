/**
 * PyCharm's "Incorrect docstring": function docstrings whose parameter entries do not match the
 * function's plain named parameters. Syntax only: reStructuredText, Epytext, Google and NumPy
 * parameter entries are read from the docstring text, `self`/`cls` as the first parameter is
 * skipped, and Alt+Enter adds a missing entry or removes an unexpected one where safe.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import {
  inspectionControlProviders,
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { holdFileDiagnostics, inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { lspRequest } from "@/editor/lsp/lsp";
import { stringExpression } from "@/editor/lsp/semantic/python/docstring";
import { tx } from "@/platform/i18n";
import {
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  PYTHON_INCORRECT_DOCSTRING_INSPECTION,
  PYTHON_INCORRECT_DOCSTRING_PRODUCER,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import { commands, isCancelled, isTauri, type Diagnostic } from "@/platform/ipc";
import { isSuppressed, suppressControls, type FactsOf } from "./pythonSuppression";

const DEBOUNCE_MS = 400;
const PYTHON_SOURCE = "Python";

export type DocstringFormat = "rest" | "epytext" | "google" | "numpy";

export interface IncorrectDocstringFix {
  from: number;
  to: number;
  insert: string;
}

export interface IncorrectDocstringFinding {
  kind: "missing" | "unexpected";
  name: string;
  /** Diagnostic range: the parameter in the signature for a missing parameter, the name in the entry for an unexpected one. */
  from: number;
  to: number;
  /** The edit that fixes the finding, or null when the format has no safe fix for it. */
  fix: IncorrectDocstringFix | null;
}

function hasError(node: SyntaxNode): boolean {
  let error = node.type.isError;
  if (!error)
    node.cursor().iterate((n) => {
      if (n.type.isError) {
        error = true;
        return false;
      }
      return true;
    });
  return error;
}

/** The first statement in a function body, with the colon and leading comments skipped. */
function firstBodyStatement(body: SyntaxNode): SyntaxNode | null {
  for (let node = body.firstChild; node; node = node.nextSibling) {
    if (node.name === ":" || node.name === "Comment") continue;
    return node;
  }
  return null;
}

/** An error anywhere in the function's header (name, type parameters, parameters and return type). */
function signatureHasError(fn: SyntaxNode): boolean {
  for (let child = fn.firstChild; child; child = child.nextSibling) {
    if (child.name === "Body" || child.name === "Comment") continue;
    if (hasError(child)) return true;
  }
  return false;
}

interface FunctionParam {
  name: string;
  from: number;
  to: number;
}

/**
 * Plain named parameters of a function, in order: the first `VariableName` of each parameter
 * slot, without `*args`/`**kwargs`, default-value names and annotation internals. The first
 * parameter is skipped when it is named `self` or `cls`.
 */
function namedParameters(fn: SyntaxNode, doc: Text): FunctionParam[] | null {
  const list = fn.getChild("ParamList");
  if (!list) return null;
  const all: { param: FunctionParam; starred: boolean }[] = [];
  let start = true;
  let starred = false;
  for (let child = list.firstChild; child; child = child.nextSibling) {
    if (child.name === ",") {
      start = true;
      starred = false;
      continue;
    }
    if (!start) continue;
    if (child.name === "*" || child.name === "**") {
      starred = true;
      continue;
    }
    if (child.name !== "VariableName") continue;
    all.push({
      param: { name: doc.sliceString(child.from, child.to), from: child.from, to: child.to },
      starred,
    });
    start = false;
  }
  const first = all[0];
  const skipFirst = first !== undefined && (first.param.name === "self" || first.param.name === "cls");
  return all
    .map((entry, index) => ({ ...entry, index }))
    .filter((entry) => !entry.starred && !(entry.index === 0 && skipFirst))
    .map((entry) => entry.param);
}

/** Every parameter name, those of `*args`, `**kwargs` and `self` too, and whether there is a `**` one. */
function declaredNames(fn: SyntaxNode, doc: Text): { names: Set<string>; takesKeywords: boolean } {
  const names = new Set<string>();
  let takesKeywords = false;
  let start = true;
  for (let child = fn.getChild("ParamList")?.firstChild; child; child = child.nextSibling) {
    if (child.name === ",") start = true;
    else if (child.name === "**") takesKeywords = true;
    else if (start && child.name === "VariableName") {
      names.add(doc.sliceString(child.from, child.to));
      start = false;
    }
  }
  return { names, takesKeywords };
}

interface DocLine {
  /** Line text without its line break. */
  text: string;
  from: number;
  to: number;
  /** Just past the line break, or null for the last line of the docstring. */
  breakEnd: number | null;
}

interface ParsedDocstring {
  /** Whether the literal uses triple quotes, so a new line can be inserted into it. */
  triple: boolean;
  lines: DocLine[];
}

function scanDocLines(content: string, base: number): DocLine[] {
  const lines: DocLine[] = [];
  let pos = 0;
  for (;;) {
    const nl = content.indexOf("\n", pos);
    const end = nl === -1 ? content.length : nl;
    const raw = content.slice(pos, end);
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const from = base + pos;
    const to = from + text.length;
    lines.push({ text, from, to, breakEnd: nl === -1 ? null : base + nl + 1 });
    if (nl === -1) return lines;
    pos = nl + 1;
  }
}

/** The content of a single string literal docstring, with its source positions. */
function parseDocstring(doc: Text, node: SyntaxNode): ParsedDocstring | null {
  if (node.name !== "String") return null;
  const literal = doc.sliceString(node.from, node.to);
  const prefix = /^[A-Za-z]*/.exec(literal)![0];
  const rest = literal.slice(prefix.length);
  const quote = rest.startsWith('"""') || rest.startsWith("'''") ? rest.slice(0, 3) : rest.slice(0, 1);
  if (quote !== '"""' && quote !== "'''" && quote !== '"' && quote !== "'") return null;
  if (rest.length < quote.length * 2 || !rest.endsWith(quote)) return null;
  const content = rest.slice(quote.length, rest.length - quote.length);
  const contentFrom = node.from + prefix.length + quote.length;
  return { triple: quote.length === 3, lines: scanDocLines(content, contentFrom) };
}

interface DocEntry {
  name: string;
  nameFrom: number;
  nameTo: number;
  format: DocstringFormat;
  /** First line of the entry, including its indentation. */
  lineFrom: number;
  /** End of the entry's first line text, before its line break. */
  lineTo: number;
  /** End of the entry's last line (continuation lines included), before its line break. */
  blockEnd: number;
  /** Just past the line break that ends the entry block, or null when none follows. */
  blockBreakEnd: number | null;
  /** Leading whitespace of the entry's first line. */
  indent: string;
  /** Documents a keyword argument, which `**kwargs` may take without naming it. */
  keyword?: boolean;
}

interface DocEntries {
  entries: DocEntry[];
  /** A line in the place of an entry could not be read, so a parameter may be documented there. */
  unread: boolean;
}

const leadingIndent = (text: string) => /^[ \t]*/.exec(text)![0];
const indentLength = (text: string) => leadingIndent(text).length;

function lineEntry(line: DocLine, name: string, nameFrom: number, format: DocstringFormat): DocEntry {
  return {
    name,
    nameFrom,
    nameTo: nameFrom + name.length,
    format,
    lineFrom: line.from,
    lineTo: line.to,
    blockEnd: line.to,
    blockBreakEnd: line.breakEnd,
    indent: leadingIndent(line.text),
  };
}

/** reST `:param x:` and `:param int x:` tags, also `:parameter`, `:arg`, `:argument`, `:key` and `:keyword`. */
const REST_PARAM = /^([ \t]*):(param|parameter|arg|argument|key|keyword)([ \t]+(?:[^:]*[^:\w])?)([A-Za-z_]\w*)[ \t]*:/;
/** Epytext `@param x:` tags. */
const EPYTEXT_PARAM = /^([ \t]*)@(param)([ \t]+)([A-Za-z_]\w*)[ \t]*:/;

function taggedEntries(lines: DocLine[], format: "rest" | "epytext"): DocEntry[] {
  const out: DocEntry[] = [];
  const pattern = format === "rest" ? REST_PARAM : EPYTEXT_PARAM;
  for (const line of lines) {
    const match = pattern.exec(line.text);
    if (!match) continue;
    const name = match[4]!;
    const nameFrom = line.from + match[1]!.length + 1 + match[2]!.length + match[3]!.length;
    out.push({ ...lineEntry(line, name, nameFrom, format), keyword: match[2]!.startsWith("key") });
  }
  return out;
}

const GOOGLE_KEYWORD_SECTIONS = new Set(["keyword args", "keyword arguments"]);
const GOOGLE_PARAM_SECTIONS = new Set([
  "args",
  "arguments",
  "parameters",
  "params",
  "other parameters",
  ...GOOGLE_KEYWORD_SECTIONS,
]);
const GOOGLE_SECTIONS = new Set([
  ...GOOGLE_PARAM_SECTIONS,
  "returns",
  "yields",
  "receives",
  "raises",
  "exceptions",
  "warns",
  "warnings",
  "examples",
  "example",
  "notes",
  "note",
  "see also",
]);
const GOOGLE_HEADER = /^([ \t]*)([A-Za-z][\w ]*?):[ \t]*$/;

function googleEntryName(lineText: string, indent: number): string | null {
  const content = lineText.slice(indent);
  const colon = content.indexOf(":");
  if (colon < 1 || (colon + 1 < content.length && !/\s/.test(content[colon + 1]!))) return null;
  const head = content.slice(0, colon).trimEnd();
  const paren = head.indexOf("(");
  const name = (paren < 0 ? head : head.slice(0, paren)).trim();
  return /^[A-Za-z_]\w*$/.test(name) ? name : null;
}

/** `*args` and `**kwargs`, whose entries are not checked. */
const STARRED_ENTRY = /^\s*\\?\*/;

function googleEntries(lines: DocLine[]): DocEntries {
  const out: DocEntry[] = [];
  let unread = false;
  let section: {
    headerIndent: number;
    entryIndent: number | null;
    lastEntry: DocEntry | null;
    keyword: boolean;
  } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const header = GOOGLE_HEADER.exec(line.text);
    let next = i + 1;
    if (header) while (next < lines.length && !lines[next]!.text.trim()) next++;
    const following = lines[next]?.text ?? "";
    if (header) {
      const headerIndent = header[1]!.length;
      const name = header[2]!.trim().toLowerCase();
      if (GOOGLE_SECTIONS.has(name) && next < lines.length && indentLength(following) > headerIndent) {
        section = GOOGLE_PARAM_SECTIONS.has(name)
          ? { headerIndent, entryIndent: null, lastEntry: null, keyword: GOOGLE_KEYWORD_SECTIONS.has(name) }
          : null;
        continue;
      }
    }
    if (!section) continue;
    if (!line.text.trim()) continue;
    const indent = indentLength(line.text);
    if (indent <= section.headerIndent) {
      section = null;
      continue;
    }
    const entryIndent = section.entryIndent ?? indent;
    section.entryIndent = entryIndent;
    if (indent === entryIndent) {
      const name = googleEntryName(line.text, indent);
      if (!name) {
        unread ||= !STARRED_ENTRY.test(line.text);
        section.lastEntry = null;
        continue;
      }
      const entry: DocEntry = {
        name,
        nameFrom: line.from + indent,
        nameTo: line.from + indent + name.length,
        format: "google",
        lineFrom: line.from,
        lineTo: line.to,
        blockEnd: line.to,
        blockBreakEnd: line.breakEnd,
        indent: line.text.slice(0, indent),
        keyword: section.keyword,
      };
      out.push(entry);
      section.lastEntry = entry;
    } else if (indent > entryIndent && section.lastEntry) {
      section.lastEntry.blockEnd = line.to;
      section.lastEntry.blockBreakEnd = line.breakEnd;
    }
  }
  return { entries: out, unread };
}

const NUMPY_PARAM_SECTIONS = new Set(["parameters", "other parameters"]);
const NUMPY_SECTIONS = new Set([
  ...NUMPY_PARAM_SECTIONS,
  "attributes",
  "returns",
  "yields",
  "receives",
  "raises",
  "warns",
  "notes",
  "see also",
  "examples",
  "warnings",
]);
const NUMPY_HEADER = /^([ \t]*)([A-Za-z][\w ]*)[ \t]*$/;
const NUMPY_UNDERLINE = /^[ \t]*-{3,}[ \t]*$/;

function numpyEntryName(lineText: string, indent: number): string | null {
  const content = lineText.slice(indent);
  const colon = content.indexOf(":");
  let name: string;
  if (colon === -1) {
    // A bare name is accepted too: that is the line the add fix writes.
    name = content.trimEnd();
  } else {
    if (colon < 1 || (colon + 1 < content.length && !/\s/.test(content[colon + 1]!))) return null;
    name = content.slice(0, colon).trim();
  }
  return /^[A-Za-z_]\w*$/.test(name) ? name : null;
}

function numpyEntries(lines: DocLine[]): DocEntries {
  const out: DocEntry[] = [];
  let unread = false;
  let section: { headerIndent: number; entryIndent: number | null; lastEntry: DocEntry | null } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const header = NUMPY_HEADER.exec(line.text);
    const headerName = header ? header[2]!.trim().toLowerCase() : "";
    if (header && NUMPY_SECTIONS.has(headerName) && NUMPY_UNDERLINE.test(lines[i + 1]?.text ?? "")) {
      section = NUMPY_PARAM_SECTIONS.has(headerName)
        ? { headerIndent: header[1]!.length, entryIndent: null, lastEntry: null }
        : null;
      i++;
      continue;
    }
    if (!section) continue;
    if (!line.text.trim()) continue;
    const indent = indentLength(line.text);
    if (indent < section.headerIndent) {
      section = null;
      continue;
    }
    const entryIndent = section.entryIndent ?? indent;
    section.entryIndent = entryIndent;
    if (indent === entryIndent) {
      const name = numpyEntryName(line.text, indent);
      if (!name) {
        unread ||= !STARRED_ENTRY.test(line.text);
        section.lastEntry = null;
        continue;
      }
      const entry: DocEntry = {
        name,
        nameFrom: line.from + indent,
        nameTo: line.from + indent + name.length,
        format: "numpy",
        lineFrom: line.from,
        lineTo: line.to,
        blockEnd: line.to,
        blockBreakEnd: line.breakEnd,
        indent: line.text.slice(0, indent),
      };
      out.push(entry);
      section.lastEntry = entry;
    } else if (indent > entryIndent && section.lastEntry) {
      section.lastEntry.blockEnd = line.to;
      section.lastEntry.blockBreakEnd = line.breakEnd;
    }
  }
  return { entries: out, unread };
}

/** Parameter entries of every supported format in `lines`, in source order. */
function docEntries(lines: DocLine[]): DocEntries {
  const google = googleEntries(lines);
  const numpy = numpyEntries(lines);
  const entries = [
    ...taggedEntries(lines, "rest"),
    ...taggedEntries(lines, "epytext"),
    ...google.entries,
    ...numpy.entries,
  ].sort((a, b) => a.nameFrom - b.nameFrom);
  return { entries, unread: google.unread || numpy.unread };
}

/**
 * The format new entries are written in. A docstring that mixes formats keeps the first one
 * found, in the order reStructuredText, Epytext, Google, NumPy.
 */
function activeFormat(entries: DocEntry[]): DocstringFormat | null {
  for (const format of ["rest", "epytext", "google", "numpy"] as const)
    if (entries.some((entry) => entry.format === format)) return format;
  return null;
}

function lastEntryOfFormat(entries: DocEntry[], format: DocstringFormat): DocEntry | null {
  let last: DocEntry | null = null;
  for (const entry of entries) if (entry.format === format) last = entry;
  return last;
}

function addFix(entries: DocEntry[], name: string, lineBreak: string, triple: boolean): IncorrectDocstringFix | null {
  // A new line cannot go into a single-quoted string literal.
  if (!triple) return null;
  const format = activeFormat(entries);
  if (!format) return null;
  const last = lastEntryOfFormat(entries, format);
  if (!last) return null;
  const tag =
    format === "rest"
      ? `:param ${name}:`
      : format === "epytext"
        ? `@param ${name}:`
        : format === "google"
          ? `${name}:`
          : name;
  return { from: last.blockEnd, to: last.blockEnd, insert: `${lineBreak}${last.indent}${tag}` };
}

function removeFix(entries: DocEntry[], entry: DocEntry): IncorrectDocstringFix | null {
  // Removing one of several entries with the same name would be ambiguous.
  if (entries.filter((other) => other.name === entry.name).length !== 1) return null;
  const to = entry.blockBreakEnd ?? entry.blockEnd;
  if (to <= entry.lineFrom) return null;
  return { from: entry.lineFrom, to, insert: "" };
}

function functionFindings(fn: SyntaxNode, doc: Text, lineBreak: string): IncorrectDocstringFinding[] {
  const body = fn.getChild("Body");
  if (!body || signatureHasError(fn)) return [];
  const statement = firstBodyStatement(body);
  if (!statement || statement.name !== "ExpressionStatement") return [];
  const expr = statement.firstChild;
  if (!expr || expr.name === "Comment" || !stringExpression(expr, doc)) return [];
  if (hasError(statement)) return [];
  const params = namedParameters(fn, doc);
  if (!params) return [];
  const parsed = parseDocstring(doc, expr);
  if (!parsed) return [];
  const { entries, unread } = docEntries(parsed.lines);
  if (!entries.length) return [];
  const { names: paramNames, takesKeywords } = declaredNames(fn, doc);
  const documented = new Set(entries.map((entry) => entry.name));
  const out: IncorrectDocstringFinding[] = [];
  for (const param of params) {
    if (unread || documented.has(param.name)) continue;
    out.push({
      kind: "missing",
      name: param.name,
      from: param.from,
      to: param.to,
      fix: addFix(entries, param.name, lineBreak, parsed.triple),
    });
  }
  for (const entry of entries) {
    if (paramNames.has(entry.name) || (entry.keyword && takesKeywords)) continue;
    out.push({
      kind: "unexpected",
      name: entry.name,
      from: entry.nameFrom,
      to: entry.nameTo,
      fix: removeFix(entries, entry),
    });
  }
  return out;
}

/** Parameters missing from or unexpectedly present in the structured docstrings of `state`. */
export function incorrectDocstringFindings(state: EditorState): IncorrectDocstringFinding[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const lineBreak = state.lineBreak;
  const out: IncorrectDocstringFinding[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name !== "FunctionDefinition") return;
      out.push(...functionFindings(ref.node, doc, lineBreak));
    },
  });
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_INCORRECT_DOCSTRING_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_INCORRECT_DOCSTRING_INSPECTION);

interface LatestFindings {
  doc: Text;
  findings: IncorrectDocstringFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();
const latestFacts = new WeakMap<EditorView, FactsOf>();

/** Reports incorrect function docstrings in Python documents and fixes them from `Alt+Enter`. */
export function pythonIncorrectDocstringExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "python" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    if (!isTauri()) return {};
    const release = holdFileDiagnostics(ctx.path, PYTHON_INCORRECT_DOCSTRING_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      latestFacts.delete(view);
      setFileDiagnostics(ctx.path, PYTHON_INCORRECT_DOCSTRING_PRODUCER, []);
    };

    const run = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile)) {
        clear();
        return;
      }
      const findings = incorrectDocstringFindings(view.state);
      if (!findings.length) {
        clear();
        return;
      }
      try {
        const facts = await lspRequest(() => commands.docPythonFacts(ctx.doc));
        if (destroyed || current !== generation || view.state.doc !== doc) return;
        const now = inspectionProfile();
        if (!isOn(now)) {
          clear();
          return;
        }
        const diagnostics: Diagnostic[] = [];
        const visible: IncorrectDocstringFinding[] = [];
        for (const finding of findings) {
          const diagnostic: Diagnostic = {
            range: offsetsToRange(doc, finding.from, finding.to),
            severity: "info",
            message:
              finding.kind === "missing"
                ? tx`Missing parameter ${finding.name} in docstring`
                : tx`Unexpected parameter ${finding.name} in docstring`,
            source: PYTHON_SOURCE,
            code: PYTHON_INCORRECT_DOCSTRING_INSPECTION,
          };
          if (isSuppressed(diagnostic, facts.suppressions)) continue;
          diagnostics.push(diagnostic);
          visible.push(finding);
        }
        latestFindings.set(view, { doc, findings: visible });
        latestFacts.set(view, { facts, doc });
        setFileDiagnostics(ctx.path, PYTHON_INCORRECT_DOCSTRING_PRODUCER, [
          ...applyProfile(now, PYTHON_INCORRECT_DOCSTRING_PRODUCER, diagnostics),
        ]);
      } catch (e) {
        if (!destroyed && current === generation && !isCancelled(e)) console.debug("[pythonIncorrectDocstring]", e);
      }
    };

    const schedule = (delay = DEBOUNCE_MS) => {
      clearTimeout(timer);
      generation++;
      latestFindings.delete(view);
      latestFacts.delete(view);
      timer = setTimeout(() => void run(), delay);
    };

    const offProfile = subscribeInspectionProfile(() => schedule(0));
    void run();
    return {
      update: (update) => {
        if (update.docChanged) schedule();
      },
      destroy: () => {
        destroyed = true;
        generation++;
        clearTimeout(timer);
        offProfile();
        latestFindings.delete(view);
        latestFacts.delete(view);
        release();
      },
    };
  });

  const reports = (doc: Text, pos: number) =>
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_INCORRECT_DOCSTRING_INSPECTION);

  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    if (view.state.readOnly) return [];
    const current = latestFindings.get(view);
    if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
    const { doc } = current;
    const out: ContributedIntention[] = [];
    for (const finding of current.findings) {
      if (!finding.fix) continue;
      if (from > finding.to || to < finding.from) continue;
      const pos = Math.max(finding.from, Math.min(finding.to, from));
      if (!reports(doc, pos)) continue;
      const add = finding.kind === "missing";
      out.push({
        id: `python.incorrectDocstring:${add ? "add" : "remove"}:${finding.from}:${finding.to}`,
        label: add ? tx`Add docstring parameter '${finding.name}'` : tx`Remove docstring parameter '${finding.name}'`,
        quickFix: true,
        run: () => {
          // The document or profile may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          const now = inspectionProfile();
          if (!isOn(now)) return;
          const still = incorrectDocstringFindings(view.state).find(
            (f) => f.kind === finding.kind && f.name === finding.name && f.from === finding.from && f.to === finding.to,
          );
          if (!still?.fix || !reports(view.state.doc, still.from)) return;
          view.dispatch({
            changes: { from: still.fix.from, to: still.fix.to, insert: still.fix.insert },
            selection: { anchor: still.fix.from + still.fix.insert.length },
            userEvent: "input",
          });
        },
      });
    }
    return out;
  };

  return [
    plugin,
    inspectionControlProviders.of((view, id) => suppressControls(view, id, latestFacts.get(view))),
    quickFixProviders.of((view, from, to) => fixes(view, from, to)),
    intentionProviders.of((view) => {
      const { head } = view.state.selection.main;
      return fixes(view, head, head);
    }),
  ];
}
