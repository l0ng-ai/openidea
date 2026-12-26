import "./index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { PHP_TRADITIONAL_ARRAY_LITERAL_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { diagnosticsFor } from "../../diagnostics";
import { lspExtensions } from "../../index";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import { phpShortArrayIntentions } from "./shortArray";
import {
  phpTraditionalArrayLiteralFixes,
  phpTraditionalArrayLiteralIntentions,
  traditionalArrayLiteralExtension,
} from "./traditionalArrayLiteral";

const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);
await ensureLanguageSemantics("python");

const INTENTION_ID = "php.shortArray";
const LABEL = "Convert to short array syntax";
const MESSAGE = "Traditional syntax array literal detected";
const PATH = "/p/a.php";
const PREFIX = "<?php ";

const views: EditorView[] = [];

/** Turns the inspection on or off in the default profile. */
function setEnabled(enabled: boolean) {
  const profile = { [PHP_TRADITIONAL_ARRAY_LITERAL_INSPECTION]: { enabled } };
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

beforeEach(() => setEnabled(true));
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

interface MountOptions {
  readOnly?: boolean;
  stateReadOnly?: boolean;
  path?: string;
  languageId?: string;
  uiMode?: string;
  plugin?: boolean;
}

/** A view of `marked` after `<?php `, with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, options: MountOptions = {}) {
  const parts = `${PREFIX}${marked}`.split("¦");
  const anchor = parts.length > 1 ? parts[0]!.length : 0;
  const head = parts.length > 2 ? anchor + parts[1]!.length : anchor;
  const ctx: EditorDocContext = {
    doc: 3,
    path: options.path ?? PATH,
    language: options.languageId ?? "php",
    uiMode: options.uiMode ?? "php",
    readOnly: options.readOnly ?? false,
  };
  const state = completedSyntaxState(
    EditorState.create({
      doc: parts.join(""),
      selection: { anchor, head },
      extensions: [
        lspDoc.of(ctx),
        support!,
        ...(options.plugin ? [traditionalArrayLiteralExtension()] : []),
        ...(options.stateReadOnly ? [EditorState.readOnly.of(true)] : []),
      ],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const offsetsOf = (view: EditorView, needle: string) => {
  const from = view.state.doc.toString().indexOf(needle);
  return { from, to: from + needle.length };
};

const needleRange = (view: EditorView, needle: string) => {
  const { from, to } = offsetsOf(view, needle);
  return offsetsToRange(view.state.doc, from, to);
};

describe("quick fixes", () => {
  it("rewrites a traditional literal and the literals nested in it", () => {
    const view = mount("$a = array(1, array(2));");
    const { from, to } = offsetsOf(view, "array(1, array(2))");
    const [fix, ...rest] = phpTraditionalArrayLiteralFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
    void fix!.run();
    expect(view.state.doc.toString()).toBe(`${PREFIX}$a = [1, [2]];`);
  });

  it("is offered for a range that overlaps the literal", () => {
    const view = mount("$a = array(1, 2);");
    const { from, to } = offsetsOf(view, "array(1, 2)");
    expect(phpTraditionalArrayLiteralFixes(view, from + 2, to - 2).map((f) => f.label)).toEqual([LABEL]);
    expect(phpTraditionalArrayLiteralFixes(view, from - 4, to + 1).map((f) => f.label)).toEqual([LABEL]);
  });

  it("returns a fix for each literal in a wider range, and none for other code", () => {
    const view = mount("$a = array(1); $b = array(2); $c = [3];");
    const start = offsetsOf(view, "array(1)").from;
    const end = offsetsOf(view, "array(2)").to;
    expect(phpTraditionalArrayLiteralFixes(view, start, end).map((f) => f.label)).toEqual([LABEL, LABEL]);
    const unrelated = offsetsOf(view, "[3]");
    expect(phpTraditionalArrayLiteralFixes(view, unrelated.from, unrelated.to)).toEqual([]);
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount("$a = array(1, 2);");
    const { from, to } = offsetsOf(view, "array(1, 2)");
    const [fix] = phpTraditionalArrayLiteralFixes(view, from, to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void fix!.run();
    expect(view.state.doc.toString()).toBe(`${PREFIX}$a = array(1, 2); // changed`);
  });
});

describe("the action at the caret", () => {
  it.each(["$a = arr¦ay(1, 2);", "$a = array¦(1, 2);", "$a = array(¦1, 2);"])(
    "keeps one Alt+Enter row at %s",
    (code) => {
      const view = mount(code);
      expect(phpShortArrayIntentions(view).map((i) => i.label)).toEqual([LABEL]);
      expect(phpTraditionalArrayLiteralIntentions(view)).toEqual([]);
      expect(languageSemantics("php")!.intentions!(view).map((i) => i.label)).toEqual([LABEL]);
    },
  );

  it("offers the inspection fix inside the literal where the caret intention does not", () => {
    const view = mount("$a = array(1¦, 2);");
    expect(phpShortArrayIntentions(view)).toEqual([]);
    const [action, ...rest] = phpTraditionalArrayLiteralIntentions(view);
    expect(rest).toEqual([]);
    expect(action).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
    expect(languageSemantics("php")!.intentions!(view).map((i) => i.label)).toEqual([LABEL]);
    void action!.run();
    expect(view.state.doc.toString()).toBe(`${PREFIX}$a = [1, 2];`);
  });

  it("is not offered away from a literal, with a selection, or while the inspection is off", () => {
    expect(phpTraditionalArrayLiteralIntentions(mount("$a = [1, 2];"))).toEqual([]);
    expect(phpTraditionalArrayLiteralIntentions(mount("$a = array(1¦, 2¦);"))).toEqual([]);
    setEnabled(false);
    const view = mount("$a = array(1¦, 2);");
    expect(phpTraditionalArrayLiteralIntentions(view)).toEqual([]);
    const { from, to } = offsetsOf(view, "array(1, 2)");
    expect(phpTraditionalArrayLiteralFixes(view, from, to)).toEqual([]);
    // The caret intention at the keyword still works while the inspection is off.
    const keyword = mount("$a = arr¦ay(1, 2);");
    expect(phpShortArrayIntentions(keyword).map((i) => i.label)).toEqual([LABEL]);
  });

  it("is not offered in a read-only editor or file", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount("$a = array(1¦, 2);", options);
      expect(phpTraditionalArrayLiteralIntentions(view)).toEqual([]);
      const { from, to } = offsetsOf(view, "array(1, 2)");
      expect(phpTraditionalArrayLiteralFixes(view, from, to)).toEqual([]);
    }
  });
});

describe("in the PHP semantics", () => {
  it("contributes the intentions and quick fixes", () => {
    const view = mount("$a = array(1¦, 2);");
    const text = view.state.doc.toString();
    const from = text.indexOf("array(1, 2)");
    const to = from + "array(1, 2)".length;
    const semantics = languageSemantics("php")!;
    expect(semantics.intentions!(view).map((i) => i.id)).toContain(INTENTION_ID);
    expect(semantics.quickFixes!(view, from, to).map((i) => i.id)).toEqual([INTENTION_ID]);
  });

  it("is not contributed by another language's semantics", () => {
    const view = mount("$a = array(1¦, 2);");
    const text = view.state.doc.toString();
    const from = text.indexOf("array(1, 2)");
    const to = from + "array(1, 2)".length;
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

  it("reports traditional array literals after a pause, and leaves other forms alone", async () => {
    const view = open(
      "$a = array(1, 2);\n" +
        "$b = [1, 2];\n" +
        "$c = Foo::array(1);\n" +
        "$d = 'array(3)';\n" +
        "// array(4)\n" +
        "function f(array $x = array()): array { return $x; }\n" +
        "f(array: 1);\n" +
        "#[Attr(array: 1)]\n",
    );
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: needleRange(view, "array(1, 2)"),
        severity: "info",
        message: MESSAGE,
        source: "PHP",
        code: PHP_TRADITIONAL_ARRAY_LITERAL_INSPECTION,
      },
      {
        range: needleRange(view, "array()"),
        severity: "info",
        message: MESSAGE,
        source: "PHP",
        code: PHP_TRADITIONAL_ARRAY_LITERAL_INSPECTION,
      },
    ]);
  });

  it("reports nested literals once, on the outermost literal", async () => {
    const view = open("$a = array(1, array(2, array(3)));\n");
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: needleRange(view, "array(1, array(2, array(3)))"),
        severity: "info",
        message: MESSAGE,
        source: "PHP",
        code: PHP_TRADITIONAL_ARRAY_LITERAL_INSPECTION,
      },
    ]);
  });

  it("reports a traditional literal in a method call's arguments", async () => {
    const view = open("$a = Foo::array(array(1));\n");
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      expect.objectContaining({ range: needleRange(view, "array(1)"), message: MESSAGE }),
    ]);
  });

  it.each([
    ["$a = array(1, 2;\n", "/p/incomplete-a.php"],
    ["$a = array(\n", "/p/incomplete-b.php"],
  ])("skips an incomplete literal: %s", async (code, path) => {
    open(code, { path });
    await settle();
    expect(diagnosticsFor(path)).toEqual([]);
  });

  it("updates the problems after an edit and clears the one that was fixed", async () => {
    const view = open("$a = array(1);\n$b = array(2);\n");
    await settle();
    const doc = view.state.doc;
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(doc, d.range))).toEqual([
      offsetsOf(view, "array(1)"),
      offsetsOf(view, "array(2)"),
    ]);
    const first = rangeToOffsets(doc, diagnosticsFor(PATH)[0]!.range);
    void phpTraditionalArrayLiteralFixes(view, first.from, first.to)[0]!.run();
    expect(view.state.doc.toString()).toBe(`${PREFIX}$a = [1];\n$b = array(2);\n`);
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      offsetsOf(view, "array(2)"),
    ]);
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open("$a = array(1);\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    setEnabled(false);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    const { from, to } = offsetsOf(view, "array(1)");
    expect(phpTraditionalArrayLiteralFixes(view, from, to)).toEqual([]);
    setEnabled(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(phpTraditionalArrayLiteralFixes(view, from, to)).toHaveLength(1);
  });

  it("is off by default", async () => {
    useProject.setState({ settings: null });
    const view = open("$a = array(1);\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(0);
    const { from, to } = offsetsOf(view, "array(1)");
    expect(phpTraditionalArrayLiteralFixes(view, from, to)).toHaveLength(0);
  });

  it("reports nothing in a library source", async () => {
    const path = "/p/node_modules/pkg/a.php";
    open("$a = array(1);\n", { path, languageId: "php", uiMode: "php" });
    await settle();
    expect(diagnosticsFor(path)).toEqual([]);
  });
});

describe("editor extensions", () => {
  it("installs the PHP inspection for PHP files only", () => {
    const plaintext = lspExtensions({
      doc: 1,
      path: "/p/a.txt",
      language: "plaintext",
      uiMode: "plaintext",
      readOnly: false,
    }).length;
    const php = lspExtensions({ doc: 1, path: "/p/a.php", language: "php", uiMode: "php", readOnly: false }).length;
    // The unnecessary stop statement and traditional array literal inspections are PHP-only.
    expect(php).toBe(plaintext + 2);
  });
});
