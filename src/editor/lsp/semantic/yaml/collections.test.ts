import { describe, expect, it } from "vitest";
import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { parseAllDocuments } from "yaml";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import { yamlCollectionIntentions } from "./collections";

const yaml = await languages.find((l) => l.name === "YAML")!.load();

const data = (text: string) =>
  parseAllDocuments(text).map((doc) => {
    if (doc.errors.length) throw new Error(`${doc.errors[0]!.message}\n${text}`);
    return doc.toJS() as unknown;
  });

function open(text: string, readOnly = false) {
  const at = text.indexOf("^");
  return new EditorView({
    state: EditorState.create({
      doc: text.replace("^", ""),
      selection: { anchor: at },
      extensions: [yaml, EditorState.readOnly.of(readOnly)],
    }),
  });
}

function offered(text: string, readOnly = false): string[] {
  const view = open(text, readOnly);
  const labels = yamlCollectionIntentions(view).map((i) => i.label);
  view.destroy();
  return labels;
}

/** The text after the intention; it must hold the same data as before. */
function apply(label: string, text: string): string {
  const view = open(text);
  const before = data(view.state.doc.toString());
  const intention = yamlCollectionIntentions(view).find((i) => i.label === label);
  if (!intention) throw new Error(`${label} is not offered`);
  void intention.run();
  const after = view.state.doc.toString();
  view.destroy();
  expect(data(after)).toEqual(before);
  return after;
}

const expand = (text: string) => apply("Expand collection", text);
const expandAll = (text: string) => apply("Expand all collections inside", text);
const inline = (text: string) => apply("Inline collection", text);

describe("YAML Expand collection", () => {
  it("expands a sequence and a mapping", () => {
    expect(expand("ports: [80, ^443]\nx: 1\n")).toBe("ports:\n  - 80\n  - 443\nx: 1\n");
    expect(expand("env: {A: 1, ^B: two}\n")).toBe("env:\n  A: 1\n  B: two\n");
  });

  it("keeps non-breaking spaces in plain scalars when expanding a sequence", () => {
    expect(expand("items: [^left\u00a0, \u00a0, right]\n")).toBe("items:\n  - left\u00a0\n  - \u00a0\n  - right\n");
  });

  it("keeps a trailing ideographic space when expanding mappings inside a sequence", () => {
    expect(expandAll("items: ^[{empty: , label: text\u3000}]\n")).toBe("items:\n  - empty:\n    label: text\u3000\n");
  });

  it("works from the key", () => {
    expect(expand("po^rts: [80]\n")).toBe("ports:\n  - 80\n");
  });

  it("takes the collection the caret follows at the end of a line", () => {
    expect(expand("a: [1]^\nb: 2\n")).toBe("a:\n  - 1\nb: 2\n");
    expect(expand("x:\n  - [1, 2]^\n  - 3\n")).toBe("x:\n  - - 1\n    - 2\n  - 3\n");
    expect(inline("x:\n  a:\n    - 1\n    - 2^\n  b: 2\n")).toBe("x:\n  a: [1, 2]\n  b: 2\n");
    expect(offered("x:\n  a: [1]^ # one\n  b: 2\n")).toEqual(["Expand collection"]);
  });

  it("expands what is around the collection, and leaves its other collections", () => {
    expect(expand("a: {b: [1, 2], c: [3^, 4], d: {e: 5}}\n")).toBe(
      "a:\n  b: [1, 2]\n  c:\n    - 3\n    - 4\n  d: {e: 5}\n",
    );
  });

  it("expands everything inside", () => {
    expect(expandAll("a: ^{b: [1, [2]], c: {d: {e: 5}}}\n")).toBe(
      "a:\n  b:\n    - 1\n    - - 2\n  c:\n    d:\n      e: 5\n",
    );
    expect(offered("a: [^1, 2]\n")).toEqual(["Expand collection"]);
  });

  it("expands an item of a sequence in place", () => {
    expect(expand("a:\n  - {x: 1, ^y: 2}\n  - z\n")).toBe("a:\n  - x: 1\n    y: 2\n  - z\n");
    expect(expand("-   [1^, 2]\n")).toBe("- - 1\n  - 2\n");
  });

  it("expands a whole document", () => {
    expect(expand("[1^, 2]\n")).toBe("- 1\n- 2\n");
    expect(expand("--- {a: 1^}\n--- 2\n")).toBe("---\na: 1\n--- 2\n");
  });

  it("quotes keys that would start or end a document in column zero", () => {
    expect(expand("{--- title: ^one, ... summary: two, ---plain: three}\n")).toBe(
      '"--- title": one\n"... summary": two\n---plain: three\n',
    );
    expect(expandAll("^{... section: {--- note: ok}}\n")).toBe('"... section":\n  --- note: ok\n');
  });

  it("reads pairs without braces, bare keys, empty values and trailing commas", () => {
    expect(expand("a: [^b: 1, c,]\n")).toBe("a:\n  - b: 1\n  - c\n");
    expect(expand('a: {^b, c: , "d":1}\n')).toBe('a:\n  b:\n  c:\n  "d": 1\n');
    expect(expand("a: [^[], {}]\n")).toBe("a:\n  - []\n  - {}\n");
  });

  it("joins the lines of a collection that stays", () => {
    expect(expand("a: {\n  b: ^1,\n  c: [\n    2,\n    3\n  ]\n}\n")).toBe("a:\n  b: 1\n  c: [2, 3]\n");
  });

  it("keeps anchors, tags and the comment behind the collection", () => {
    expect(expand("a: &x [1^, &y {b: 2}] # note\nc: *x\n")).toBe("a: &x # note\n  - 1\n  - &y {b: 2}\nc: *x\n");
    expect(expandAll("a: ^[&y {b: 2}]\nc: *y\n")).toBe("a:\n  - &y\n    b: 2\nc: *y\n");
    expect(expand("--- &x [1^] # note\n")).toBe("--- &x # note\n- 1\n");
    expect(expand("- &x [1^] # note\n- *x\n")).toBe("- &x # note\n  - 1\n- *x\n");
  });

  it("is not offered where it would lose something", () => {
    expect(offered("a: [^1, # one\n  2]\n")).toEqual([]);
    expect(offered("a: # one\n  [^1]\n")).toEqual([]);
    expect(offered("a: [^]\n")).toEqual([]);
    expect(offered("? [a^, b]\n: c\n")).toEqual([]);
    expect(offered("a: [^{b: c}: d]\n")).toEqual([]);
    expect(offered("a: ['x^\n  y']\n")).toEqual([]);
    expect(offered("a: {{ .Values^.b }}\n")).toEqual([]);
    expect(offered("a: [^1, 2\n")).toEqual([]);
    expect(offered("a: [^1]\n", true)).toEqual([]);
  });
});

describe("YAML Inline collection", () => {
  it("inlines a sequence and a mapping with everything in them", () => {
    expect(inline("ports:\n  - 80\n  - ^443\nx: 1\n")).toBe("ports: [80, 443]\nx: 1\n");
    expect(inline("^a:\n  b:\n  - 1\n  - c: 2\n    d: [3]\n  e:\nf: 1\n")).toBe(
      "a: {b: [1, {c: 2, d: [3]}], e: null}\nf: 1\n",
    );
  });

  it("inlines an item of a sequence", () => {
    expect(inline("a:\n  - x: ^1\n    y: 2\n  - z\n")).toBe("a:\n  - {x: 1, y: 2}\n  - z\n");
  });

  it("quotes what flow style would split", () => {
    expect(inline('a:\n  - ^b, c\n  - it\'s {d}\n  - "e, f"\n  - http://g:1\n')).toBe(
      "a: ['b, c', 'it''s {d}', \"e, f\", http://g:1]\n",
    );
  });

  it("keeps anchors, tags, aliases and the comment behind the key", () => {
    expect(inline("a: &x\n  - ^1\n  - &y\n    b: 2\nc: *x\n")).toBe("a: &x [1, &y {b: 2}]\nc: *x\n");
    expect(inline("a: # note\n  - ^1\n")).toBe("a: [1] # note\n");
  });

  it("undoes Expand collection", () => {
    const text = "a: {b: [1, 2], c: {d: x}}\n";
    expect(inline(`^${expandAll(text.replace("{b", "^{b"))}`)).toBe(text);
  });

  it("is not offered where it would lose something", () => {
    expect(offered("a:\n  - ^1 # one\n  - 2\n")).toEqual([]);
    expect(offered("a:\n  - ^1\n  - 2 # two\n")).toEqual([]);
    expect(offered("a:\n  ^b: |\n    text\n")).toEqual([]);
    expect(offered("a:\n  ^b: x\n    y\n")).toEqual([]);
    expect(offered("a:\n  ? ^b\n  : c\n")).toEqual([]);
    expect(offered("^a: 1\nb: 2\n")).toEqual([]);
    expect(offered("h:\n  -w:\n  b: ^1\n")).toEqual([]);
    expect(offered('h:\n  -w: 1\n  "p: q": ^1\n')).toEqual([]);
    expect(offered('h:\n  ?w: a\n  "p: q"^:\n    - 1\n')).toEqual([]);
    expect(offered("r:\n  -v: [^1]\n")).toEqual([]);
    expect(offered("a:\n  - ^1\n  - [2\n")).toEqual([]);
  });
});

it("is among the context actions of a YAML file", async () => {
  await ensureLanguageSemantics("yaml");
  const view = open("a: [^1]\n");
  expect(languageSemantics("yaml")!.intentions!(view).map((i) => i.label)).toEqual(["Expand collection"]);
  view.destroy();
});

it("keeps the data of random documents", () => {
  let seed = 7;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const scalars = ["1", "x", "a b", "'q, r'", '"s: t"', "~", "true", "-1", "u#v", "http://w:8", "2020-01-02", ".5"];
  const flow = (depth: number): string => {
    const kind = depth > 3 ? 0 : next(4);
    if (kind < 2) return scalars[next(scalars.length)]!;
    const parts = Array.from({ length: next(4) }, (_, i) => (kind === 2 ? "" : `k${i}: `) + flow(depth + 1));
    return kind === 2 ? `[${parts.join(", ")}]` : `{${parts.join(next(2) ? ", " : ",\n      ")}}`;
  };
  let applied = 0;
  for (let i = 0; i < 400; i++) {
    const text = `a: ${flow(0)}\nb:\n  - ${flow(0)}\n  - c: ${flow(1)}\n    d: 1\n`;
    const caret = next(text.length);
    for (let label of offered(`${text.slice(0, caret)}^${text.slice(caret)}`)) {
      let now = apply(label, `${text.slice(0, caret)}^${text.slice(caret)}`);
      applied++;
      label = "Inline collection";
      for (const key of ["a:", "b:"]) {
        const marked = now.replace(new RegExp(`^${key}`, "m"), `^${key}`);
        if (offered(marked).includes(label)) now = apply(label, marked);
      }
    }
  }
  expect(applied).toBeGreaterThan(200);
}, 30_000);
