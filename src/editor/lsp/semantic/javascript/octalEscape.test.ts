import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import { REGEXP_OCTAL_ESCAPE_INSPECTION, REGEXP_OCTAL_ESCAPE_PRODUCER, applyProfile } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import { octalEscapeExtension, octalEscapeFixes, octalEscapes } from "./octalEscape";

const ID = "javascript.replaceOctalEscape";
const views: EditorView[] = [];
const { raw } = String;

await ensureLanguageSemantics("typescript");

beforeEach(() => {
  useProject.setState({ settings: null });
  vi.useFakeTimers();
});
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

function mount(doc: string, readOnly = false): EditorView {
  const state = EditorState.create({
    doc,
    extensions: [
      lspDoc.of({ doc: 3, path: "/p/a.ts", language: "typescript", uiMode: "typescript", readOnly }),
      javascript({ typescript: true, jsx: true }),
      octalEscapeExtension(),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

const settle = () => vi.advanceTimersByTimeAsync(500);

/** `source` after running the quick fix of each problem, last one first. */
function fixed(source: string): string {
  const view = mount(`x(/${source}/)`);
  for (const { from, to } of octalEscapes(source).reverse()) {
    const fixes = languageSemantics("typescript")!.quickFixes!(view, 3 + from, 3 + to);
    void fixes.find((fix) => fix.id === ID)!.run();
  }
  return view.state.sliceDoc(3, view.state.doc.length - 2);
}

/** What `source` matches in each character up to U+01FF, alone and with a digit after it. */
const matches = (source: string) =>
  Array.from({ length: 0x200 }, (_, code) => String.fromCharCode(code))
    .flatMap((char) => ["", "0", "1", "7", "8"].map((digit) => char + digit))
    .map((text) => new RegExp(source).exec(text));

describe("Replace with a hexadecimal escape", () => {
  it.each([
    [raw`\07`, raw`\x07`],
    [raw`\033\[0m`, raw`\x1b\[0m`],
    // Three digits up to \377, else two.
    [raw`\377\400\77\777`, raw`\xff\x200\x3f\x3f7`],
    [raw`\0011`, raw`\x011`],
    // 8 and 9 are not octal digits.
    [raw`\08\18\78`, raw`\x008\x018\x078`],
    // A number without a group.
    [raw`\1(?:a)(?=b)(?!b)(?<=b)(?<!b)[(]\(`, raw`\x01(?:a)(?=b)(?!b)(?<=b)(?<!b)[(]\(`],
    [raw`(a)\2\1\18`, raw`(a)\x02\1\x018`],
    // A class has no back references.
    [raw`(a)[\1-\7\]\0]\1`, raw`(a)[\x01-\x07\]\0]\1`],
    // Not a repetition before, so not one after.
    [raw`a{1\54}`, raw`a{1\x2c}`],
    [raw`\\\1`, raw`\\\x01`],
  ])("turns %s into %s", (source, expected) => {
    expect(fixed(source)).toBe(expected);
    expect(matches(expected)).toEqual(matches(source));
  });

  it.each([
    "",
    "1",
    raw`\0`,
    raw`\0a[\0]`,
    raw`\8\9[\8]`,
    raw`\\1`,
    raw`\x01\u0001\cA`,
    raw`\1(a)`,
    raw`(?<n>a)\1`,
    raw`${"(a)".repeat(10)}\10`,
    raw`[\1`,
  ])("leaves %s alone", (source) => {
    expect(octalEscapes(source)).toEqual([]);
  });

  it("knows that octal escapes are errors with the u and v flags", () => {
    expect(octalEscapes(raw`\07`, "gu")).toEqual([]);
    expect(octalEscapes(raw`\07`, "v")).toEqual([]);
    expect(octalEscapes(raw`\07`, "gi")).toEqual([{ from: 0, to: 3, code: 7 }]);
  });

  it("is offered at the escape only", () => {
    const view = mount(raw`x(/yy\033z/)`);
    const labels = (caret: number) => {
      view.dispatch({ selection: { anchor: caret } });
      return languageSemantics("typescript")!.intentions!(view)
        .filter((action) => action.id === ID)
        .map((action) => action.label);
    };
    const label = raw`Replace with '\x1b'`;
    expect([4, 5, 7, 9, 10].map(labels)).toEqual([[], [label], [label], [label], []]);
  });

  it("is not offered in a read-only file", () => {
    expect(octalEscapeFixes(mount(raw`x(/\07/)`, true), 3, 6)).toEqual([]);
  });
});

describe("the inspection", () => {
  it("is on without highlighting by default", async () => {
    mount(raw`const re = /\033/g; const s = "\\033";`);
    await settle();
    const reported = diagnosticsFor("/p/a.ts");
    expect(reported).toMatchObject([
      {
        range: { start: { line: 0, col: 12 }, end: { line: 0, col: 16 } },
        message: raw`Octal escape '\033' in RegExp`,
        source: "RegExp",
        code: REGEXP_OCTAL_ESCAPE_INSPECTION,
      },
    ]);
    const severity = (level?: "warning") =>
      applyProfile(
        level ? { [REGEXP_OCTAL_ESCAPE_INSPECTION]: { severity: level } } : {},
        REGEXP_OCTAL_ESCAPE_PRODUCER,
        reported,
      )[0]!.severity;
    expect([severity(), severity("warning")]).toEqual(["hint", "warning"]);
  });

  it("can be turned off", async () => {
    const profile = { [REGEXP_OCTAL_ESCAPE_INSPECTION]: { enabled: false } };
    const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    const view = mount(raw`x(/\07/)`);
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([]);
    expect(octalEscapeFixes(view, 3, 6)).toEqual([]);
  });
});
