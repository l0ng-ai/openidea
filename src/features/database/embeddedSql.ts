/**
 * SQL embedded in another language's file (a MyBatis mapper's statements, SQL strings in C# and Go):
 * coloured over the host language's colours in the bound data source's dialect (an injected
 * fragment, as in C# and Go: the scheme's SQL page, on the fragment's background), with the SQL file's tools — completion,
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
import { columnWidth } from "@/editor/core/cm/lineInset";
import { tags, type Tag } from "@lezer/highlight";
import { embeddedCompletionSource } from "./console";
import { CLAUSE_WORDS, DATA_TYPES, isReserved, sqlDriverOf, type SqlDriver } from "./sql/dialect";
import type { Token } from "./sql/lexer";
import { SqlResolver } from "./sql/resolve";
import { inEmbeddedSql, type EmbeddedSql } from "./sql/embedded";
import { sqlSupport, type SqlText } from "./sqlSupport";
import { consoleSource, sourceById, useDatabase } from "./store";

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
  const end = to === null ? "100%" : columnWidth(to);
  return Decoration.line({
    class: BAND,
    attributes: { style: `--sql-from: ${columnWidth(from)}; --sql-to: ${end}` },
  });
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

/** How a run nests among those starting at the same place: a line's band, the fragment, a token. */
const enum Rank {
  Band,
  Fragment,
  Token,
}

type Run = [from: number, to: number, decoration: Decoration, rank: Rank];

/** A token's colour: a highlighter tag or a name's class. */
type Paint = "string" | "number" | "call" | "keyword" | "comment" | (typeof NAME_CLASS)[keyof typeof NAME_CLASS];

const PAINT_TAGS: Partial<Record<Paint, Tag>> = {
  string: tags.string,
  number: tags.number,
  call: tags.function(tags.variableName),
  keyword: tags.keyword,
  comment: tags.comment,
};

/**
 * The colours of one statement, by offset within it: keywords, literals and comments by the
 * highlighter, names by what they are. Statements resolve on their own, so each is coloured once
 * per text and dialect and typing in one leaves the others' colours as they were.
 */
function statementPaints(text: string, driver: SqlDriver): Array<[number, number, Paint]> {
  const resolver = new SqlResolver(text, driver, null);
  const words = typesOf(driver);
  const names = new Map(resolver.names().map((n) => [n.from, NAME_CLASS[n.kind]]));
  const toks = resolver.lexed.tokens;
  // Not a name: a literal, a function call, a keyword or plain text.
  const paintOf = (t: Token, i: number): Paint | null => {
    if (t.kind === "string") return "string";
    if (t.kind === "number") return "number";
    if (t.kind !== "word") return null;
    const reserved = isReserved(t.text, driver);
    const next = toks[i + 1];
    if (!reserved && next?.kind === "punct" && next.text === "(" && next.from === t.to) return "call";
    return reserved || CLAUSE_WORDS.has(t.upper) || words.has(t.upper) ? "keyword" : null;
  };
  const out: Array<[number, number, Paint]> = [];
  toks.forEach((t, i) => {
    const paint = names.get(t.from) ?? paintOf(t, i);
    if (paint) out.push([t.from, t.to, paint]);
  });
  for (const c of resolver.lexed.comments) out.push([c.from, c.to, "comment"]);
  return out.sort((a, b) => a[0] - b[0]);
}

/** The statements of `sql`: as the extractor gives them, else the whole text as one. */
const statementsOf = (sql: EmbeddedSql) => sql.statements ?? [{ from: 0, to: sql.text.length }];

/**
 * The colours of the SQL, clipped to the file's own SQL text (the words standing in for the host's
 * parts are not shown). `cache` holds each statement's colours by dialect and text; it is left
 * holding the current statements only.
 */
function sqlTokens(
  state: EditorState,
  sql: EmbeddedSql,
  driver: SqlDriver,
  cache: Map<string, Array<[number, number, Paint]>>,
): Run[] {
  const highlight = new Map<Paint, string>();
  const classOf = (paint: Paint) => {
    let cls = highlight.get(paint);
    if (cls === undefined) {
      const tag = PAINT_TAGS[paint];
      highlight.set(paint, (cls = tag ? (highlightingFor(state, [tag]) ?? "") : paint));
    }
    return cls;
  };
  const used = new Map<string, Array<[number, number, Paint]>>();
  const runs: Run[] = [];
  // Tokens and segments are both in order: one pass clips each token to the segments it spans.
  let first = 0;
  for (const st of statementsOf(sql)) {
    const text = sql.text.slice(st.from, st.to);
    const key = `${driver}\0${text}`;
    const paints = used.get(key) ?? cache.get(key) ?? statementPaints(text, driver);
    used.set(key, paints);
    for (const [ra, rb, paint] of paints) {
      const a = st.from + ra;
      const b = st.from + rb;
      const cls = classOf(paint);
      if (!cls) continue;
      while (first < sql.segments.length && sql.segments[first]!.to <= a) first++;
      for (let i = first; i < sql.segments.length && sql.segments[i]!.from < b; i++) {
        const from = Math.max(a, sql.segments[i]!.from);
        const to = Math.min(b, sql.segments[i]!.to);
        if (from < to) runs.push([from, to, markOf(cls), Rank.Token]);
      }
    }
  }
  cache.clear();
  for (const [k, v] of used) cache.set(k, v);
  return runs;
}

/** Whitespace only (line breaks, a raw string's indentation) up to the next text on a later line: one fragment. */
function continuesToNext(doc: Text, s: { to: number }, next: { from: number } | undefined): boolean {
  return !!next && doc.lineAt(next.from).from > doc.lineAt(s.to).from && !doc.sliceString(s.to, next.from).trim();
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
    const goesOn = continuesToNext(doc, s, next);
    const first = doc.lineAt(s.from).number;
    const last = doc.lineAt(s.to).number;
    for (let n = first; n <= last; n++) {
      const line = doc.line(n);
      add(line, n === first ? column(line, s.from) : 0, n === last && !goesOn ? column(line, s.to) : null);
    }
    if (goesOn) {
      const nextLine = doc.lineAt(next!.from);
      const from = column(nextLine, next!.from);
      for (let n = last + 1; n < nextLine.number; n++) add(doc.line(n), from, null);
    }
  });
  return [...spans].map(([at, s]): Run => [at, at, band(s.from, s.to), Rank.Band]).sort((a, b) => a[0] - b[0]);
}

/** The index of the first of the ordered, non-overlapping `items` ending after `pos`. */
function firstEndingAfter<T>(items: readonly T[], end: (item: T) => number, pos: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (end(items[mid]!) > pos) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * Syntax colours of the SQL, in the bound data source's dialect (else `fallback`), over the host's
 * colours; an `injected` fragment also in the scheme's SQL page colours, on its background (left
 * out when lines wrap: the band is measured in columns of one visual line).
 */
function sqlColours(
  path: string,
  sqlOf: (doc: Text) => EmbeddedSql | null,
  fallback: SqlDriver,
  injected: boolean,
): Extension {
  const driverOf = () => {
    const source = sourceById(consoleSource(path));
    return source ? sqlDriverOf(source) : fallback;
  };
  // Per text, as colouring analyses every name: scrolling reuses it.
  const coloured = new WeakMap<EmbeddedSql, { driver: SqlDriver; tokens: Run[]; bands: Run[]; tabSize: number }>();
  const statements = new Map<string, Array<[number, number, Paint]>>();
  const build = (view: EditorView, driver: SqlDriver): DecorationSet => {
    const sql = sqlOf(view.state.doc);
    if (!sql?.segments.length) return Decoration.none;
    const { tabSize } = view.state;
    const wraps = view.lineWrapping;
    let c = coloured.get(sql);
    if (c?.driver !== driver || c.tabSize !== tabSize) {
      const tokens = c?.driver === driver ? c.tokens : sqlTokens(view.state, sql, driver, statements);
      const bands =
        c?.tabSize === tabSize ? c.bands : injected ? fragmentBands(view.state.doc, sql.segments, tabSize) : [];
      coloured.set(sql, (c = { driver, tokens, bands, tabSize }));
    }
    const builder = new RangeSetBuilder<Decoration>();
    for (const { from, to } of view.visibleRanges) {
      const runs: Run[] = [];
      if (!wraps)
        for (let i = firstEndingAfter(c.bands, (r) => r[0] + 1, from); i < c.bands.length && c.bands[i]![0] <= to; i++)
          runs.push(c.bands[i]!);
      if (injected)
        for (let i = firstEndingAfter(sql.segments, (s) => s.to, from); i < sql.segments.length; i++) {
          const s = sql.segments[i]!;
          if (s.from >= to) break;
          runs.push([Math.max(s.from, from), Math.min(s.to, to), fragment, Rank.Fragment]);
        }
      for (let i = firstEndingAfter(c.tokens, (r) => r[1], from); i < c.tokens.length; i++) {
        const [a, b, d] = c.tokens[i]!;
        if (a >= to) break;
        runs.push([Math.max(a, from), Math.min(b, to), d, Rank.Token]);
      }
      // A line's band, then the fragment, so a token's colour nests inside it.
      runs.sort((x, y) => x[0] - y[0] || x[3] - y[3]);
      for (const [f, t, d] of runs) builder.add(f, t, d);
    }
    return builder.finish();
  };
  // Above the syntax highlighter (itself high): its marks nest inside the host's string colour, so theirs win.
  return Prec.highest(
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        private driver: SqlDriver;
        private wraps: boolean;
        private stop: () => void;
        private closed = false;
        constructor(readonly view: EditorView) {
          this.driver = driverOf();
          this.wraps = view.lineWrapping;
          this.decorations = build(view, this.driver);
          // Another data source may mean another dialect: colour again only then.
          this.stop = useDatabase.subscribe((s, prev) => {
            if (s.sources === prev.sources && s.consoles === prev.consoles) return;
            if (driverOf() === this.driver || !sqlOf(view.state.doc)) return;
            queueMicrotask(() => {
              if (!this.closed) view.dispatch({ effects: recolour.of(null) });
            });
          });
        }
        update(u: ViewUpdate) {
          // The data source (so the dialect) is read again only where it may have changed, not on scroll.
          const reread = u.docChanged || u.transactions.some((tr) => tr.effects.some((e) => e.is(recolour)));
          if (
            reread ||
            u.viewportChanged ||
            u.startState.tabSize !== u.state.tabSize ||
            u.view.lineWrapping !== this.wraps
          ) {
            if (reread) this.driver = driverOf();
            this.wraps = u.view.lineWrapping;
            this.decorations = build(u.view, this.driver);
          }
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

interface EmbeddedSqlOptions<T> {
  /** The dialect until a data source is bound. */
  fallback?: SqlDriver;
  /** Shown as an injected fragment: in the scheme's SQL page colours, on the fragment's background. */
  injected?: boolean;
  /** Completion text as the host writes it at `pos`. */
  escape?: (sql: T, pos: number, text: string) => string;
}

/** The SQL support of file `path`, whose SQL `extract` finds (null: none, the extension is inert). */
export function embeddedSqlExtension<T extends EmbeddedSql>(
  path: string,
  extract: (text: string) => T | null,
  { fallback = "sqlite", injected = false, escape }: EmbeddedSqlOptions<T> = {},
): Extension {
  const cache = new WeakMap<Text, T | null>();
  const sqlOf = (doc: Text) => {
    let sql = cache.get(doc);
    if (sql === undefined) cache.set(doc, (sql = extract(doc.toString())));
    return sql;
  };
  const text: SqlText = {
    // Without SQL the tools never read it: inspections ask `has`, the others `at`.
    text: (state) => sqlOf(state.doc)?.text ?? "",
    has: (state) => !!sqlOf(state.doc),
    at: (state, pos) => {
      const sql = sqlOf(state.doc);
      return !!sql && inEmbeddedSql(sql, pos);
    },
    severity: (state, from) =>
      sqlOf(state.doc)?.guessed?.some((g) => from >= g.from && from <= g.to) ? "warning" : "error",
  };
  if (escape)
    text.escape = (state, pos, value) => {
      const sql = sqlOf(state.doc);
      return sql ? escape(sql, pos, value) : value;
    };
  return [
    theme,
    sqlColours(path, sqlOf, fallback, injected),
    // In the SQL the file's own server and keywords stay out of the lookup.
    EditorState.languageData.of(() => [
      { openideaCompletion: embeddedCompletionSource(path, text), openideaEmbeddedAt: text.at },
    ]),
    sqlSupport(path, text),
  ];
}
