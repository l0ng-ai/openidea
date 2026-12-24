/**
 * Syntax errors from the built-in parser (`structure.syntaxErrors`) as diagnostics, for files
 * no language server checks: none is configured for the language, or it is not installed,
 * stopped or crashed. A running server reports syntax errors itself, so none are added then.
 */
import type { Extension, Text } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import type { Diagnostic, ServerStatus, SyntaxError } from "@/bindings";
import { whenSynced } from "@/editor/api";
import { structure } from "@/editor/structure";
import { tx } from "@/platform/i18n";
import { SYNTAX_ERRORS_PRODUCER } from "@/platform/inspections";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { holdFileDiagnostics, setFileDiagnostics } from "./diagnostics";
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
const listeners = new Set<() => void>();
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
      for (const l of listeners) l();
    };
    const off = [onIdeEvent("languageServer", changed), onIdeEvent("languageServerRemoved", changed)];
    offEvents = () => off.forEach((f) => f());
  }
  return checked;
}

function syntaxErrorDiagnostic(e: SyntaxError): Diagnostic {
  const expected = e.expected;
  return {
    range: e.range,
    severity: "error",
    message: e.kind === "missing" && expected ? tx`'${expected}' expected` : tx("Unexpected token"),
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

/** Checks the file after edits (debounced) and when a language server starts or stops. */
export function syntaxErrorsExtension(): Extension {
  return ViewPlugin.define((view: EditorView) => {
    const doc = docOf(view);
    if (!doc || doc.virtual || SKIPPED.has(doc.language) || !isTauri()) return {};
    const release = holdFileDiagnostics(doc.path, SYNTAX_ERRORS_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let seq = 0;
    const run = async () => {
      const mine = ++seq;
      try {
        if ((await checkedLanguages()).has(doc.language)) {
          if (mine === seq) setFileDiagnostics(doc.path, SYNTAX_ERRORS_PRODUCER, []);
          return;
        }
        await whenSynced(view);
        const text = view.state.doc;
        const { errors } = await structure.syntaxErrors(doc.doc);
        const visible = doc.language === "html" ? await withoutFreeMarkerErrors(text, errors) : errors;
        if (mine !== seq) return;
        setFileDiagnostics(doc.path, SYNTAX_ERRORS_PRODUCER, visible.map(syntaxErrorDiagnostic));
      } catch (e) {
        console.debug("[syntax errors]", e);
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void run(), INSPECT_DELAY);
    };
    schedule();
    listeners.add(schedule);
    return {
      update: (u) => {
        if (u.docChanged) schedule();
      },
      destroy: () => {
        clearTimeout(timer);
        listeners.delete(schedule);
        seq++;
        release();
      },
    };
  });
}
