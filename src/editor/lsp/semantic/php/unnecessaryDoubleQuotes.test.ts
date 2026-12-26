import "./index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Diagnostic, Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { PHP_UNNECESSARY_DOUBLE_QUOTES_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { diagnosticsFor, setFileDiagnostics } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import { replaceQuotesChanges } from "./replaceQuotes";
import {
  phpUnnecessaryDoubleQuotesExtension,
  phpUnnecessaryDoubleQuotesFixes,
  unnecessaryDoubleQuotes,
  unnecessaryDoubleQuotesAt,
} from "./unnecessaryDoubleQuotes";

const PATH = "/p/a.php";
const LIBRARY_PATH = "/p/node_modules/pkg/a.php";
const PREFIX = "<?php ";
const MESSAGE = "Double quotes are unnecessary";
const LABEL = "Replace unnecessary double quotes";
const INTENTION_ID = "php.replaceUnnecessaryDoubleQuotes";

const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);
await ensureLanguageSemantics("python");
const views: EditorView[] = [];

/** Turns the inspection on or off in the default profile. */
function setEnabled(enabled: boolean) {
  const profile = { [PHP_UNNECESSARY_DOUBLE_QUOTES_INSPECTION]: { enabled } };
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

beforeEach(() => setEnabled(true));
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: null });
  vi.useRealTimers();
  setFileDiagnostics(PATH, "other", []);
  setFileDiagnostics(LIBRARY_PATH, "other", []);
});

interface StateOptions {
  prefix?: string;
}

function stateOf(body: string, options: StateOptions = {}) {
  return completedSyntaxState(
    EditorState.create({
      doc: (options.prefix ?? PREFIX) + body,
      extensions: [support!],
    }),
  );
}

function findingsOf(body: string, options: StateOptions = {}) {
  return unnecessaryDoubleQuotes(stateOf(body, options));
}

interface MountOptions {
  readOnly?: boolean;
  stateReadOnly?: boolean;
  path?: string;
  plugin?: boolean;
}

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, options: MountOptions = {}) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = {
    doc: 3,
    path: options.path ?? PATH,
    language: "php",
    uiMode: "php",
    readOnly: options.readOnly ?? false,
  };
  const anchor = parts[0]!.length;
  const state = completedSyntaxState(
    EditorState.create({
      doc: parts.join(""),
      selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
      extensions: [
        lspDoc.of(ctx),
        support!,
        ...(options.plugin ? [phpUnnecessaryDoubleQuotesExtension()] : []),
        ...(options.stateReadOnly ? [EditorState.readOnly.of(true)] : []),
      ],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

function offsetsOf(view: EditorView, needle: string, start = 0) {
  const from = view.state.doc.toString().indexOf(needle, start);
  if (from < 0) throw new Error(`Missing ${needle}`);
  return { from, to: from + needle.length };
}

describe("unnecessaryDoubleQuotes", () => {
  it("reports a double-quoted string with its exact range", () => {
    const body = `$a = "plain";`;
    const from = PREFIX.length + body.indexOf(`"plain"`);
    expect(findingsOf(body)).toEqual([{ from, to: from + `"plain"`.length }]);
  });

  it("reports every unnecessary literal in document order, skipping other strings", () => {
    const body = `$a = "one"; $b = 'two'; $c = "three"; $d = "hi $name";`;
    const one = PREFIX.length + body.indexOf(`"one"`);
    const three = PREFIX.length + body.indexOf(`"three"`);
    expect(findingsOf(body)).toEqual([
      { from: one, to: one + `"one"`.length },
      { from: three, to: three + `"three"`.length },
    ]);
  });

  const REPORTED: Array<[string, string]> = [
    ["a simple double-quoted string", `"plain"`],
    ["an empty string", `""`],
    ["a string with spaces and punctuation", `"hello, world!"`],
    ["a dollar sign before a digit", `"$5"`],
    ["a trailing dollar sign", `"costs $"`],
    ["dollar signs and braces that do not interpolate", `"costs $ 5, $1, {not} $"`],
    ["a binary string", `b"bytes"`],
    ["an uppercase binary string", `B"bytes"`],
    ["a string with a percent sign", `"100%"`],
  ];

  it.each(REPORTED)("reports %s with its exact range", (_, literal) => {
    const body = `$a = ${literal};`;
    const from = PREFIX.length + body.indexOf(literal);
    expect(findingsOf(body)).toEqual([{ from, to: from + literal.length }]);
  });

  const LEFT_ALONE: Array<[string, string]> = [
    ["a variable", `$a = "hi $name";`],
    ["a bare variable", `$a = "$x";`],
    ["a variable in braces", `$a = "hi {$user->name}";`],
    ["a braced variable", `$a = "{$x}";`],
    ["a dollar sign before a brace", `$a = "\${x}";`],
    ["a non-ASCII variable name", `$a = "привет $имя";`],
    ["a variable after a dollar sign", `$a = "$$x";`],
    ["a newline escape", `$a = "line\\n";`],
    ["tab, carriage return and other escapes", `$a = "\\t\\r\\v\\e\\f";`],
    ["an escaped backslash", `$a = "a\\\\b";`],
    ["only an escaped backslash", `$a = "\\\\";`],
    ["an escaped double quote", `$a = "say \\"hi\\"";`],
    ["an escaped dollar sign", `$a = "costs \\$5";`],
    ["an octal escape", `$a = "\\101";`],
    ["a hex escape", `$a = "\\x41";`],
    ["a unicode escape", `$a = "\\u{41}";`],
    ["an unknown escape", `$a = "\\d+";`],
    ["a single quote", `$a = "it's";`],
    ["a single quote after a dollar sign", `$a = "$5's";`],
    ["a single-quoted string", `$a = 'plain';`],
    ["a heredoc", `$a = <<<EOT\nhello "world"\nEOT;\n`],
    ["a nowdoc", `$a = <<<'EOT'\nhello "world"\nEOT;\n`],
  ];

  it.each(LEFT_ALONE)("leaves %s alone", (_, body) => {
    expect(findingsOf(body)).toEqual([]);
  });

  it("ignores strings of embedded HTML and JavaScript, and text outside PHP", () => {
    const doc = `<div title="in html"></div>\n<script>var a = "in js";</script>\n<?php $b = "in php";\n`;
    const state = stateOf(doc, { prefix: "" });
    const from = doc.lastIndexOf(`"in php"`);
    expect(unnecessaryDoubleQuotes(state)).toEqual([{ from, to: from + `"in php"`.length }]);
  });

  it("finds the literal containing a position", () => {
    const state = stateOf(`$a = "plain";`);
    const from = PREFIX.length + `$a = `.length;
    expect(unnecessaryDoubleQuotesAt(state, from)).toEqual({ from, to: from + `"plain"`.length });
    expect(unnecessaryDoubleQuotesAt(state, from + 3)).toEqual({ from, to: from + `"plain"`.length });
    expect(unnecessaryDoubleQuotesAt(state, from - 1)).toBeNull();
  });
});

describe("the Replace unnecessary double quotes quick fix", () => {
  const FIXED: Array<[string, string, string]> = [
    ["a simple string", `$a = "plain";`, `$a = 'plain';`],
    ["an empty string", `$a = "";`, `$a = '';`],
    ["a string with spaces and punctuation", `$a = "hello, world!";`, `$a = 'hello, world!';`],
    ["a dollar sign before a digit", `$a = "$5";`, `$a = '$5';`],
    ["a trailing dollar sign", `$a = "costs $";`, `$a = 'costs $';`],
    ["dollar signs and braces", `$a = "costs $ 5, $1, {not} $";`, `$a = 'costs $ 5, $1, {not} $';`],
    ["a binary string", `$a = b"bytes";`, `$a = b'bytes';`],
    ["an uppercase binary string", `$a = B"bytes";`, `$a = B'bytes';`],
  ];

  it.each(FIXED)("fixes %s keeping its value", (_, body, expected) => {
    const view = mount(PREFIX + body);
    const all = unnecessaryDoubleQuotes(view.state);
    expect(all).toHaveLength(1);
    const { from, to } = all[0]!;
    const [fix, ...rest] = phpUnnecessaryDoubleQuotesFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix?.label).toBe(LABEL);
    void fix!.run();
    expect(view.state.doc.toString()).toBe(PREFIX + expected);
  });

  it("offers the fix on the diagnostic range with its label, icon and quick-fix mark", () => {
    const view = mount(`${PREFIX}$a = "plain";`);
    const { from, to } = offsetsOf(view, `"plain"`);
    const [fix, ...rest] = phpUnnecessaryDoubleQuotesFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
    void fix!.run();
    expect(view.state.doc.toString()).toBe(`${PREFIX}$a = 'plain';`);
  });

  it("returns a fix for each literal in a wider range, and none for unrelated code", () => {
    const view = mount(`${PREFIX}$a = "one"; $b = "two"; $c = 'three';`);
    const first = offsetsOf(view, `"one"`);
    const second = offsetsOf(view, `"two"`);
    expect(phpUnnecessaryDoubleQuotesFixes(view, first.from, second.to).map((fix) => fix.label)).toEqual([
      LABEL,
      LABEL,
    ]);
    expect(phpUnnecessaryDoubleQuotesFixes(view, first.from + 1, first.to - 1).map((fix) => fix.label)).toEqual([
      LABEL,
    ]);
    const unrelated = offsetsOf(view, "$c");
    expect(phpUnnecessaryDoubleQuotesFixes(view, unrelated.from, unrelated.to)).toEqual([]);
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount(`${PREFIX}$a = "plain";`);
    const { from, to } = offsetsOf(view, `"plain"`);
    const [fix] = phpUnnecessaryDoubleQuotesFixes(view, from, to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    const before = view.state.doc.toString();
    void fix!.run();
    expect(view.state.doc.toString()).toBe(before);
  });

  it("does nothing when the literal is no longer unnecessary at run time", () => {
    const view = mount(`${PREFIX}$a = "plain";`);
    const { from, to } = offsetsOf(view, `"plain"`);
    const [fix] = phpUnnecessaryDoubleQuotesFixes(view, from, to);
    view.dispatch({ changes: { from, to, insert: `"hi $name"` } });
    const before = view.state.doc.toString();
    void fix!.run();
    expect(view.state.doc.toString()).toBe(before);
  });
});

describe("the action at the caret", () => {
  it.each([
    ["inside the string", `${PREFIX}$a = "pl¦ain";`],
    ["on the closing quote", `${PREFIX}$a = "plain"¦;`],
    ["inside a binary string", `${PREFIX}$a = b"by¦tes";`],
  ])("keeps a single Alt+Enter row from Replace quotes with the caret %s", (_, marked) => {
    const view = mount(marked);
    const pos = view.state.selection.main.head;
    expect(replaceQuotesChanges(view.state, pos)).not.toBeNull();
    expect(languageSemantics("php")!.intentions!(view).map((i) => i.label)).toEqual(["Replace quotes"]);
  });
});

describe("in the PHP semantics", () => {
  it("contributes the quick fix and keeps a single Alt+Enter row", () => {
    const view = mount(`${PREFIX}$a = "¦plain";`);
    const { from, to } = offsetsOf(view, `"plain"`);
    const semantics = languageSemantics("php")!;
    expect(semantics.intentions!(view).map((i) => i.label)).toEqual(["Replace quotes"]);
    const fixes = semantics.quickFixes!(view, from, to);
    expect(fixes.map((i) => i.id)).toEqual([INTENTION_ID]);
    expect(fixes.map((i) => i.label)).toEqual([LABEL]);
  });

  it("is not contributed by another language's semantics", () => {
    const view = mount(`${PREFIX}$a = "¦plain";`);
    const { from, to } = offsetsOf(view, `"plain"`);
    const python = languageSemantics("python")!;
    expect(python.intentions?.(view).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
    expect(python.quickFixes?.(view, from, to).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
  });
});

describe("the inspection", () => {
  const settle = () => vi.advanceTimersByTimeAsync(500);
  const open = (text: string, options: MountOptions = {}) => {
    vi.useFakeTimers();
    return mount(text, { ...options, plugin: true });
  };

  it("publishes diagnostics after a pause with exact ranges, messages, source and code", async () => {
    const text = `${PREFIX}$a = "one";\n$b = "hi $name";\n$c = "three";\n$d = 'four';\n`;
    const view = open(text);
    await settle();
    const doc = view.state.doc;
    const first = offsetsOf(view, `"one"`);
    const second = offsetsOf(view, `"three"`);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: offsetsToRange(doc, first.from, first.to),
        severity: "info",
        message: MESSAGE,
        source: "PHP",
        code: PHP_UNNECESSARY_DOUBLE_QUOTES_INSPECTION,
      },
      {
        range: offsetsToRange(doc, second.from, second.to),
        severity: "info",
        message: MESSAGE,
        source: "PHP",
        code: PHP_UNNECESSARY_DOUBLE_QUOTES_INSPECTION,
      },
    ]);
  });

  it("waits for a pause and restarts on each edit", async () => {
    const view = open(`${PREFIX}$a = "plain";\n`);
    await vi.advanceTimersByTimeAsync(200);
    expect(diagnosticsFor(PATH)).toEqual([]);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " " } });
    await vi.advanceTimersByTimeAsync(200);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("is off by default", async () => {
    useProject.setState({ settings: null });
    open(`${PREFIX}$a = "plain";\n`);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(0);
  });

  it("updates the diagnostics after an edit and clears the fixed one", async () => {
    const view = open(`${PREFIX}$a = "one";\n$b = "two";\n`);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(2);
    const first = offsetsOf(view, `"one"`);
    const [fix] = phpUnnecessaryDoubleQuotesFixes(view, first.from, first.to);
    void fix!.run();
    expect(view.state.doc.toString()).toBe(`${PREFIX}$a = 'one';\n$b = "two";\n`);
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      offsetsOf(view, `"two"`),
    ]);
  });

  it("computes positions from the document as it is when it runs", async () => {
    const view = open(`${PREFIX}$a = "plain";\n`);
    view.dispatch({ changes: { from: "<?php\n".length, insert: "// note\n" } });
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      offsetsOf(view, `"plain"`),
    ]);
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open(`${PREFIX}$a = "plain";\n`);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const { from, to } = offsetsOf(view, `"plain"`);
    expect(phpUnnecessaryDoubleQuotesFixes(view, from, to)).toHaveLength(1);
    setEnabled(false);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(phpUnnecessaryDoubleQuotesFixes(view, from, to)).toEqual([]);
    setEnabled(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(phpUnnecessaryDoubleQuotesFixes(view, from, to)).toHaveLength(1);
  });

  it("uses the profile's severity override", async () => {
    open(`${PREFIX}$a = "plain";\n`);
    await settle();
    expect(diagnosticsFor(PATH)[0]?.severity).toBe("info");
    const profile = { [PHP_UNNECESSARY_DOUBLE_QUOTES_INSPECTION]: { enabled: true, severity: "error" } };
    const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    await settle();
    expect(diagnosticsFor(PATH).map((d) => d.severity)).toEqual(["error"]);
  });

  it.each([
    ["a read-only file", { readOnly: true }],
    ["a read-only editor", { stateReadOnly: true }],
  ])("still publishes diagnostics in %s but offers no fix", async (_, options) => {
    const view = open(`${PREFIX}$a = "plain";\n`, options);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const { from, to } = offsetsOf(view, `"plain"`);
    expect(phpUnnecessaryDoubleQuotesFixes(view, from, to)).toEqual([]);
  });

  it("leaves other producers' diagnostics untouched", async () => {
    const other: Diagnostic = {
      range: { start: { line: 0, col: 0 }, end: { line: 0, col: 6 } },
      severity: "warning",
      message: "Other problem",
      source: "Other",
      code: "other-rule",
    };
    setFileDiagnostics(PATH, "other", [other]);
    const view = open(`${PREFIX}$a = "plain";\n`);
    await settle();
    expect(diagnosticsFor(PATH).map((d) => [d.source, d.message])).toEqual([
      ["Other", "Other problem"],
      ["PHP", MESSAGE],
    ]);
    const { from, to } = offsetsOf(view, `"plain"`);
    view.dispatch({ changes: { from, to, insert: "'plain'" } });
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([other]);
  });

  it("reports nothing in a library source", async () => {
    open(`${PREFIX}$a = "plain";\n`, { path: LIBRARY_PATH });
    await settle();
    expect(diagnosticsFor(LIBRARY_PATH)).toEqual([]);
  });

  it("cancels a pending check and releases its diagnostics when destroyed", async () => {
    const view = open(`${PREFIX}$a = "plain";\n`);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " " } });
    view.destroy();
    views.splice(views.indexOf(view), 1);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});
