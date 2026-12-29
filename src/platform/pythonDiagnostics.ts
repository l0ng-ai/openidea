import type { Diagnostic, IdeEvent } from "@/bindings";
import { tx } from "./i18n";
import { SYNTAX_ERRORS_PRODUCER } from "./inspections";
import { onIdeEvent } from "./ipc";
import { notifyEach } from "./listeners";

type Report = Extract<IdeEvent, { type: "diagnostics" }>;
type Sources = ReadonlyMap<string, readonly Diagnostic[]>;
type EditedLines = { from: number; to: number };
type Listener = (path: string, pending: readonly Report[], previous?: EditedLines | null) => void;
interface PythonCheck {
  editing: EditedLines | null;
  pending: Map<string, Report>;
}

const checks = new Map<string, PythonCheck>();
const listeners = new Set<Listener>();

function touches({ range: { start, end } }: Diagnostic, lines: EditedLines | null) {
  return (
    lines != null &&
    start.line <= lines.to &&
    (start.line >= lines.from || end.line > lines.from || (end.line === lines.from && end.col > 0))
  );
}

/** A partial statement can produce recovery errors far below the caret. Keep the
 * last stable batch mapped through edits and publish only the latest replacement at idle. */
export function onEditorDiagnostics(
  publish: (e: Report) => void,
  refresh: (path: string) => void,
  sources: (path: string) => Sources | undefined,
) {
  const off = onIdeEvent("diagnostics", (e) => {
    const check = checks.get(e.path);
    if (check?.editing && (checkers.has(e.source) || e.source === "ruff")) {
      check.pending.set(e.source, e);
    } else publish(e);
  });
  const changed: Listener = (path, pending, previous) => {
    pending.forEach(publish);
    // Mapping existing marks through an edit is enough unless a diagnostic is hidden or restored.
    if (previous !== undefined && !pending.length) {
      const editing = checks.get(path)?.editing ?? null;
      const lists = sources(path);
      if (
        !lists ||
        ![...lists.values()].some((items) => items.some((d) => touches(d, previous) || touches(d, editing)))
      )
        return;
    }
    refresh(path);
  };
  listeners.add(changed);
  return () => {
    off();
    listeners.delete(changed);
  };
}

export function discardPendingPythonDiagnostics(isRemoved: (path: string) => boolean) {
  for (const [path, check] of checks) {
    if (isRemoved(path)) check.pending.clear();
  }
}

export function openPythonCheck(path: string) {
  const check: PythonCheck = { editing: null, pending: new Map() };
  const changed = (previous?: EditedLines | null) => {
    // The last view can close before its idle check. Problems still needs the final report.
    const pending = [...check.pending.values()];
    check.pending.clear();
    notifyEach(listeners, (l) => l(path, pending, previous), "Python diagnostics");
  };
  checks.set(path, check);
  changed();
  return {
    edit(from: number, to = from) {
      // Ranges expire on edit, but a server may not repeat a clear.
      for (const [source, report] of check.pending) {
        if (report.items.length) check.pending.delete(source);
      }
      const previous = check.editing;
      // Keep the header hidden when Enter moves the caret into its suite.
      if (previous && from <= previous.to && to >= previous.from) {
        from = Math.min(from, previous.from);
        to = Math.max(to, previous.to);
        if (from === previous.from && to === previous.to) return;
      }
      check.editing = { from, to };
      changed(previous);
    },
    finish() {
      if (!check.editing) return;
      const previous = check.editing;
      check.editing = null;
      changed(previous);
    },
    close() {
      if (checks.get(path) !== check) return;
      checks.delete(path);
      changed();
    },
  };
}

const checkers = new Set(["ty", "pyrefly", "basedpyright", "pyright"]);

// Ruff classifies these compiler errors as lint rules. Keep its report if
// neither the local parser nor a checker has reported that location.
const compilerRules = new Set(["F404", "F406", "F407", "F622", "F701", "F702", "F704", "F706", "F707", "PLE1142"]);
const at = (d: Diagnostic) => `${d.range.start.line}:${d.range.start.col}`;
const syntaxKey = (d: Diagnostic) => `${at(d)}-${d.range.end.line}:${d.range.end.col} ${d.severity} ${d.message}`;

// Pyright leaves parser errors uncoded. Only match these at a local error.
const pyrightRecovery =
  /^(?:Expected |Unexpected (?:indent|unindent)|Unindent |Statements must be separated |".+" was not closed|"(?:break|continue|return)" can be used only within )/;

function parserReport(source: string, d: Diagnostic, local: Set<string>, errors: readonly Diagnostic[]): boolean {
  if (/\bPython \d+\.\d+/.test(d.message)) return false;
  if (source === "ty" && d.code === "missing-attribute" && d.message.endsWith("``"))
    return local.has(`${d.range.end.line}:${d.range.end.col}`);
  // pyrefly marks the class name instead of the parameter.
  if (source === "pyrefly" && d.code === "invalid-type-var")
    return (
      d.message.includes("without a default cannot follow type parameter") &&
      errors.some(
        (e) =>
          e.range.start.line === d.range.start.line &&
          e.message === tx("Non-default type parameter follows default type parameter"),
      )
    );
  if (!local.has(at(d))) return false;
  if (source === "pyrefly") return d.code === "parse-error";
  if (source === "basedpyright" || source === "pyright")
    return !d.code
      ? pyrightRecovery.test(d.message)
      : d.code === "reportGeneralTypeIssues" && d.message.includes("type parameter list");
  return d.code === "invalid-syntax";
}

/** The editor and Problems use the same projection after inspection settings.
 * A secondary report remains available when the preferred one is disabled or cleared. */
export function pythonDiagnostics(path: string, sources: Sources): Sources {
  const check = checks.get(path);
  const ruff = sources.get("ruff");
  if (!check && !ruff?.length) return sources;
  const errors = sources.get(SYNTAX_ERRORS_PRODUCER) ?? [];
  const local = new Set(errors.map(at));
  const syntax = new Set<string>();
  const compilerErrors = new Set(local);
  for (const source of checkers) {
    for (const d of sources.get(source) ?? []) {
      if (d.code === "invalid-syntax") {
        syntax.add(syntaxKey(d));
        compilerErrors.add(at(d));
      }
    }
  }
  const visible = new Map(sources);
  for (const [source, items] of sources) {
    if (source !== SYNTAX_ERRORS_PRODUCER && source !== "ruff" && !checkers.has(source)) continue;
    const kept = items.filter((d) => {
      if (check && touches(d, check.editing)) return false;
      if (local.size && parserReport(source, d, local, errors)) return false;
      if (source === "ruff") {
        if (d.code && compilerRules.has(d.code) && compilerErrors.has(at(d))) return false;
        if (d.code === "invalid-syntax") return !syntax.has(syntaxKey(d));
      }
      return true;
    });
    if (kept.length) visible.set(source, kept);
    else visible.delete(source);
  }
  return visible;
}
