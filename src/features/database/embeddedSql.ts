/**
 * SQL embedded in another language's file (a MyBatis mapper's statements, SQL strings in C#):
 * coloured over the host language's colours in the bound data source's dialect (the scheme's SQL
 * page, on the injected fragment's background), with the SQL file's tools — completion,
 * inspections, Go to Declaration and Quick Documentation — against the file's data source (its SQL
 * resolution scope, or the project's only data source).
 */
import { highlightingFor } from "@codemirror/language";
import {
  countColumn,
  EditorState,
  Prec,
  RangeSetBuilder,
  StateEffect,
  type Extension,
  type Line,
  type Text,
} from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { tags, type Tag } from "@lezer/highlight";
import { completionSource } from "./console";
import { CLAUSE_WORDS, DATA_TYPES, isReserved, sqlDriverOf, type SqlDriver } from "./sql/dialect";
import type { Token } from "./sql/lexer";
import { SqlResolver } from "./sql/resolve";
import { sqlSupport, type SqlText } from "./sqlSupport";
import { consoleSource, sourceById, useDatabase } from "./store";

/** The SQL of a file, as one text the SQL tools read. */
export interface EmbeddedSql {
  /** The file's text with only SQL left (same length, so offsets are the file's own). */
  text: string;
  /** The SQL text taken from the file, as ranges of offsets: the positions the SQL tools apply to. */
  segments: Array<{ from: number; to: number }>;
}

/** Whether offset `pos` is in (or right after) the file's SQL text. */
export const inEmbeddedSql = (sql: EmbeddedSql, pos: number): boolean =>
  sql.segments.some((s) => pos >= s.from && pos <= s.to);

/** The file's data source (and so its dialect) changed: colour the statements again. */
const recolour = StateEffect.define<null>();

/** The SQL text, in the colours of the scheme's SQL page. */
const fragment = Decoration.mark({ class: "cm-embedded-sql", attributes: { "data-language": "SQL" } });

const BAND = "cm-embedded-sql-band";

/**
 * The injected fragment's background on a line, as JetBrains paints it: solid over the line's height,
 * from the SQL's first column to its end, or to the right edge (`to` null) where the SQL goes on.
 * Columns, not offsets: a tab is as wide as the editor shows it.
 */
function band(from: number, to: number | null): Decoration {
  const end = to === null ? "100%" : `${to}ch`;
  return Decoration.line({ class: BAND, attributes: { style: `--sql-from: ${from}ch; --sql-to: ${end}` } });
}

/** Token marks by class (a handful), made once: rebuilding on scroll then reuses them. */
const marks = new Map<string, Decoration>();
const markOf = (cls: string) => {
  let d = marks.get(cls);
  if (!d) marks.set(cls, (d = Decoration.mark({ class: cls })));
  return d;
};

/** A colour of the scheme's SQL page, else of the Language Defaults token `parent`. */
const nameStyle = (token: string, parent: string) => {
  const v = (suffix: string, fallback: string) =>
    `var(--syn-${token}${suffix}, var(--syn-${parent}${suffix}, ${fallback}))`;
  return { color: v("", "inherit"), fontWeight: v("-bold", "inherit"), fontStyle: v("-italic", "inherit") };
};

const theme = EditorView.baseTheme({
  ".cm-embedded-sql": { color: "var(--fg-editor)" },
  [`.${BAND}`]: {
    backgroundImage:
      "linear-gradient(to right, transparent var(--sql-from), var(--bg-injected-fragment, transparent) var(--sql-from), var(--bg-injected-fragment, transparent) var(--sql-to), transparent var(--sql-to))",
    backgroundOrigin: "content-box",
    backgroundRepeat: "no-repeat",
  },
  ".cm-sql-table": nameStyle("sql-table", "type"),
  ".cm-sql-column": nameStyle("sql-column", "property"),
  ".cm-sql-alias": nameStyle("sql-alias", "variable"),
});

const NAME_CLASS = { table: "cm-sql-table", column: "cm-sql-column", alias: "cm-sql-alias" } as const;

const typeWords = new Map<SqlDriver, Set<string>>();
/** The dialect's data type names, upper-cased: coloured as keywords. */
function typesOf(driver: SqlDriver): Set<string> {
  let words = typeWords.get(driver);
  if (!words) typeWords.set(driver, (words = new Set(DATA_TYPES[driver].map((t) => t.toUpperCase()))));
  return words;
}

type Run = [from: number, to: number, decoration: Decoration];

/**
 * The colours of the SQL, clipped to the file's own SQL text (the words standing in for the host's
 * parts are not shown): keywords, literals and comments by the highlighter, names by what they are.
 */
function sqlTokens(state: EditorState, sql: EmbeddedSql, driver: SqlDriver): Run[] {
  const resolver = new SqlResolver(sql.text, driver, null);
  const words = typesOf(driver);
  const style = (tag: Tag) => highlightingFor(state, [tag]) ?? "";
  const out: Array<[number, number, string]> = [];
  const names = new Map(resolver.names().map((n) => [n.from, NAME_CLASS[n.kind]]));
  const toks = resolver.lexed.tokens;
  // Not a name: a literal, a function call, a keyword or plain text.
  const classOf = (t: Token, i: number): string => {
    if (t.kind === "string") return style(tags.string);
    if (t.kind === "number") return style(tags.number);
    if (t.kind !== "word") return "";
    const reserved = isReserved(t.text, driver);
    const next = toks[i + 1];
    if (!reserved && next?.kind === "punct" && next.text === "(" && next.from === t.to)
      return style(tags.function(tags.variableName));
    return reserved || CLAUSE_WORDS.has(t.upper) || words.has(t.upper) ? style(tags.keyword) : "";
  };
  toks.forEach((t, i) => {
    const cls = names.get(t.from) ?? classOf(t, i);
    if (cls) out.push([t.from, t.to, cls]);
  });
  for (const c of resolver.lexed.comments) out.push([c.from, c.to, style(tags.comment)]);
  out.sort((a, b) => a[0] - b[0]);
  // Tokens and segments are both in order: one pass clips each token to the segments it spans.
  const runs: Run[] = [];
  let first = 0;
  for (const [a, b, cls] of out) {
    while (first < sql.segments.length && sql.segments[first]!.to <= a) first++;
    for (let i = first; i < sql.segments.length && sql.segments[i]!.from < b; i++) {
      const from = Math.max(a, sql.segments[i]!.from);
      const to = Math.min(b, sql.segments[i]!.to);
      if (from < to) runs.push([from, to, markOf(cls)]);
    }
  }
  return runs;
}

/** The background band of each line the SQL is on, by the line's start. */
function fragmentBands(doc: Text, segments: EmbeddedSql["segments"], tabSize: number): Run[] {
  const spans = new Map<number, { from: number; to: number | null }>();
  const column = (line: Line, pos: number) => countColumn(line.text, tabSize, pos - line.from);
  const add = (line: Line, from: number, to: number | null) => {
    const s = spans.get(line.from);
    if (!s) spans.set(line.from, { from, to });
    else {
      s.from = Math.min(s.from, from);
      s.to = s.to === null || to === null ? null : Math.max(s.to, to);
    }
  };
  segments.forEach((s, i) => {
    const next = segments[i + 1];
    // Whitespace (line breaks, a raw string's indentation) up to the next text: one fragment.
    const goesOn =
      !!next && !doc.sliceString(s.to, next.from).trim() && doc.lineAt(next.from).from > doc.lineAt(s.to).from;
    const first = doc.lineAt(s.from).number;
    const last = doc.lineAt(s.to).number;
    for (let n = first; n <= last; n++) {
      const line = doc.line(n);
      add(line, n === first ? column(line, s.from) : 0, n === last && !goesOn ? column(line, s.to) : null);
    }
    if (goesOn) {
      const nextLine = doc.lineAt(next.from);
      const from = column(nextLine, next.from);
      for (let n = last + 1; n < nextLine.number; n++) add(doc.line(n), from, null);
    }
  });
  return [...spans].map(([at, s]): Run => [at, at, band(s.from, s.to)]).sort((a, b) => a[0] - b[0]);
}

/** Syntax colours of the SQL, in the bound data source's dialect (else `fallback`), over the host's colours. */
function sqlColours(path: string, sqlOf: (doc: Text) => EmbeddedSql | null, fallback: SqlDriver): Extension {
  // Per text, as colouring analyses every name: scrolling reuses it.
  const coloured = new WeakMap<EmbeddedSql, { driver: SqlDriver; tokens: Run[]; bands: Run[]; tabSize: number }>();
  const build = (view: EditorView): DecorationSet => {
    const sql = sqlOf(view.state.doc);
    if (!sql?.segments.length) return Decoration.none;
    const source = sourceById(consoleSource(path));
    const driver = source ? sqlDriverOf(source) : fallback;
    const { tabSize } = view.state;
    let c = coloured.get(sql);
    if (c?.driver !== driver || c.tabSize !== tabSize) {
      const tokens = c?.driver === driver ? c.tokens : sqlTokens(view.state, sql, driver);
      const bands = c?.tabSize === tabSize ? c.bands : fragmentBands(view.state.doc, sql.segments, tabSize);
      coloured.set(sql, (c = { driver, tokens, bands, tabSize }));
    }
    const builder = new RangeSetBuilder<Decoration>();
    for (const { from, to } of view.visibleRanges) {
      const runs: Run[] = [
        ...c.bands.filter(([at]) => at >= from && at <= to),
        ...sql.segments
          .filter((s) => s.to > from && s.from < to)
          .map((s): Run => [Math.max(s.from, from), Math.min(s.to, to), fragment]),
        ...c.tokens
          .filter((r) => r[1] > from && r[0] < to)
          .map(([a, b, d]): Run => [Math.max(a, from), Math.min(b, to), d]),
      ];
      // A line's band, then the fragment, so a token's colour nests inside it.
      const rank = (d: Decoration) => (d === fragment ? 1 : d.spec.class === BAND ? 0 : 2);
      runs.sort((x, y) => x[0] - y[0] || rank(x[2]) - rank(y[2]));
      for (const [f, t, d] of runs) builder.add(f, t, d);
    }
    return builder.finish();
  };
  // Above the syntax highlighter (itself high): its marks nest inside the host's string colour, so theirs win.
  return Prec.highest(
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        private stop: () => void;
        private closed = false;
        constructor(readonly view: EditorView) {
          this.decorations = build(view);
          // Another data source may mean another dialect.
          this.stop = useDatabase.subscribe((s, prev) => {
            if (s.sources !== prev.sources || s.consoles !== prev.consoles)
              queueMicrotask(() => {
                if (!this.closed) view.dispatch({ effects: recolour.of(null) });
              });
          });
        }
        update(u: ViewUpdate) {
          if (
            u.docChanged ||
            u.viewportChanged ||
            u.startState.tabSize !== u.state.tabSize ||
            u.transactions.some((tr) => tr.effects.some((e) => e.is(recolour)))
          )
            this.decorations = build(u.view);
        }
        destroy() {
          this.closed = true;
          this.stop();
        }
      },
      { decorations: (v) => v.decorations },
    ),
  );
}

/**
 * The SQL support of file `path`, whose SQL `extract` finds (null: none, the extension is inert).
 * Without a bound data source the SQL is coloured in dialect `fallback`.
 */
export function embeddedSqlExtension(
  path: string,
  extract: (text: string) => EmbeddedSql | null,
  fallback: SqlDriver = "sqlite",
): Extension {
  const cache = new WeakMap<Text, EmbeddedSql | null>();
  const sqlOf = (doc: Text) => {
    let sql = cache.get(doc);
    if (sql === undefined) cache.set(doc, (sql = extract(doc.toString())));
    return sql;
  };
  const text: SqlText = {
    text: (state) => sqlOf(state.doc)?.text ?? " ".repeat(state.doc.length),
    at: (state, pos) => {
      const sql = sqlOf(state.doc);
      return !!sql && inEmbeddedSql(sql, pos);
    },
  };
  return [
    theme,
    sqlColours(path, sqlOf, fallback),
    EditorState.languageData.of(() => [{ openideaCompletion: completionSource(path, text) }]),
    sqlSupport(path, text),
  ];
}
