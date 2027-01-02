/**
 * IDEA's "Trailing spaces in property" inspection (`TrailingSpacesInProperty`): trailing
 * whitespace at the end of a `.properties` key or value, including escaped whitespace
 * (`\ `, `\t`, `\n`, `\r`, `\f` and `\uXXXX` of a whitespace character). It reads only the
 * document text, tokenising lines as JetBrains' Properties lexer does and scanning each key
 * and value node with its `PropertyImpl.trailingSpaces`.
 */
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import {
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { holdFileDiagnostics, inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import {
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  PROPERTIES_TRAILING_SPACES_INSPECTION,
  PROPERTIES_TRAILING_SPACES_PRODUCER,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic } from "@/platform/ipc";

const DEBOUNCE_MS = 300;
const PROPERTIES_SOURCE = "Properties";

export interface TrailingSpacesFinding {
  from: number;
  to: number;
}

/** Java's Character.isWhitespace for one UTF-16 code unit. */
function isJavaWhitespaceCode(code: number): boolean {
  if (code < 0x80) return code === 0x20 || (code >= 0x09 && code <= 0x0d) || (code >= 0x1c && code <= 0x1f);
  if (code === 0xa0 || code === 0x2007 || code === 0x202f) return false;
  return /[\p{Zs}\p{Zl}\p{Zp}]/u.test(String.fromCharCode(code));
}

const isJavaWhitespace = (char: string): boolean => isJavaWhitespaceCode(char.charCodeAt(0));

/** The offset range of the trailing whitespace run in `text`, or null (PropertyImpl.trailingSpaces). */
function trailingSpaces(text: string): { from: number; to: number } | null {
  let off = 0;
  const len = text.length;
  let startSpaces = -1;

  while (off < len) {
    let char = text.charAt(off++);
    if (char === "\\") {
      if (startSpaces === -1) startSpaces = off - 1;
      // A backslash at the very end is not a lexer key or value character; keep the run.
      if (off >= len) break;
      char = text.charAt(off++);
      if (char === "u") {
        let value = 0;
        let error = false;
        for (let i = 0; i < 4; i++) {
          char = off < len ? text.charAt(off++) : "\0";
          const code = char.charCodeAt(0);
          if (code >= 0x30 && code <= 0x39) value = (value << 4) + code - 0x30;
          else if (code >= 0x61 && code <= 0x66) value = (value << 4) + 10 + code - 0x61;
          else if (code >= 0x41 && code <= 0x46) value = (value << 4) + 10 + code - 0x41;
          else {
            const start = off - i - 1;
            const end = Math.min(start + 4, len);
            i = 4;
            error = true;
            off = end;
            startSpaces = -1;
          }
        }
        if (!error) {
          if (isJavaWhitespaceCode(value)) {
            if (startSpaces === -1) startSpaces = off - 1;
          } else {
            startSpaces = -1;
          }
        }
      } else if (char === "\n") {
        // Escaped line break: skip the indentation of the next line.
        while (off < len && (text.charAt(off) === " " || text.charAt(off) === "\t")) off++;
      } else if (char === "t" || char === "r") {
        if (startSpaces === -1) startSpaces = off;
      } else if (char === "n" || char === "f") {
        if (startSpaces === -1) startSpaces = off;
      } else if (isJavaWhitespace(char)) {
        if (startSpaces === -1) startSpaces = off - 1;
      } else {
        startSpaces = -1;
      }
    } else if (isJavaWhitespace(char)) {
      if (startSpaces === -1) startSpaces = off - 1;
    } else {
      startSpaces = -1;
    }
  }
  return startSpaces === -1 ? null : { from: startSpaces, to: len };
}

const WHITE_SPACE = new Set([" ", "\t", "\n", "\r", "\f"]);
const LINE_BREAKS = new Set(["\n", "\v", "\f", "\r", "\u0085", "\u2028", "\u2029"]);

/** Length of the line break at `at` (matching `\R` in JetBrains' Properties lexer), or 0. */
function lineBreakLength(text: string, at: number): number {
  const char = text.charAt(at);
  if (!LINE_BREAKS.has(char)) return 0;
  return char === "\r" && text.charAt(at + 1) === "\n" ? 2 : 1;
}

/** Length of an escaped character (`\` plus any character or line break), or 0. */
function escapedLength(text: string, at: number): number {
  if (text.charAt(at) !== "\\" || at + 1 >= text.length) return 0;
  return 1 + (lineBreakLength(text, at + 1) || 1);
}

function isKeyChar(char: string): boolean {
  return (
    char !== ":" &&
    char !== "=" &&
    char !== " " &&
    char !== "\t" &&
    char !== "\n" &&
    char !== "\r" &&
    char !== "\f" &&
    char !== "\\"
  );
}

function keyCharLength(text: string, at: number): number {
  return escapedLength(text, at) || (isKeyChar(text.charAt(at)) ? 1 : 0);
}

function isValueChar(char: string): boolean {
  return char !== "\n" && char !== "\r" && char !== "\f" && char !== "\\";
}

function valueCharLength(text: string, at: number): number {
  return escapedLength(text, at) || (isValueChar(text.charAt(at)) ? 1 : 0);
}

/** First value character before `=` or `:`: not a key separator, a space/tab, a line break or a backslash. */
function isValueStartBeforeSeparator(char: string): boolean {
  return isValueChar(char) && char !== ":" && char !== "=" && char !== " " && char !== "\t";
}

/** First value character after `=` or `:`: not a space/tab, a line break or a backslash. */
function isValueStartAfterSeparator(char: string): boolean {
  return isValueChar(char) && char !== " " && char !== "\t";
}

type ScanState = "initial" | "separatorHead" | "separatorTail";

/** Trailing whitespace findings of each `.properties` key and value in `text`, at document offsets. */
export function trailingSpacesInText(text: string): TrailingSpacesFinding[] {
  const out: TrailingSpacesFinding[] = [];
  const add = (start: number, end: number) => {
    const range = trailingSpaces(text.slice(start, end));
    if (range) out.push({ from: start + range.from, to: start + range.to });
  };
  const length = text.length;
  let state: ScanState = "initial";
  let at = 0;
  while (at < length) {
    const char = text.charAt(at);
    if (state === "initial") {
      if (char === "#" || char === "!") {
        at++;
        while (at < length && text.charAt(at) !== "\n" && text.charAt(at) !== "\r") at++;
        continue;
      }
      if (WHITE_SPACE.has(char)) {
        while (at < length && WHITE_SPACE.has(text.charAt(at))) at++;
        continue;
      }
      const first = keyCharLength(text, at);
      if (first) {
        const start = at;
        at += first;
        while (at < length) {
          const next = keyCharLength(text, at);
          if (!next) break;
          at += next;
        }
        add(start, at);
        state = "separatorHead";
        continue;
      }
      at++;
      continue;
    }
    if (char === " " || char === "\t") {
      while (at < length && (text.charAt(at) === " " || text.charAt(at) === "\t")) at++;
      continue;
    }
    if (state === "separatorHead" && (char === ":" || char === "=")) {
      at++;
      state = "separatorTail";
      continue;
    }
    const lineBreak = lineBreakLength(text, at);
    if (lineBreak) {
      at += lineBreak;
      while (at < length && WHITE_SPACE.has(text.charAt(at))) at++;
      state = "initial";
      continue;
    }
    const first =
      escapedLength(text, at) ||
      ((state === "separatorHead" ? isValueStartBeforeSeparator(char) : isValueStartAfterSeparator(char)) ? 1 : 0);
    if (first) {
      const start = at;
      at += first;
      while (at < length) {
        const next = valueCharLength(text, at);
        if (!next) break;
        at += next;
      }
      add(start, at);
      state = "initial";
      continue;
    }
    at++;
  }
  return out;
}

/** Trailing whitespace findings of the `.properties` document in `state`, in source order. */
export function trailingSpacesFindings(state: EditorState): TrailingSpacesFinding[] {
  return trailingSpacesInText(state.doc.toString());
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PROPERTIES_TRAILING_SPACES_INSPECTION]?.enabled ?? enabledByDefault(PROPERTIES_TRAILING_SPACES_INSPECTION);

interface LatestFindings {
  doc: Text;
  findings: TrailingSpacesFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();

/** Reports trailing spaces in `.properties` keys and values and removes them from `Alt+Enter`. */
export function propertiesTrailingSpacesExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "properties" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    const release = holdFileDiagnostics(ctx.path, PROPERTIES_TRAILING_SPACES_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      setFileDiagnostics(ctx.path, PROPERTIES_TRAILING_SPACES_PRODUCER, []);
    };

    const run = () => {
      if (destroyed) return;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile)) {
        clear();
        return;
      }
      const findings = trailingSpacesFindings(view.state);
      if (!findings.length) {
        clear();
        return;
      }
      const diagnostics: Diagnostic[] = findings.map((finding) => ({
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "warning",
        message: tx`Trailing spaces`,
        source: PROPERTIES_SOURCE,
        code: PROPERTIES_TRAILING_SPACES_INSPECTION,
      }));
      latestFindings.set(view, { doc, findings });
      setFileDiagnostics(ctx.path, PROPERTIES_TRAILING_SPACES_PRODUCER, [
        ...applyProfile(profile, PROPERTIES_TRAILING_SPACES_PRODUCER, diagnostics),
      ]);
    };

    const schedule = (delay = DEBOUNCE_MS) => {
      clearTimeout(timer);
      latestFindings.delete(view);
      timer = setTimeout(() => void run(), delay);
    };

    const offProfile = subscribeInspectionProfile(() => schedule(0));
    schedule(0);
    return {
      update: (update) => {
        if (update.docChanged) schedule();
      },
      destroy: () => {
        destroyed = true;
        clearTimeout(timer);
        offProfile();
        latestFindings.delete(view);
        release();
      },
    };
  });

  const reports = (doc: Text, pos: number) =>
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PROPERTIES_TRAILING_SPACES_INSPECTION);

  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    if (view.state.readOnly) return [];
    const current = latestFindings.get(view);
    if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
    const { doc } = current;
    const out: ContributedIntention[] = [];
    for (const finding of current.findings) {
      if (from > finding.to || to < finding.from) continue;
      if (!reports(doc, finding.from)) continue;
      out.push({
        id: `properties.trailingSpaces:${finding.from}:${finding.to}`,
        label: tx`Remove trailing spaces`,
        quickFix: true,
        run: () => {
          // The document or profile may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          if (!isOn(inspectionProfile())) return;
          const still = trailingSpacesFindings(view.state).some((f) => f.from === finding.from && f.to === finding.to);
          if (!still || !reports(view.state.doc, finding.from)) return;
          view.dispatch({ changes: { from: finding.from, to: finding.to }, userEvent: "delete.quickFix" });
        },
      });
    }
    return out;
  };

  return [
    plugin,
    quickFixProviders.of((view, from, to) => fixes(view, from, to)),
    intentionProviders.of((view) => {
      const { head } = view.state.selection.main;
      return fixes(view, head, head);
    }),
  ];
}
