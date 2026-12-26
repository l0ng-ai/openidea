import "./index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Diagnostic, Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { PHP_ISSET_NESTED_ACCESS_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { diagnosticsFor, setFileDiagnostics } from "../../diagnostics";
import { lspExtensions } from "../../index";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { languageSemantics } from "../index";
import {
  phpIssetNestedAccessExtension,
  phpIssetNestedAccessFixes,
  phpIssetNestedAccessIntentions,
  redundantIssetCallAt,
  redundantIssetCalls,
} from "./issetNestedAccess";

const PATH = "/p/a.php";
const LIBRARY_PATH = "/p/node_modules/pkg/a.php";
const PREFIX = "<?php ";
const MESSAGE = "'isset' can check nested access directly";
const LABEL = "Delete redundant isset calls";
const INTENTION_ID = "php.deleteRedundantIssetCalls";
const SHORT = "isset($a['a'])";
const LONGER = "isset($a['a']['b'])";
const LONGEST = "isset($a['a']['b']['c'])";

const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);
const views: EditorView[] = [];

/** Turns the inspection on or off (or changes its level) in the default profile. */
function setEnabled(enabled: boolean) {
  const profile = { [PHP_ISSET_NESTED_ACCESS_INSPECTION]: { enabled } };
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
  eol?: string;
}

function stateOf(body: string, options: StateOptions = {}) {
  return completedSyntaxState(
    EditorState.create({
      doc: PREFIX + body,
      extensions: [support!, ...(options.eol ? [EditorState.lineSeparator.of(options.eol)] : [])],
    }),
  );
}

function findingsOf(body: string, options: StateOptions = {}) {
  return redundantIssetCalls(stateOf(body, options));
}

/** The body after applying its only finding's fix. */
function removed(body: string, options: StateOptions = {}): string {
  const state = stateOf(body, options);
  const all = redundantIssetCalls(state);
  expect(all).toHaveLength(1);
  const doc = state.update({ changes: all[0]!.change }).state.sliceDoc();
  return doc.slice(PREFIX.length);
}

interface MountOptions extends StateOptions {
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
        ...(options.plugin ? [phpIssetNestedAccessExtension()] : []),
        ...(options.stateReadOnly ? [EditorState.readOnly.of(true)] : []),
        ...(options.eol ? [EditorState.lineSeparator.of(options.eol)] : []),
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

describe("redundantIssetCalls", () => {
  it("reports the shorter adjacent call with its exact range, message and deletion change", () => {
    const body = `${SHORT} && ${LONGER};`;
    const firstFrom = PREFIX.length;
    const secondFrom = firstFrom + SHORT.length + " && ".length;
    expect(findingsOf(body)).toEqual([
      {
        from: firstFrom,
        to: firstFrom + SHORT.length,
        message: MESSAGE,
        change: { from: firstFrom, to: secondFrom, insert: "" },
        caret: firstFrom,
      },
    ]);
  });

  it("reports the second call when the longer call comes first", () => {
    const body = `${LONGER} && ${SHORT};`;
    const longerFrom = PREFIX.length;
    const shortFrom = longerFrom + LONGER.length + " && ".length;
    expect(findingsOf(body)).toEqual([
      {
        from: shortFrom,
        to: shortFrom + SHORT.length,
        message: MESSAGE,
        change: { from: longerFrom + LONGER.length, to: shortFrom + SHORT.length, insert: "" },
        caret: longerFrom + LONGER.length,
      },
    ]);
  });

  it("reports each shorter call in a longer chain", () => {
    const body = `${SHORT} && ${LONGER} && ${LONGEST};`;
    const all = findingsOf(body);
    expect(all.map((found) => body.slice(found.from - PREFIX.length, found.to - PREFIX.length))).toEqual([
      SHORT,
      LONGER,
    ]);
    const state = stateOf(body);
    const once = state.update({ changes: all[0]!.change }).state.sliceDoc().slice(PREFIX.length);
    expect(once).toBe(`${LONGER} && ${LONGEST};`);
  });

  it("finds the redundant call at a position", () => {
    const body = `${SHORT} && ${LONGER};`;
    const state = stateOf(body);
    const from = PREFIX.length;
    expect(redundantIssetCallAt(state, from)?.from).toBe(from);
    expect(redundantIssetCallAt(state, from + SHORT.length)?.to).toBe(from + SHORT.length);
    expect(redundantIssetCallAt(state, PREFIX.length + body.length)).toBeNull();
  });

  const REPORTED: Array<[string, string, string]> = [
    ["a shorter subscript before a longer one", `${SHORT} && ${LONGER};`, SHORT],
    ["a shorter call after the longer one", `${LONGER} && ${SHORT};`, SHORT],
    ["a bare variable before a property", "isset($b) && isset($b->b);", "isset($b)"],
    ["a bare variable before a subscript", "isset($b) && isset($b['b']);", "isset($b)"],
    ["a property chain", "isset($b->b) && isset($b->b->c);", "isset($b->b)"],
    ["a mixed subscript and property chain", "isset($a['a']->b) && isset($a['a']->b->c);", "isset($a['a']->b)"],
    ["a property after a subscript", "isset($a['a']) && isset($a['a']->b);", "isset($a['a'])"],
    ["a plain variable index", "isset($a[$i]) && isset($a[$i]['b']);", "isset($a[$i])"],
    ["a nested variable index", "isset($a['a'][$i]) && isset($a['a'][$i]['b']);", "isset($a['a'][$i])"],
    ["a number index", "isset($a[0]) && isset($a[0]['b']);", "isset($a[0])"],
    ["a float index", "isset($a[1.5]) && isset($a[1.5]['b']);", "isset($a[1.5])"],
    ["an uppercase ISSET call", "ISSET($a['a']) && ISSET($a['a']['b']);", "ISSET($a['a'])"],
    ["a space before the parenthesis", "isset ($a['a']) && isset($a['a']['b']);", "isset ($a['a'])"],
    ["a pair inside an if condition", "if (isset($a['a']) && isset($a['a']['b'])) {}", SHORT],
    ["operands split over lines", "isset($a['a'])\n  && isset($a['a']['b']);", SHORT],
    ["a pair after another operand", "isset($x) && isset($a['a']) && isset($a['a']['b']);", SHORT],
    ["a reversed pair before another operand", "isset($a['a']['b']) && isset($a['a']) && isset($x);", SHORT],
    ["an assignment of a pair", "$x = isset($a['a']) && isset($a['a']['b']);", SHORT],
    ["a block comment between operands", "isset($a['a']) /* note */ && isset($a['a']['b']);", SHORT],
    ["a line comment between operands", "isset($a['a'])\n// note\n&& isset($a['a']['b']);", SHORT],
  ];

  it.each(REPORTED)("reports %s with its range and message", (_, body, needle) => {
    const all = findingsOf(body);
    expect(all).toHaveLength(1);
    const from = PREFIX.length + body.indexOf(needle);
    expect(all[0]).toMatchObject({ from, to: from + needle.length, message: MESSAGE });
  });

  it("uses PhpStorm's message", () => {
    expect(findingsOf(`${SHORT} && ${LONGER};`)[0]?.message).toBe("'isset' can check nested access directly");
  });

  const LEFT_ALONE: Array<[string, string]> = [
    ["a single call", "isset($a['a']);"],
    ["the same chain twice", "isset($a['a']) && isset($a['a']);"],
    ["same-length chains with different keys", "isset($a['a']) && isset($a['b']);"],
    ["different root variables", "isset($a['a']) && isset($b['a']['b']);"],
    ["different root variables with properties", "isset($a->x) && isset($b->x->y);"],
    ["same variable with a different chain", "isset($a->x) && isset($a->y->z);"],
    ["non-adjacent operands", "isset($a['a']) && isset($x) && isset($a['a']['b']);"],
    ["a non-isset call between the operands", "isset($a['a']) && check() && isset($a['a']['b']);"],
    ["a || chain", "isset($a['a']) || isset($a['a']['b']);"],
    ["an or chain", "isset($a['a']) or isset($a['a']['b']);"],
    ["an and chain", "isset($a['a']) and isset($a['a']['b']);"],
    ["an xor chain", "isset($a['a']) xor isset($a['a']['b']);"],
    ["a multi-argument isset before a nested one", "isset($a['a'], $x) && isset($a['a']['b']);"],
    ["a multi-argument isset after a nested one", "isset($a['a']) && isset($a['a']['b'], $x);"],
    ["a parenthesized shorter call", "(isset($a['a'])) && isset($a['a']['b']);"],
    ["a parenthesized longer call", "isset($a['a']) && (isset($a['a']['b']));"],
    ["a negated call", "!isset($a['a']) && isset($a['a']['b']);"],
    ["a call in the subscript", "isset($a[$f()]) && isset($a[$f()]['b']);"],
    ["different variable keys", "isset($a[$k]) && isset($a[$j]['b']);"],
    ["a variable key against a string key", "isset($a[$k]) && isset($a['k']['b']);"],
    ["an operator in the subscript", "isset($a[1 + 2]) && isset($a[1 + 2]['b']);"],
    ["a negative subscript", "isset($a[-1]) && isset($a[-1]['b']);"],
    ["a nested subscript inside the subscript", "isset($a[$b['c']]) && isset($a[$b['c']]['d']);"],
    ["an interpolated string key", `isset($a["$k"]) && isset($a["$k"]['b']);`],
    ["a boolean subscript", "isset($a[true]) && isset($a[true]['b']);"],
    ["a static field", "isset(Foo::$a['b']) && isset(Foo::$a['b']['c']);"],
    ["a self static field", "isset(self::$a['b']) && isset(self::$a['b']['c']);"],
    ["a nullsafe property", "isset($a?->b) && isset($a?->b->c);"],
    ["a nullsafe longer property", "isset($a->b) && isset($a?->b->c);"],
    ["a dynamic variable", "isset($$a['b']) && isset($$a['b']['c']);"],
    ["a dynamic property", "isset($a->$b) && isset($a->$b->c);"],
    ["a braced dynamic property", "isset($a->{$b}) && isset($a->{$b}->c);"],
    ["a method call in the chain", "isset($a->b()) && isset($a->b()->c);"],
    ["a function call in the chain", "isset($f()['a']) && isset($f()['a']['b']);"],
    ["a new expression in the chain", "isset((new A())->a) && isset((new A())->a->b);"],
    ["a cast in the subscript", "isset($a[(int) $k]) && isset($a[(int) $k]['b']);"],
    ["an incomplete call", "isset($a['a']) && isset($a['a']['b']"],
    ["a missing closing parenthesis before the semicolon", "isset($a['a']) && isset($a['a']['b'];"],
    ["a missing right operand", "isset($a['a']) &&"],
    ["a trailing && in a chain", "isset($a['a']) && isset($a['a']['b']) &&"],
    ["a broken first call", "isset($a['a'] && isset($a['a']['b']);"],
    ["a broken call after a clean pair", "isset($a['a']) && isset($a['a']['b']) && isset($a['a']['b'];"],
    ["a broken if condition", "if (isset($a['a']) && isset($a['a']['b']) {}"],
  ];

  it.each(LEFT_ALONE)("leaves %s alone", (_, body) => {
    expect(findingsOf(body)).toEqual([]);
  });
});

describe("the Delete redundant isset calls quick fix edit", () => {
  const FIXED: Array<[string, string, string]> = [
    ["a subscript pair", `${SHORT} && ${LONGER};`, `${LONGER};`],
    ["a shorter call after the longer one", `${LONGER} && ${SHORT};`, `${LONGER};`],
    ["a bare variable before a property", "isset($b) && isset($b->b);", "isset($b->b);"],
    ["a property chain", "isset($b->b) && isset($b->b->c);", "isset($b->b->c);"],
    ["a mixed chain", "isset($a['a']->b) && isset($a['a']->b->c);", "isset($a['a']->b->c);"],
    ["a variable index", "isset($a[$i]) && isset($a[$i]['b']);", "isset($a[$i]['b']);"],
    ["a number index", "isset($a[0]) && isset($a[0]['b']);", "isset($a[0]['b']);"],
    ["a pair inside an if condition", "if (isset($a['a']) && isset($a['a']['b'])) {}", "if (isset($a['a']['b'])) {}"],
    [
      "a reverse pair inside an if condition",
      "if (isset($a['a']['b']) && isset($a['a'])) {}",
      "if (isset($a['a']['b'])) {}",
    ],
    ["extra spaces around the operator", "isset($a['a'])   &&   isset($a['a']['b']);", `${LONGER};`],
    ["a pair split over lines", "isset($a['a'])\n  && isset($a['a']['b']);", `${LONGER};`],
    ["a reverse pair split over lines", "isset($a['a']['b'])\n  && isset($a['a']);", `${LONGER};`],
    ["a pair after another operand", "isset($x) && isset($a['a']) && isset($a['a']['b']);", `isset($x) && ${LONGER};`],
    [
      "a reverse pair before another operand",
      "isset($a['a']['b']) && isset($a['a']) && isset($x);",
      "isset($a['a']['b']) && isset($x);",
    ],
    ["a space before the parenthesis", `isset ($a['a']) && ${LONGER};`, `${LONGER};`],
    ["a comment between the calls", "isset($a['a']) /* note */ && isset($a['a']['b']);", `${LONGER};`],
  ];

  it.each(FIXED)("removes %s", (_, body, expected) => {
    expect(removed(body)).toBe(expected);
  });
});

describe("the Delete redundant isset calls action", () => {
  it("is offered at the caret with its label, icon and quick-fix mark", () => {
    const view = mount(`<?php ¦${SHORT} && ${LONGER};`);
    const [action, ...rest] = phpIssetNestedAccessIntentions(view);
    expect(rest).toEqual([]);
    expect(action).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
  });

  it.each([
    ["the isset keyword", `<?php ¦${SHORT} && ${LONGER};`],
    ["inside the call", "<?php isset($a¦['a']) && isset($a['a']['b']);"],
    ["the end of the call", `<?php ${SHORT}¦ && ${LONGER};`],
    ["a later redundant call", `<?php ${LONGER} && ¦${SHORT};`],
  ])("is offered with the caret on %s", (_, marked) => {
    expect(phpIssetNestedAccessIntentions(mount(marked))).toHaveLength(1);
  });

  it.each([
    ["away from a call", `<?php ${SHORT} && ${LONGER}¦;`],
    ["on the longer call", `<?php ${SHORT} && ¦${LONGER};`],
    ["in a non-empty selection", `<?php ¦${SHORT}¦ && ${LONGER};`],
  ])("is not offered %s", (_, marked) => {
    expect(phpIssetNestedAccessIntentions(mount(marked))).toEqual([]);
  });

  it("is offered at the caret even while the inspection is off", () => {
    setEnabled(false);
    const view = mount(`<?php ¦${SHORT} && ${LONGER};`);
    expect(phpIssetNestedAccessIntentions(view)).toHaveLength(1);
  });

  it("deletes the redundant call when it runs and moves the caret to the longer call", () => {
    const view = mount(`<?php ¦${SHORT} && ${LONGER};`);
    const [action] = phpIssetNestedAccessIntentions(view);
    void action!.run();
    expect(view.state.doc.toString()).toBe(`<?php ${LONGER};`);
    expect(view.state.selection.main.head).toBe(PREFIX.length);
  });

  it("revalidates at run time and does nothing when the finding is gone", () => {
    const view = mount(`<?php ¦${SHORT} && ${LONGER};`);
    const [action] = phpIssetNestedAccessIntentions(view);
    const { from, to } = offsetsOf(view, SHORT);
    view.dispatch({ changes: { from, to, insert: "$a['a']" } });
    const before = view.state.doc.toString();
    void action!.run();
    expect(view.state.doc.toString()).toBe(before);
  });

  it("aborts when the caret moved away while the action waited", () => {
    const view = mount(`<?php ¦${SHORT} && ${LONGER}; // end`);
    const [action] = phpIssetNestedAccessIntentions(view);
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const before = view.state.doc.toString();
    void action!.run();
    expect(view.state.doc.toString()).toBe(before);
  });

  it("needs an editable file and an empty selection", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount(`<?php\n¦${SHORT} && ${LONGER};`, options);
      const { from, to } = offsetsOf(view, SHORT);
      expect(phpIssetNestedAccessIntentions(view)).toEqual([]);
      expect(phpIssetNestedAccessFixes(view, from, to)).toEqual([]);
    }
    expect(phpIssetNestedAccessIntentions(mount(`<?php ¦${SHORT}¦ && ${LONGER};`))).toEqual([]);
  });

  it("fixes the call of a diagnostic range", () => {
    const view = mount(`<?php ${SHORT} && ${LONGER};`);
    const { from, to } = offsetsOf(view, SHORT);
    const [fix, ...rest] = phpIssetNestedAccessFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({ id: INTENTION_ID, label: LABEL, icon: "bulb", quickFix: true, emphasis: true });
    void fix!.run();
    expect(view.state.doc.toString()).toBe(`<?php ${LONGER};`);
  });

  it("returns a fix for each call in a wider range, and none for other code", () => {
    const view = mount(`<?php ${SHORT} && ${LONGER};\nisset($b) && isset($b->b);\n`);
    const first = offsetsOf(view, SHORT);
    const second = offsetsOf(view, "isset($b)");
    expect(phpIssetNestedAccessFixes(view, first.from, second.to).map((fix) => fix.label)).toEqual([LABEL, LABEL]);
    const unrelated = offsetsOf(view, LONGER);
    expect(phpIssetNestedAccessFixes(view, unrelated.from, unrelated.to)).toEqual([]);
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount(`<?php ${SHORT} && ${LONGER};`);
    const { from, to } = offsetsOf(view, SHORT);
    const [fix] = phpIssetNestedAccessFixes(view, from, to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "// changed\n" } });
    const before = view.state.doc.toString();
    void fix!.run();
    expect(view.state.doc.toString()).toBe(before);
  });

  it("does nothing when the finding is gone at run time", () => {
    const view = mount(`<?php ${SHORT} && ${LONGER};`);
    const { from, to } = offsetsOf(view, SHORT);
    const [fix] = phpIssetNestedAccessFixes(view, from, to);
    view.dispatch({ changes: { from, to, insert: "$a['a']" } });
    const before = view.state.doc.toString();
    void fix!.run();
    expect(view.state.doc.toString()).toBe(before);
  });
});

describe("in the PHP semantics", () => {
  it("contributes the intentions and quick fixes", () => {
    const view = mount(`<?php ¦${SHORT} && ${LONGER};`);
    const { from, to } = offsetsOf(view, SHORT);
    const semantics = languageSemantics("php")!;
    expect(semantics.intentions!(view).map((i) => i.id)).toContain(INTENTION_ID);
    expect(semantics.quickFixes!(view, from, to).map((i) => i.id)).toEqual([INTENTION_ID]);
  });
});

describe("the inspection", () => {
  const settle = () => vi.advanceTimersByTimeAsync(500);
  const open = (text: string, options: MountOptions = {}) => {
    vi.useFakeTimers();
    return mount(text, { ...options, plugin: true });
  };

  it("publishes diagnostics after a pause with exact ranges, messages, source and code", async () => {
    const text = "<?php\nisset($a['a']) && isset($a['a']['b']);\nisset($b) && isset($b->b);\n";
    const view = open(text);
    await settle();
    const doc = view.state.doc;
    const first = offsetsOf(view, SHORT);
    const second = offsetsOf(view, "isset($b)");
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: offsetsToRange(doc, first.from, first.to),
        severity: "info",
        message: MESSAGE,
        source: "PHP",
        code: PHP_ISSET_NESTED_ACCESS_INSPECTION,
      },
      {
        range: offsetsToRange(doc, second.from, second.to),
        severity: "info",
        message: MESSAGE,
        source: "PHP",
        code: PHP_ISSET_NESTED_ACCESS_INSPECTION,
      },
    ]);
  });

  it("is on by default", async () => {
    useProject.setState({ settings: null });
    open(`<?php ${SHORT} && ${LONGER};`);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("updates the diagnostics after an edit and clears a fixed one", async () => {
    const view = open("<?php\nisset($a['a']) && isset($a['a']['b']);\nisset($b) && isset($b->b);\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(2);
    const first = offsetsOf(view, SHORT);
    const [fix] = phpIssetNestedAccessFixes(view, first.from, first.to);
    void fix!.run();
    expect(view.state.doc.toString()).toBe("<?php\nisset($a['a']['b']);\nisset($b) && isset($b->b);\n");
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      offsetsOf(view, "isset($b)"),
    ]);
  });

  it("computes positions from the document as it is when it runs", async () => {
    const view = open(`<?php\n${SHORT} && ${LONGER};\n`);
    view.dispatch({ changes: { from: "<?php\n".length, insert: "// note\n" } });
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([offsetsOf(view, SHORT)]);
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open(`<?php\n${SHORT} && ${LONGER};\n`);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const { from, to } = offsetsOf(view, SHORT);
    expect(phpIssetNestedAccessFixes(view, from, to)).toHaveLength(1);
    setEnabled(false);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(phpIssetNestedAccessFixes(view, from, to)).toEqual([]);
    setEnabled(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(phpIssetNestedAccessFixes(view, from, to)).toHaveLength(1);
  });

  it("uses the profile's severity override", async () => {
    open(`<?php ${SHORT} && ${LONGER};`);
    await settle();
    expect(diagnosticsFor(PATH)[0]?.severity).toBe("info");
    const profile = { [PHP_ISSET_NESTED_ACCESS_INSPECTION]: { severity: "error" } };
    const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    await settle();
    expect(diagnosticsFor(PATH).map((d) => d.severity)).toEqual(["error"]);
  });

  it.each([
    ["a read-only file", { readOnly: true }],
    ["a read-only editor", { stateReadOnly: true }],
  ])("still publishes diagnostics in %s but offers no fix", async (_, options) => {
    const view = open(`<?php ${SHORT} && ${LONGER};`, options);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const { from, to } = offsetsOf(view, SHORT);
    expect(phpIssetNestedAccessFixes(view, from, to)).toEqual([]);
    expect(phpIssetNestedAccessIntentions(view)).toEqual([]);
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
    const view = open(`<?php ${SHORT} && ${LONGER};`);
    await settle();
    expect(diagnosticsFor(PATH).map((d) => [d.source, d.message])).toEqual([
      ["Other", "Other problem"],
      ["PHP", MESSAGE],
    ]);
    const { from, to } = offsetsOf(view, SHORT);
    view.dispatch({ changes: { from, to, insert: "$a['a']" } });
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([other]);
  });

  it("reports nothing in a library source", async () => {
    open(`<?php ${SHORT} && ${LONGER};`, { path: LIBRARY_PATH });
    await settle();
    expect(diagnosticsFor(LIBRARY_PATH)).toEqual([]);
  });

  it("is installed by lspExtensions for PHP files only", () => {
    const ctx = (language: string) => ({ doc: 1, path: `/p/a.${language}`, language, uiMode: language }) as never;
    const php = lspExtensions(ctx("php"));
    expect(php.length).toBeGreaterThan(lspExtensions(ctx("plaintext")).length);
  });
});
