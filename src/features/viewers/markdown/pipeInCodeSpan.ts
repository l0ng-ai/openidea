/** IDEA's "Unescaped pipe in code span": `a|b` in a table, where the pipe starts a new cell all the same. */
import { EditorState, type Extension, type Line, type Text } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import type { EditorDocContext } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { MARKDOWN_PIPE_IN_CODE_SPAN_INSPECTION, MARKDOWN_PIPE_IN_CODE_SPAN_PRODUCER } from "@/platform/inspections";
import { markdownInspection, type MarkdownProblem } from "./inspection";

const PARSE_BUDGET_MS = 500;
/** What the row under a table's header looks like. */
const DELIMITER = /^[ \t>]*[|:-][ \t|:-]*$/;

interface Span {
  from: number;
  to: number;
  /** Its unescaped pipes. */
  pipes: number[];
}

/**
 * The code spans of a table row that its pipes cut in two. None when a backtick is left over: then one of them
 * may stand for itself, and the pipe after it be a real border.
 */
function splitCodeSpans(row: string): Span[] {
  const spans: Span[] = [];
  // Outside code, a backslash keeps the next backtick from opening a span.
  const opening = /\\.|(`+)/g;
  for (let open = opening.exec(row); open; open = opening.exec(row)) {
    if (!open[1]) continue;
    const start = opening.lastIndex;
    const close = [...row.slice(start).matchAll(/`+/g)].find(([ticks]) => ticks === open![1]);
    if (!close) return [];
    const end = start + close.index;
    const pipes = [...row.slice(start, end).matchAll(/\\.|\|/g)]
      .filter(([text]) => text === "|")
      .map(({ index }) => start + index);
    opening.lastIndex = end + close[0].length;
    if (pipes.length) spans.push({ from: open.index, to: opening.lastIndex, pipes });
  }
  return spans;
}

const escapePipes = (row: string, spans: readonly Span[]) =>
  spans.flatMap(({ pipes }) => pipes).reduceRight((text, pipe) => `${text.slice(0, pipe)}\\${text.slice(pipe)}`, row);

export async function loadPipesInCodeSpans(): Promise<(doc: Text) => MarkdownProblem[]> {
  const [{ markdownLanguage }, { readTable }, { frontMatter }] = await Promise.all([
    import("@codemirror/lang-markdown"),
    import("./reformatTable"),
    import("./render"),
  ]);
  const parse = (doc: string | Text) => EditorState.create({ doc, extensions: markdownLanguage.extension });
  return (file) => {
    const front = frontMatter(file.toString())?.lines ?? 0;
    const start = front < file.lines ? file.line(front + 1).from : file.length;
    const doc = file.slice(start);
    const state = parse(doc);
    const found: MarkdownProblem[] = [];
    const report = (rowFrom: number, spans: readonly Span[]) => {
      const from = start + rowFrom;
      for (const span of spans)
        found.push({
          from: from + span.from,
          to: from + span.to,
          changes: span.pipes.map((pipe) => ({ from: from + pipe, insert: "\\" })),
        });
    };
    /** A header with a cut code span has more cells than the row below it, so Markdown shows no table at all. */
    const checkHeader = (line: Line, blockFrom: number) => {
      const below = doc.line(line.number + 1);
      if (!DELIMITER.test(below.text)) return;
      const spans = splitCodeSpans(line.text);
      if (!spans.length) return;
      const before = doc.sliceString(blockFrom, line.from);
      const fixed = parse(`${before}${escapePipes(line.text, spans)}\n${below.text}`);
      if (readTable(fixed, before.length)) report(line.from, spans);
    };
    ensureSyntaxTree(state, doc.length, PARSE_BUDGET_MS)?.iterate({
      enter: ({ name, from, to, node }) => {
        if (name === "Table") {
          const table = readTable(state, from);
          // Not the header: with fewer cells than the row below it, there would be no table.
          for (const row of table?.rows.slice(1) ?? []) {
            // In a row with a cell for each column, the backticks may stand for themselves.
            if (row.cells.length > table!.delimiter.cells.length)
              report(row.from, splitCodeSpans(doc.sliceString(row.from, row.to)));
          }
          return false;
        }
        if (name !== "Paragraph") return;
        let block = node;
        while (block.parent?.parent) block = block.parent;
        const last = doc.lineAt(to).number;
        // A table may follow other lines of a paragraph.
        for (let line = doc.lineAt(from); line.number < last; line = doc.line(line.number + 1))
          checkHeader(line, doc.lineAt(block.from).from);
        return false;
      },
    });
    return found;
  };
}

export const pipeInCodeSpanInspection = (context: EditorDocContext): Extension =>
  markdownInspection(context, {
    inspection: MARKDOWN_PIPE_IN_CODE_SPAN_INSPECTION,
    producer: MARKDOWN_PIPE_IN_CODE_SPAN_PRODUCER,
    message: () => tx`In a table, '|' starts a new cell also inside a code span`,
    fix: { id: "markdown.escapePipeInCodeSpan", label: () => tx`Escape '|'` },
    applies: (text) => /`[^`\n]*\|/.test(text) && new RegExp(DELIMITER, "m").test(text),
    load: loadPipesInCodeSpans,
  });
