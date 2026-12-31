import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { languages } from "@codemirror/language-data";
import { moveStatementDown, moveStatementUp } from "./editing";

const yaml = await languages.find((l) => l.name === "YAML")!.load();

/** The text after the moves (`u` / `d`); `^` marks the caret. */
function move(text: string, steps: string, after?: (view: EditorView) => void): string {
  const at = text.indexOf("^");
  const view = new EditorView({
    state: EditorState.create({
      doc: text.replace("^", ""),
      selection: { anchor: at },
      extensions: [yaml, history()],
    }),
  });
  for (const step of steps) (step === "u" ? moveStatementUp : moveStatementDown)(view);
  after?.(view);
  const { doc, selection } = view.state;
  const out = doc.sliceString(0, selection.main.head) + "^" + doc.sliceString(selection.main.head);
  view.destroy();
  return out;
}

const SERVICES = "services:\n  web:\n    image: a\n    ports: 80\n  d^b:\n    image: b\n\n  cache: c\n";

describe("Move Statement in YAML", () => {
  it("moves a key with its nested block past the whole neighbouring entry", () => {
    const up = "services:\n  d^b:\n    image: b\n  web:\n    image: a\n    ports: 80\n\n  cache: c\n";
    expect(move(SERVICES, "u")).toBe(up);
    expect(move(up, "d")).toBe(SERVICES);
    expect(move(SERVICES, "d")).toBe(
      "services:\n  web:\n    image: a\n    ports: 80\n  cache: c\n\n  d^b:\n    image: b\n",
    );
  });

  it("moves a one-line key past a nested block, not into it", () => {
    expect(move("^a: 1\nb:\n  c: 2\n  d: 3\n", "d")).toBe("b:\n  c: 2\n  d: 3\n^a: 1\n");
    expect(move("b:\n  c: 2\n  d: 3\n^a: 1\n", "u")).toBe("^a: 1\nb:\n  c: 2\n  d: 3\n");
  });

  it("moves a sequence item whole from its dash line", () => {
    const text = "steps:\n  - na^me: x\n    run: 1\n  - name: y\n    run: 2\n";
    const down = "steps:\n  - name: y\n    run: 2\n  - na^me: x\n    run: 1\n";
    expect(move(text, "d")).toBe(down);
    expect(move(down, "u")).toBe(text);
  });

  it("moves a sequence that is not indented under its key together with the key", () => {
    expect(move("^a:\n- 1\n- 2\nb: 3\n", "d")).toBe("b: 3\n^a:\n- 1\n- 2\n");
  });

  it("swaps with a key that shares its line with the dash", () => {
    expect(move("- name: x\n  r^un: 1\n- 2\n", "u")).toBe("- r^un: 1\n  name: x\n- 2\n");
    expect(move("- - a\n  - ^b\n", "u")).toBe("- - ^b\n  - a\n");
  });

  it("keeps the caret in the indentation at its column", () => {
    expect(move("a:\n  b: 1\n ^ c:\n    d: 2\n", "u")).toBe("a:\n ^ c:\n    d: 2\n  b: 1\n");
  });

  it("moves the entry around the caret from inside a block scalar or a flow collection", () => {
    expect(move("a: 1\nrun: |\n  # one\n  t^wo\n\nb: 2\n", "u")).toBe("run: |\n  # one\n  t^wo\na: 1\n\nb: 2\n");
    expect(move("a: 1\nb: {c: 1,\n  ^d: 2}\n", "u")).toBe("b: {c: 1,\n  ^d: 2}\na: 1\n");
  });

  it("moves a sequence item from a line below its dash", () => {
    expect(move("- 1\n- # two\n  t^wo\n", "u")).toBe("- # two\n  t^wo\n- 1\n");
  });

  it("takes along the comments above, beside and inside an entry", () => {
    expect(move("a: 1 # one\n# two\n^b:\n  c: 2 # three\n  # d: 4\n\n# free\n\ne: 5\n", "u")).toBe(
      "# two\n^b:\n  c: 2 # three\n  # d: 4\na: 1 # one\n\n# free\n\ne: 5\n",
    );
    expect(move("^a: 1\n# two\nb: 2\n", "d")).toBe("# two\nb: 2\n^a: 1\n");
  });

  it("keeps the comments and blank lines below an empty item out of it", () => {
    expect(move("a:\n  -\n^b:\n  -\n\n# c\nc: 1\n", "d")).toBe("a:\n  -\n# c\nc: 1\n\n^b:\n  -\n");
    expect(move("^-\n# two\n- 2\n", "d")).toBe("# two\n- 2\n^-\n");
    expect(move("^- # one\n  a: 1\n- 2\n", "d")).toBe("- 2\n^- # one\n  a: 1\n");
  });

  it("leaves a comment that programs read at the top of the file", () => {
    for (const top of ["# yaml-language-server: $schema=./s.json\n", "#cloud-config\n"]) {
      expect(move(top + "a: 1\n^b: 2\n", "u")).toBe(top + "^b: 2\na: 1\n");
      expect(move(top + "^a: 1\nb: 2\n", "d")).toBe(top + "b: 2\n^a: 1\n");
    }
  });

  it("moves whitespace-only content with a block scalar", () => {
    const before = "a: |\n  x\n   \n^b: 1\n";
    const after = "^b: 1\na: |\n  x\n   \n";
    expect(move(before, "u")).toBe(after);
    expect(move(after, "d")).toBe(before);
  });

  it("keeps the blank lines that a block scalar's `+` makes part of its value", () => {
    expect(move("a: |+\n  x\n\n\n^b: 1\n", "u")).toBe("^b: 1\na: |+\n  x\n\n\n");
    expect(move("a: 1\n^b: |+\n  x\n", "u")).toBe("^b: |+\n  x\na: 1\n");
    expect(move("a: |\n  x\n\n\n^b: 1\n", "u")).toBe("^b: 1\n\n\na: |\n  x\n");
  });

  it("keeps a comment with its entry on the way back", () => {
    for (const text of ["a: 1\n# two\n# 2\n^b: 2\n", "#cloud-config\na: 1\n# two\n^b: 2\n"])
      expect(move(text, "ud")).toBe(text);
    expect(move("- a: 1\n  # two\n  ^b: 2\n", "u")).toBe("- # two\n  ^b: 2\n  a: 1\n");
    expect(move("- # two\n  ^b: 2\n  a: 1\n", "d")).toBe("- a: 1\n  # two\n  ^b: 2\n");
  });

  it("reads the `+` of a block scalar from its header, not from a comment", () => {
    expect(move("a: |+ # keep\n  x\n\n^b: 1\n", "u")).toBe("^b: 1\na: |+ # keep\n  x\n\n");
    expect(move("a: | # c+\n  x\n\n^b: 1\n", "u")).toBe("^b: 1\n\na: | # c+\n  x\n");
  });

  it("does not take a string's last line for a comment", () => {
    expect(move('a: "x\n# y"\n^b: 1\n', "u")).toBe('^b: 1\na: "x\n# y"\n');
  });

  it("does not cross a template tag or a conflict marker", () => {
    for (const text of ["m:\n  a: 1\n  {% if x %}\n  ^b: 2\n  {% endif %}\n  c: 3\n", "a: 1\n=======\n^b: 3\n"])
      for (const steps of ["u", "d"]) expect(move(text, steps)).toBe(text);
  });

  it("does nothing next to an explicit key", () => {
    for (const text of ["? a\n^: 1\n? b\n: 2\n", "a: 1\n? b\n^: 2\nc: 3\n", "? # c\n  a\n: 1\n^b: 2\n"]) {
      expect(move(text, "d")).toBe(text);
      expect(move(text, "u")).toBe(text);
    }
    expect(move("a: 1\n? b\n: 2\n^c: 3\n", "u")).toBe("a: 1\n? b\n: 2\n^c: 3\n");
  });

  it("keeps the first and the last entry of a mapping or sequence inside it", () => {
    for (const text of [
      "a:\n  ^b:\n    c: 1\n  d: 2\n",
      "a:\n  - ^b: 1\n    c: 1\n  - 2\ne: 1\n",
      "---\n^a:\n  b: 1\n",
      "a:\n  ^b: 1\n",
      "a:\n- ^b\n",
    ])
      expect(move(text, "u")).toBe(text);
    for (const text of [
      "a:\n  ^b:\n    c: 1\nd:\n  e: 2\n",
      "^a:\n  b: 1\n---\nc: 1\n",
      "a: 1\n^b:\n  c: 1",
      "a:\n  - ^b\nc:\n  d: 1\n",
    ])
      expect(move(text, "d")).toBe(text);
  });

  it("works on the last line without a line break and is undone in one step", () => {
    expect(move("a:\n  b: 1\n^c: 2", "u")).toBe("^c: 2\na:\n  b: 1");
    expect(move("a:\n  b: 1\n^c: 2", "u", (view) => undo(view))).toBe("a:\n  b: 1\n^c: 2");
  });

  it("passes an entry that ends far below the screen", () => {
    const long = "b:\n" + Array.from({ length: 4000 }, (_, i) => `  key${i}: value\n`).join("");
    expect(move("^a: 1\n" + long, "d")).toBe(long + "^a: 1\n");
    expect(move("^a: 1\n" + long + "c: 1\n", "d")).toBe(long + "^a: 1\nc: 1\n");
    expect(move("^a: 1\nc: 1\n" + long.repeat(40), "d")).toBe("c: 1\n^a: 1\n" + long.repeat(40));
  });
});
