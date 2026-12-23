import { afterEach, describe, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { markdownSupport } from "@/editor/core/cm/markdown";
import { reformatTableIntentions } from "./reformatTable";

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
});

/** An editor on `lines` with the caret at `^` (the start without one). */
function open(lines: string[], extensions: Extension = []) {
  view?.destroy();
  const text = lines.join("\n");
  view = new EditorView({
    state: EditorState.create({
      doc: text.replace("^", ""),
      selection: { anchor: Math.max(0, text.indexOf("^")) },
      extensions: [markdownSupport(() => null), history(), extensions],
    }),
  });
  return view;
}

const offered = (lines: string[], extensions?: Extension) =>
  reformatTableIntentions(open(lines, extensions)).map((i) => i.label);

/** The lines after Reformat table, with the caret as `^` when `lines` has one. */
function reformat(...lines: string[]) {
  const v = open(lines);
  void reformatTableIntentions(v)[0]!.run();
  const text = v.state.doc.toString();
  const { head } = v.state.selection.main;
  return (lines.join("\n").includes("^") ? `${text.slice(0, head)}^${text.slice(head)}` : text).split("\n");
}

describe("Reformat table", () => {
  it("lines the columns up by their alignment", () => {
    expect(reformat("|Name|Left|Center|Right|", "|-|:-|:-:|-:|", "|a|b|c|1|", "| longer |   x| yy |1000000|")).toEqual([
      "| Name   | Left | Center |   Right |",
      "| ------ | :--- | :----: | ------: |",
      "| a      | b    |   c    |       1 |",
      "| longer | x    |   yy   | 1000000 |",
    ]);
  });

  it("adds the outer pipes and the cells a short row lacks", () => {
    expect(reformat("a | b", "--- | ---", "1", "||", "|", "1 | 2")).toEqual([
      "| a   | b   |",
      "| --- | --- |",
      "| 1   |     |",
      "|     |     |",
      "|     |     |",
      "| 1   | 2   |",
    ]);
  });

  it("keeps the cells past the last column", () => {
    expect(reformat("|a|b|", "|-|-|", "|1|2|3||4|", "|1|2|")).toEqual([
      "| a   | b   |",
      "| --- | --- |",
      "| 1   | 2   | 3 |  | 4 |",
      "| 1   | 2   |",
    ]);
  });

  it("splits cells where Markdown does: not at an escaped pipe, but inside code", () => {
    expect(reformat("|a|b|", "|-|-|", "|x\\|y|`p\\|q`|", "|`r|s`|")).toEqual([
      "| a    | b      |",
      "| ---- | ------ |",
      "| x\\|y | `p\\|q` |",
      "| `r   | s`     |",
    ]);
  });

  it("counts wide characters and emoji as two columns", () => {
    expect(reformat("|名前|b|", "|-|-|", "|x|🚀|", "|e\u0301|y|")).toEqual([
      "| 名前 | b   |",
      "| ---- | --- |",
      "| x    | 🚀  |",
      "| e\u0301    | y   |",
    ]);
  });

  it("keeps a no-break space, which is text in a cell", () => {
    expect(reformat("|a|b|", "|-|-|", "|\u00a0|2|")[2]).toBe("| \u00a0   | 2   |");
  });

  it("keeps the markers of a quote or a list and the text around the table", () => {
    expect(reformat("> text", ">", "> |^a|b|", "> |-|-|", "> |1|2|", "", "|x|y|", "|-|-|")).toEqual([
      "> text",
      ">",
      "> | ^a   | b   |",
      "> | --- | --- |",
      "> | 1   | 2   |",
      "",
      "|x|y|",
      "|-|-|",
    ]);
    expect(reformat("- a|b", "  -|-", "  1|2^", "- next")).toEqual([
      "- | a   | b   |",
      "  | --- | --- |",
      "  | 1   | 2^   |",
      "- next",
    ]);
  });

  it("stops where Markdown ends the table without a blank line", () => {
    const code = ["|a|b|", "|-|-|", "|1|2|", "    x = p | q", "|3|4|"];
    expect(reformat(...code)).toEqual(["| a   | b   |", "| --- | --- |", "| 1   | 2   |", ...code.slice(3)]);
    expect(reformat("> |a|b|", "> |-|-|", "> |1|2|", "See the notes below.")).toEqual([
      "> | a   | b   |",
      "> | --- | --- |",
      "> | 1   | 2   |",
      "See the notes below.",
    ]);
    expect(reformat("- |a|b|", "  |-|-|", "  |1|2|", "See the notes below.").at(-1)).toBe("See the notes below.");
    for (const item of ["2. x | y", "*"])
      expect(reformat("|a|b|", "|-|-|", "|1|2|", item)).toEqual([
        "| a   | b   |",
        "| --- | --- |",
        "| 1   | 2   |",
        item,
      ]);
    expect(offered(["|a|b|", "|-|-|", "    x = p ^| q"])).toEqual([]);
    expect(offered(["> |a|b|", "> |-|-|", "See ^below."])).toEqual([]);
  });

  it("finds the rows of tables nested in lists and quotes", () => {
    expect(reformat("1. text", "", "   > - x", "   >", "   >   a^|b", "   >   -|-", "   >   1|2")).toEqual([
      "1. text",
      "",
      "   > - x",
      "   >",
      "   >   | a^   | b   |",
      "   >   | --- | --- |",
      "   >   | 1   | 2   |",
    ]);
    expect(reformat("-   > |a|b|", "    > |-|-|", "    > |1|2|")).toEqual([
      "-   > | a   | b   |",
      "    > | --- | --- |",
      "    > | 1   | 2   |",
    ]);
  });

  it.each([2, 4, 8])("reads tabs as Markdown does with a tab size of %i", (size) => {
    const formatted = (...lines: string[]) => {
      const v = open(lines, EditorState.tabSize.of(size));
      void reformatTableIntentions(v)[0]!.run();
      return v.state.doc.toString().split("\n");
    };
    expect(formatted("|a|b|", "|-|-|", "\tx = p | q")).toEqual(["| a   | b   |", "| --- | --- |", "\tx = p | q"]);
    for (const [first, rest] of [
      ["1. x\n\n\t^", "\t"],
      ["-\t", "\t"],
      [">\t", ">\t"],
    ] as const)
      expect(formatted(`${first}|a|b|`, `${rest}|-|-|`, `${rest}|1|2|`).slice(-3)).toEqual([
        `${first.split("\n").at(-1)!.replace("^", "")}| a   | b   |`,
        `${rest}| --- | --- |`,
        `${rest}| 1   | 2   |`,
      ]);
  });

  it("leaves the caret in its cell", () => {
    expect(reformat("|abc|b|", "|-|-|", "|1|tw^o|")[2]).toBe("| 1   | tw^o |");
    expect(reformat("|abc|b|", "|-|-|", "|1|^|")[2]).toBe("| 1   | ^    |");
  });

  it("works from any row, indented tables included, and is undone in one step", () => {
    const lines = ["  |a|b|", "  |-|-|", "  |1|2|"];
    for (let i = 0; i < lines.length; i++) {
      expect(
        reformat(...lines.map((line, j) => (i === j ? `^${line}` : line)))
          .join("\n")
          .replace("^", ""),
      ).toBe("  | a   | b   |\n  | --- | --- |\n  | 1   | 2   |");
    }
    undo(view!);
    expect(view!.state.doc.toString()).toBe(lines.join("\n"));
  });

  it("is offered only in a table that isn't formatted yet", () => {
    expect(offered(["|a|b|", "|-|-|"])).toEqual(["Reformat table"]);
    expect(offered(["| a   | b   |", "| --- | --- |", "| 1   |     |"])).toEqual([]);
    expect(offered(["|   a |  b  |", "| --: | :-: |", "|     |     |"])).toEqual([]);
    expect(offered(["^text", "", "|a|b|", "|-|-|"])).toEqual([]);
    expect(offered(["|a|b|", "|-|-|", "^", "text"])).toEqual([]);
    expect(offered(["|a^|b|", "|1|2|"])).toEqual([]);
    expect(offered(["a^|  ", "-|-"])).toEqual([]);
    expect(offered(["```", "|a^|b|", "|-|-|", "```"])).toEqual([]);
    expect(offered(["|a|b|", "|-|-|"], EditorState.readOnly.of(true))).toEqual([]);
  });

  it("reformats the table as it is when the action runs", () => {
    const v = open(["|a|b|", "|-|-|"]);
    const [action] = reformatTableIntentions(v);
    v.dispatch({ changes: { from: 1, insert: "long " } });
    void action!.run();
    expect(v.state.doc.toString()).toBe("| long a | b   |\n| ------ | --- |");
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: "text" } });
    void action!.run();
    expect(v.state.doc.toString()).toBe("text");
  });

  it("gives a result that needs no more formatting", () => {
    reformat("a|b", ":-:|-:", "1", "名前|`x`|extra||");
    expect(reformatTableIntentions(view!)).toEqual([]);
  });
});
