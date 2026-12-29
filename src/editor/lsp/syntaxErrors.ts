/** Python owns syntax locally. Other languages use the built-in parser when no server checks them. */
import type { Extension, Text } from "@codemirror/state";
import { type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { Diagnostic, ServerStatus, SyntaxError } from "@/bindings";
import { type EditorDocContext, mirroredChange, whenSynced } from "@/editor/api";
import { structure } from "@/editor/structure";
import { tx } from "@/platform/i18n";
import { SYNTAX_ERRORS_PRODUCER } from "@/platform/inspections";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { openPythonCheck } from "@/platform/pythonDiagnostics";
import { useProject } from "@/platform/project";
import { setFileDiagnostics } from "./diagnostics";
import { docOf } from "./lsp";
import { rangeToOffsets } from "./positions";

const INSPECT_DELAY = 500;
/**
 * Dialects the grammar doesn't follow: the database support checks SQL, and Django, Jinja, Go and
 * Razor templates borrow the HTML grammar, which reads `{% if a > b %}` or `@if (a > b) { … }` as
 * broken markup. The Objective-C grammar misreads Apple's macros (`NS_ASSUME_NONNULL_BEGIN`, `typedef
 * NS_ENUM(...)`) and, for Objective-C++, all C++.
 */
const SKIPPED = new Set([
  "sql",
  "plaintext",
  "django-html",
  "jinja-html",
  "gohtml",
  "razor",
  "helm-template",
  "objective-c",
  "objective-cpp",
]);
const RUNNING: ReadonlySet<ServerStatus> = new Set<ServerStatus>(["starting", "ready", "busy"]);

let checked: Promise<ReadonlySet<string>> | null = null;
const checks = new Map<string, ReturnType<typeof createCheck>>();
let offEvents: (() => void) | null = null;

/** Languages a running language server checks (cached until a server changes). */
function checkedLanguages(): Promise<ReadonlySet<string>> {
  checked ??= call(commands.lspServers()).then(
    (servers) => new Set(servers.filter((s) => RUNNING.has(s.status)).flatMap((s) => s.languages)),
    () => new Set<string>(),
  );
  if (!offEvents) {
    const changed = () => {
      checked = null;
      for (const check of checks.values()) check.serversChanged?.();
    };
    const off = [
      onIdeEvent("languageServer", changed),
      onIdeEvent("languageServerRemoved", changed),
      onIdeEvent("fileTrustChanged", changed),
      useProject.subscribe((state, previous) => {
        if (state.project?.root !== previous.project?.root) changed();
      }),
    ];
    offEvents = () => off.forEach((f) => f());
  }
  return checked;
}

function syntaxErrorDiagnostic(e: SyntaxError, python: boolean): Diagnostic {
  const expected = e.expected;
  return {
    range: e.range,
    severity: "error",
    message: python
      ? tx(e.message)
      : e.kind === "missing" && expected
        ? tx`'${expected}' expected`
        : tx("Unexpected token"),
    source: tx("Syntax"),
    code: null,
  };
}

const DIRECTIVE_NODES = new Set(["Tag", "OpenTag", "MidTag", "EndTag", "StrayEndTag", "RawTag"]);

async function withoutFreeMarkerErrors(doc: Text, errors: SyntaxError[]): Promise<SyntaxError[]> {
  if (!errors.length) return errors;
  const text = doc.toString();
  if (!text.includes("<#") && !text.includes("</#")) return errors;
  const [{ parser }, { DIRECTIVES }] = await Promise.all([
    import("@/editor/core/cm/freemarker/parser"),
    import("@/editor/core/cm/freemarker/tokens"),
  ]);
  const directives: Array<{ from: number; to: number }> = [];
  parser.parse(text).iterate({
    enter({ name, node, from, to }) {
      if (!DIRECTIVE_NODES.has(name) || text.charAt(from) !== "<") return;
      const end = node.lastChild;
      const directive = node.getChild("DirectiveName");
      if (
        end &&
        end.from < end.to &&
        (end.name === "TagEnd" || end.name === "SelfCloseEnd") &&
        directive &&
        DIRECTIVES.includes(text.slice(directive.from, directive.to))
      ) {
        const previous = directives.at(-1);
        // The HTML parser can report consecutive directives as one unexpected token.
        if (previous && !text.slice(previous.to, from).trim()) previous.to = to;
        else directives.push({ from, to });
      }
      return false;
    },
  });
  return errors.filter((error) => {
    const { from, to } = rangeToOffsets(doc, error.range);
    return !directives.some((directive) => directive.from <= from && to <= directive.to);
  });
}

function createCheck(doc: EditorDocContext) {
  const views = new Set<EditorView>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const python = doc.language === "python" ? openPythonCheck(doc.path) : null;
  let request: AbortController | undefined;
  const run = async () => {
    const view = views.values().next().value;
    if (!view) return;
    const { signal } = (request = new AbortController());
    try {
      if (!python && (await checkedLanguages()).has(doc.language)) {
        if (!signal.aborted) setFileDiagnostics(doc.path, SYNTAX_ERRORS_PRODUCER, []);
        return;
      }
      if (signal.aborted) return;
      await whenSynced(view);
      if (signal.aborted) return;
      const text = view.state.doc;
      const { errors } = await structure.syntaxErrors(doc.doc, { signal });
      const visible = doc.language === "html" ? await withoutFreeMarkerErrors(text, errors) : errors;
      if (signal.aborted) return;
      setFileDiagnostics(
        doc.path,
        SYNTAX_ERRORS_PRODUCER,
        visible.map((e) => syntaxErrorDiagnostic(e, !!python)),
      );
      python?.finish();
    } catch (e) {
      if (signal.aborted) return;
      if (python) {
        setFileDiagnostics(doc.path, SYNTAX_ERRORS_PRODUCER, []);
        python.finish();
      }
      console.debug("[syntax errors]", e);
    }
  };
  const schedule = () => {
    request?.abort();
    clearTimeout(timer);
    timer = setTimeout(() => void run(), INSPECT_DELAY);
  };
  if (python) timer = setTimeout(() => void run(), 0);
  else schedule();
  return {
    views,
    serversChanged: python ? null : schedule,
    update(u: ViewUpdate) {
      if (!u.docChanged) return;
      // A split mirrors the text with its own caret. Only the original edit identifies the typing line.
      if (python && !u.transactions.some((tr) => tr.annotation(mirroredChange))) {
        const { doc, selection } = u.state;
        const head = selection.main.head;
        let first = doc.lineAt(head).number;
        // EOF can sit on the empty line after the statement being completed.
        let last = first === doc.lines - 1 && !doc.line(doc.lines).length ? doc.lines : first;
        u.changes.iterChangedRanges((oldFrom, oldTo, from, to) => {
          if (head < from || head > to) return;
          first = doc.lineAt(from).number;
          // Include errors anchored at the old EOF, even on an empty last line.
          if (oldTo > oldFrom) last = Math.max(last, u.startState.doc.lineAt(oldTo).number);
        });
        python.edit(first - 1, last - 1);
      }
      schedule();
    },
    close() {
      clearTimeout(timer);
      request?.abort();
      python?.close();
      setFileDiagnostics(doc.path, SYNTAX_ERRORS_PRODUCER, []);
    },
  };
}

/** Split views share the document, its sync queue and one debounced syntax check. */
export function syntaxErrorsExtension(): Extension {
  return ViewPlugin.define((view: EditorView) => {
    const doc = docOf(view);
    if (!doc || doc.virtual || SKIPPED.has(doc.language) || !isTauri()) return {};
    // Save As, reconnect and language changes rebuild the panes one at a time.
    const key = `${doc.doc}:${doc.language}:${doc.path}`;
    const check = checks.get(key) ?? createCheck(doc);
    checks.set(key, check);
    check.views.add(view);
    return {
      update: check.update,
      destroy() {
        check.views.delete(view);
        if (check.views.size) return;
        checks.delete(key);
        check.close();
        if (!checks.size) {
          offEvents?.();
          offEvents = null;
          checked = null;
        }
      },
    };
  });
}
