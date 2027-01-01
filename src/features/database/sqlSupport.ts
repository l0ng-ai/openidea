/**
 * Language support of query consoles beyond completion, answered from the
 * data source's schema model without a language server: unresolved-name
 * inspections, Go to Declaration (aliases and CTEs in the text, tables and
 * columns in the Database tool window), Quick Documentation, Expand column list and Reformat Code.
 */
import { EditorState, type Extension, type Text } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import {
  CONTRIBUTED_DEFINITION,
  CONTRIBUTED_FORMAT,
  CONTRIBUTED_HOVER,
  intentionProviders,
  offsetToPos,
  type ContributedDefinition,
  type ContributedFormatter,
  type ContributedHover,
} from "@/editor/api";
import { setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { showHint } from "@/editor/lsp/hint";
import { tx } from "@/platform/i18n";
import type { DbCompletion, DbCompletionTable } from "@/platform/ipc";
import { expandColumnList } from "./sql/expand";
import { jdbcDialect } from "./vendors";
import { sqlDriverOf, type SqlDriver } from "./sql/dialect";
import { formatSql } from "./sql/format";
import { editorPrefs, sqlStyleOf } from "@/platform/editorSettings";
import { SqlResolver, type SqlSymbol } from "./sql/resolve";
import { useProject } from "@/platform/project";
import { configuredSqlFileDialect } from "./sqlLanguage";
import { TABLE_KIND_SQL } from "./nodes";
import { relationModel } from "./virtualKeys";
import { consoleSchema, consoleSource, duckdbCatalogTree, revealInTree, sourceById, useDatabase } from "./store";

/** Producer id of the console's diagnostics (Problems view, hover). */
const INSPECTIONS = "sql-inspections";
const INSPECT_DELAY = 400;

const utf8Encoder = new TextEncoder();

/** Configured byte threshold from `editor.maxCodeInsightFileSizeMb`. */
export function sqlCodeInsightLimitBytes(): number {
  return editorPrefs(useProject.getState().settings).maxCodeInsightFileSizeMb * 1024 * 1024;
}

/** Returns whether `doc` exceeds `editor.maxCodeInsightFileSizeMb` in UTF-8 bytes. */
export function exceedsSqlCodeInsightLimit(doc: Text): boolean {
  const limitBytes = sqlCodeInsightLimitBytes();
  if (doc.length > limitBytes) return true;
  if (doc.length * 3 <= limitBytes) return false;
  let bytes = 0;
  const iter = doc.iter();
  while (!iter.next().done) {
    bytes += utf8Encoder.encode(iter.value).length;
    if (bytes > limitBytes) return true;
  }
  return false;
}

export function sourceOf(path: string): { id: string | null; driver: SqlDriver; model: DbCompletion | null } {
  const id = consoleSource(path);
  const model = id ? relationModel(id) : null;
  // Unqualified names resolve in the console's active schema (IDEA's schema dropdown).
  const schema = consoleSchema(path);
  return {
    id,
    driver: sqlDriverOf(sourceById(id)),
    model: model && schema ? { ...model, defaultSchema: schema } : model,
  };
}

/**
 * Where the SQL of a file is: its text as the SQL tools read it (the file's offsets), and
 * whether an offset is in SQL. A SQL file is SQL throughout; a MyBatis mapper only in its statements.
 */
export interface SqlText {
  text(state: EditorState): string;
  at?(state: EditorState, pos: number): boolean;
  /** Completion text as the host language writes it at `pos` (escaped in a string literal). */
  escape?(state: EditorState, pos: number, text: string): string;
  /** Whether the file holds any SQL now: without, inspections have nothing to check. */
  has?(state: EditorState): boolean;
  /** How sure an unresolved name at `from` is a mistake: `warning` where the SQL is only guessed at. */
  severity?(state: EditorState, from: number): "error" | "warning";
}

export const WHOLE_FILE: SqlText = { text: (state) => state.doc.toString() };

function resolver(path: string, state: EditorState, sql: SqlText): SqlResolver {
  const { driver, model } = sourceOf(path);
  return new SqlResolver(sql.text(state), driver, model);
}

/** Unresolved tables / columns / aliases as diagnostics (errors unless `sql.severity` says otherwise), re-checked after edits and schema loads. */
function inspections(path: string, sql: SqlText): Extension {
  return ViewPlugin.define((view) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      const doc = view.state.doc;
      if (exceedsSqlCodeInsightLimit(doc)) {
        setFileDiagnostics(path, INSPECTIONS, []);
        return;
      }
      const problems =
        sourceOf(path).model && sql.has?.(view.state) !== false ? resolver(path, view.state, sql).problems() : [];
      setFileDiagnostics(
        path,
        INSPECTIONS,
        problems.map((p) => ({
          range: { start: offsetToPos(doc, p.from), end: offsetToPos(doc, p.to) },
          severity: sql.severity?.(view.state, p.from) ?? "error",
          message: p.message,
          source: "SQL",
          code: null,
        })),
      );
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(run, INSPECT_DELAY);
    };
    schedule();
    // The schema model arrives (or the console is bound to another source / schema) after the editor opens.
    const unsubscribe = useDatabase.subscribe((s, prev) => {
      if (
        s.completion !== prev.completion ||
        s.consoles !== prev.consoles ||
        s.consoleSchemas !== prev.consoleSchemas ||
        s.sources !== prev.sources
      )
        schedule();
    });
    // SQL resolution scopes can move the file to another data source.
    const unsubscribeSettings = useProject.subscribe((s, prev) => {
      if (s.settings !== prev.settings) schedule();
    });
    return {
      update: (u) => {
        if (u.docChanged) schedule();
      },
      destroy: () => {
        clearTimeout(timer);
        unsubscribe();
        unsubscribeSettings();
        setFileDiagnostics(path, INSPECTIONS, []);
      },
    };
  });
}

function definition(path: string, sql: SqlText): ContributedDefinition {
  const handle: ContributedDefinition = (view, pos) => {
    if (sql.at && !sql.at(view.state, pos)) return false;
    const r = resolver(path, view.state, sql).resolveAt(pos);
    const sym = r?.symbol;
    const id = consoleSource(path);
    if (r?.catalogTable && id && duckdbCatalogTree(sourceById(id))) {
      const { catalog, schema, table } = r.catalogTable;
      void revealInTree(id, schema, table, undefined, undefined, catalog);
      return true;
    }
    // Outside SQL names, other providers (the XML language server) may know the place.
    if (!sym && sql.at) return false;
    const reveal = (t: DbCompletionTable, column?: string) => {
      if (id) void revealInTree(id, t.schema, t.name, t.kind, column);
    };
    if (!sym) {
      showHint(view, "Cannot find declaration to go to");
      return true;
    }
    switch (sym.kind) {
      case "alias":
      case "cte":
        // On the definition itself: its table, as IDEA does.
        if (pos >= sym.def.from && pos <= sym.def.to) {
          if (sym.kind === "alias" && sym.table) reveal(sym.table);
          else showHint(view, "Cannot find declaration to go to");
        } else view.dispatch({ selection: { anchor: sym.def.from, head: sym.def.to }, scrollIntoView: true });
        return true;
      case "table":
        reveal(sym.table);
        return true;
      case "column":
        if (sym.table) reveal(sym.table, sym.name);
        else showHint(view, "Cannot find declaration to go to");
        return true;
      case "schema":
        showHint(view, "Cannot find declaration to go to");
        return true;
    }
  };
  const at = sql.at;
  if (at) handle.canHandle = (state, pos) => at(state, pos);
  return handle;
}

const code = (s: string) => `\`${s.replace(/`/g, "")}\``;

function tableDoc(t: DbCompletionTable, model: DbCompletion | null): string {
  const fks = (model?.foreignKeys ?? []).filter((k) => k.schema === t.schema && k.table === t.name);
  const refOf = (c: string) => {
    const k = fks.find((f) => f.columns.includes(c));
    return k ? `→ ${k.refTable} (${k.refColumns[k.columns.indexOf(c)] ?? ""})` : "";
  };
  // A comment column only when some column has a comment.
  const comments = t.columns.some((c) => c.comment);
  const rows = t.columns.map(
    (c) =>
      `| ${code(c.name)} | ${c.dataType} | ${[
        c.primaryKey ? "PK" : "",
        c.nullable ? "" : "not null",
        c.hasDefault ? "default" : "",
        refOf(c.name),
      ]
        .filter(Boolean)
        .join(", ")} |${comments ? ` ${tableCell(c.comment ?? "")} |` : ""}`,
  );
  return [
    `${TABLE_KIND_SQL[t.kind]} **${t.name}** in ${code(t.schema)}`,
    "",
    comments ? "| column | type | | comment |" : "| column | type | |",
    comments ? "|---|---|---|---|" : "|---|---|---|",
    ...rows,
  ].join("\n");
}

/** `text` as one Markdown table cell: pipes escaped, line breaks as spaces. */
function tableCell(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, " ").replaceAll("|", "\\|");
}

function symbolDoc(sym: SqlSymbol, model: DbCompletion | null): string | null {
  switch (sym.kind) {
    case "table":
      return tableDoc(sym.table, model);
    case "alias":
      return sym.table ? `alias ${code(sym.name)} of\n\n${tableDoc(sym.table, model)}` : `alias ${code(sym.name)}`;
    case "cte":
      return `common table expression ${code(sym.name)}`;
    case "schema":
      return `schema ${code(sym.name)}`;
    case "column": {
      const c = sym.column;
      const owner = sym.table ? `${sym.table.schema}.${sym.table.name}` : sym.owner;
      if (!c) return `column ${code(sym.name)} of ${code(owner)}`;
      const traits = [
        c.primaryKey ? "primary key" : "",
        c.nullable ? "" : "not null",
        c.hasDefault ? "has default" : "",
      ].filter(Boolean);
      const comment = c.comment ? `\n\n${c.comment}` : "";
      return `column **${c.name}** ${code(c.dataType)}${traits.length ? ` ${traits.join(", ")}` : ""}${comment}\n\nof ${code(owner)}`;
    }
  }
}

function hover(path: string, sql: SqlText): ContributedHover {
  return (state, pos) => {
    if (sql.at && !sql.at(state, pos)) return null;
    const r = resolver(path, state, sql).resolveAt(pos);
    const markdown = r?.symbol ? symbolDoc(r.symbol, sourceOf(path).model) : null;
    return r && markdown ? { from: r.from, to: r.to, markdown } : null;
  };
}

function expandColumns(path: string): Extension {
  return intentionProviders.of((view) => {
    const { doc, selection, readOnly } = view.state;
    const pos = selection.main.head;
    if (readOnly || selection.ranges.length !== 1 || !doc.sliceString(Math.max(0, pos - 1), pos + 1).includes("*"))
      return [];
    const { id, driver, model } = sourceOf(path);
    if (!model) return [];
    const dialect = driver === "jdbc" ? (jdbcDialect(sourceById(id)?.url) ?? driver) : driver;
    const change = expandColumnList(doc.toString(), pos, dialect, model);
    if (!change) return [];
    return [
      {
        id: "database.expandColumnList",
        label: tx("Expand column list"),
        run: () => {
          if (view.state.doc !== doc || view.state.readOnly) return;
          view.dispatch({
            changes: change,
            selection: { anchor: change.from + change.insert.length },
            userEvent: "input",
          });
          view.focus();
        },
      },
    ];
  });
}

function formatter(path: string): ContributedFormatter {
  return (state, range) => {
    const dialect = configuredSqlFileDialect(path);
    const driver = dialect === "generic" ? "sqlite" : (dialect ?? sourceOf(path).driver);
    const { languages, hardWrapAt } = editorPrefs().codeStyle;
    return formatSql(state.doc.toString(), driver, range, sqlStyleOf(languages.sql, hardWrapAt));
  };
}

/** Inspections, navigation and documentation for SQL, with editing actions for SQL files. */
export function sqlSupport(path: string, sql: SqlText = WHOLE_FILE): Extension {
  const data = {
    [CONTRIBUTED_DEFINITION]: definition(path, sql),
    [CONTRIBUTED_HOVER]: hover(path, sql),
    ...(sql === WHOLE_FILE ? { [CONTRIBUTED_FORMAT]: formatter(path) } : {}),
  };
  return [
    inspections(path, sql),
    sql === WHOLE_FILE ? expandColumns(path) : [],
    EditorState.languageData.of(() => [data]),
  ];
}
