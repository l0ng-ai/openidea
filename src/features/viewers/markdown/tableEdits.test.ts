import { afterEach, describe, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { markdownSupport } from "@/editor/core/cm/markdown";
import { reformatTableIntentions } from "./reformatTable";
import { tableEditIntentions } from "./tableEdits";

const LEFT = "Insert column to the left";
const RIGHT = "Insert column to the right";
const COLUMN = "Remove column";
const ROW = "Remove row";

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
});

/** An editor on `lines` with the caret at `^`. */
function open(lines: string[], extensions: Extension = []) {
  view?.destroy();
  const text = lines.join("\n");
  view = new EditorView({
    state: EditorState.create({
      doc: text.replace("^", ""),
      selection: { anchor: text.indexOf("^") },
      extensions: [markdownSupport(() => null), history(), extensions],
    }),
  });
  return view;
}

const offered = (lines: string[], extensions?: Extension) =>
  tableEditIntentions(open(lines, extensions)).map((i) => i.label);

/** The lines after the action, with the caret as `^`. */
function apply(label: string, ...lines: string[]) {
  const v = open(lines);
  void tableEditIntentions(v)
    .find((i) => i.label === label)!
    .run();
  const { head } = v.state.selection.main;
  const text = v.state.doc.toString();
  return `${text.slice(0, head)}^${text.slice(head)}`.split("\n");
}

describe("Markdown table edits", () => {
  it("inserts an empty column on either side and keeps the caret in its cell", () => {
    const lines = ["| a   |   b |", "| :-- | --: |", "| 1^   |   2 |"];
    expect(apply(LEFT, ...lines)).toEqual(["|     | a   |   b |", "| --- | :-- | --: |", "|     | 1^   |   2 |"]);
    expect(reformatTableIntentions(view!)).toEqual([]);
    expect(apply(RIGHT, ...lines)).toEqual(["| a   |     |   b |", "| :-- | --- | --: |", "| 1^   |     |   2 |"]);
    expect(reformatTableIntentions(view!)).toEqual([]);
  });

  it("keeps a caret next to a pipe in its cell", () => {
    expect(apply(LEFT, "|a|^b|", "|-|-|")).toEqual(["|a|     |^b|", "|-| --- |-|"]);
    expect(apply(RIGHT, "|a|b^|", "|-|-|")).toEqual(["|a|b^|     |", "|-|-| --- |"]);
  });

  it("removes a column and leaves the caret in the next cell, or the previous one from the last", () => {
    const [head, line] = ["|a|b|c|", "|:-|:-:|-:|"];
    expect(apply(COLUMN, head, line, "|^1|2|3|")).toEqual(["|b|c|", "|:-:|-:|", "|^2|3|"]);
    expect(apply(COLUMN, head, line, "|1|2^|3|")).toEqual(["|a|c|", "|:-|-:|", "|1|^3|"]);
    expect(apply(COLUMN, head, line, "|1|2|^3|")).toEqual(["|a|b|", "|:-|:-:|", "|1|2^|"]);
  });

  it("works from the header and the delimiter row", () => {
    expect(apply(COLUMN, "|^a|b|", "|-|-|", "|1|2|")).toEqual(["|^b|", "|-|", "|2|"]);
    expect(apply(COLUMN, "|a|b|", "|-|^-|", "|1|2|")).toEqual(["|a|", "|-^|", "|1|"]);
  });

  it("changes short and long rows without moving a value to another column", () => {
    const lines = ["|a|b^|c|", "|-|-|-|", "|1|", "|1|2|", "|1|2|3|4|", "||"];
    expect(apply(LEFT, ...lines).slice(2)).toEqual(["|1|     |", "|1|     |2|", "|1|     |2|3|4|", "||     |"]);
    expect(apply(RIGHT, ...lines).slice(2)).toEqual(["|1|", "|1|2|     |", "|1|2|     |3|4|", "||"]);
    expect(apply(COLUMN, ...lines).slice(2)).toEqual(["|1|", "|1|", "|1|3|4|", "||"]);
    expect(apply(COLUMN, "|^a|b|", "|-|-|", "|1|", "|1|2|").slice(2)).toEqual(["| |", "|2|"]);
  });

  it("finds columns where Markdown does: not at an escaped pipe, but inside code", () => {
    expect(apply(COLUMN, "|a|b|", "|-|-|", "|x\\|^y|z|")[2]).toBe("|^z|");
    expect(apply(COLUMN, "|a|b|", "|-|-|", "|`r|^s`|")[2]).toBe("|`r^|");
  });

  it("removes a row with the caret in the same place of the next one, or the one above", () => {
    const table = ["|a|b|", "|-|-|"];
    expect(apply(ROW, ...table, "|1|^2|", "|3|4|", "", "text")).toEqual([...table, "|3|^4|", "", "text"]);
    expect(apply(ROW, ...table, "|1|2|", "|3|4^|", "", "text")).toEqual([...table, "|1|2^|", "", "text"]);
    expect(apply(ROW, ...table, "|long|row^|")).toEqual(["|a|b|", "|-|-|^"]);
    expect(apply(ROW, "a|b", "-|-", "^1|2", "3|4")).toEqual(["a|b", "-|-", "^3|4"]);
  });

  it("doesn't put the caret inside an emoji or a combined character", () => {
    const table = ["|a|b|", "|-|-|"];
    for (const text of ["🚀", "e\u0301", "👩‍💻"]) {
      expect(apply(ROW, ...table, "|a^bc|", `|${text}x|`).at(-1)).toBe(`|^${text}x|`);
    }
    expect(apply(ROW, ...table, "^|1|2|", "|3|4|").at(-1)).toBe("^|3|4|");
  });

  it("works with a selection in one cell or row only", () => {
    const labels = (anchor: number, head: number) => {
      const v = open(["^|a|b|", "|-|-|", "|1|2|", "|3|4|"]);
      v.dispatch({ selection: { anchor, head } });
      return tableEditIntentions(v).map((i) => i.label);
    };
    expect(labels(13, 14)).toEqual([LEFT, RIGHT, COLUMN, ROW]);
    expect(labels(14, 13)).toEqual([LEFT, RIGHT, COLUMN, ROW]);
    // Two cells, then the whole line with its line break, then two rows from either end.
    expect(labels(13, 16)).toEqual([ROW]);
    expect(labels(12, 18)).toEqual([]);
    expect(labels(13, 19)).toEqual([]);
    expect(labels(19, 13)).toEqual([]);
  });

  it("keeps the markers of quotes and lists", () => {
    const quote = ["> |a|b|", "> |-|-|", "> |1|^2|", "> |3|4|"];
    expect(apply(COLUMN, ...quote)).toEqual(["> |a|", "> |-|", "> |1^|", "> |3|"]);
    expect(apply(ROW, ...quote)).toEqual(["> |a|b|", "> |-|-|", "> |3|^4|"]);
    expect(apply(LEFT, "- |^a|", "  |-|", "  |1|")).toEqual(["- |     |^a|", "  | --- |-|", "  |     |1|"]);
  });

  it("changes only the table when text follows it without a blank line", () => {
    const code = "    x = p | q";
    expect(apply(COLUMN, "|a|^b|", "|-|-|", "|1|2|", code)).toEqual(["|a^|", "|-|", "|1|", code]);
    expect(apply(ROW, "|a|b|", "|-|-|", "|1|^2|", code)).toEqual(["|a|b|", "|-|^-|", code]);
    expect(offered(["|a|b|", "|-|-|", "    x = p ^| q"])).toEqual([]);
  });

  it("is offered only where it applies", () => {
    expect(offered(["|a|b|", "|-|-|", "|^1|2|"])).toEqual([LEFT, RIGHT, COLUMN, ROW]);
    expect(offered(["|^a|b|", "|-|-|", "|1|2|"])).toEqual([LEFT, RIGHT, COLUMN]);
    // The last column stays.
    expect(offered(["|a|", "|-|", "|^1|"])).toEqual([LEFT, RIGHT, ROW]);
    // Outside the outer pipes and past the last column there is no column.
    expect(offered(["|a|b|", "|-|-|", "^|1|2|"])).toEqual([ROW]);
    expect(offered(["|a|b|", "|-|-|", "|1|2|^"])).toEqual([ROW]);
    expect(offered(["|a|b|", "|-|-|", "|1|2|^3|"])).toEqual([ROW]);
    // Without the outer pipes, Reformat table comes first.
    expect(offered(["a|b", "-|-", "^1|2"])).toEqual([ROW]);
    expect(offered(["|a|b|", "|-|-|", "|^1|2|", "3|4"])).toEqual([ROW]);
    expect(offered(["^text", "", "|a|b|", "|-|-|"])).toEqual([]);
    expect(offered(["```", "|^a|b|", "|-|-|", "```"])).toEqual([]);
    expect(offered(["|a|b|", "|-|-|", "|^1|2|"], EditorState.readOnly.of(true))).toEqual([]);
  });

  it("is undone in one step", () => {
    for (const label of [LEFT, RIGHT, COLUMN, ROW]) {
      apply(label, "|a|b|", "|-|-|", "|^1|2|");
      undo(view!);
      expect(view!.state.doc.toString()).toBe("|a|b|\n|-|-|\n|1|2|");
    }
  });

  it("edits the table as it is when the action runs", () => {
    const v = open(["|a|b|", "|-|-|", "|^1|2|"]);
    const remove = tableEditIntentions(v).find((i) => i.label === COLUMN)!;
    v.dispatch({ changes: { from: 1, insert: "long " } });
    void remove.run();
    expect(v.state.doc.toString()).toBe("|b|\n|-|\n|2|");
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: "text" } });
    void remove.run();
    expect(v.state.doc.toString()).toBe("text");
  });
});
