/**
 * Query console integration for SQL editors: a toolbar panel binding the file
 * to a data source (execute / stop / row limit), run feedback on the text
 * (gutter check / error, timing, error banner) and context-aware completion
 * from the introspected schema.
 */
import {
  autocompletion,
  hasNextSnippetField,
  hasPrevSnippetField,
  insertCompletionText,
  nextSnippetField,
  pickedCompletion,
  snippet,
  startCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from "@codemirror/autocomplete";
import { Compartment, EditorState, Facet, Prec, StateEffect, StateField, type Extension } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { PLSQL, PostgreSQL } from "@codemirror/lang-sql";
import { Decoration, EditorView, ViewPlugin, WidgetType, showPanel, type Panel } from "@codemirror/view";
import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { createRoot } from "react-dom/client";
import { indentedPaste } from "@/editor/core/cm/stringClipboard";
import { sqlBackslashEscapes, sqlEditorLanguage, type EditorDocContext } from "@/editor/api";
import {
  call,
  commands,
  nextRequestId,
  type DbSessionContext,
  type DbStatementOutcome,
  type RequestId,
} from "@/platform/ipc";
import { shortcutLabel } from "@/platform/keymap";
import { Icon, IconButton, Select, Toolbar, lazyComponent } from "@/ui";
import { useProject } from "@/platform/project";
import { useProjectViewRoots } from "@/workbench/contributions";
import {
  activeSchema,
  parseSchemaTreeValue,
  schemaSwitchable,
  schemaTreeRows,
  schemaTreeValue,
  sourceIcon,
  supportsExplain,
  sourceLabel,
  splitTarget,
  targetOf,
} from "./model";
import { columnIcon, isTable } from "./nodes";
import { runsSql } from "./objects";
import { loadSavedCatalog, offerIntrospection } from "./introspection";
import { analyze, templateContexts } from "./sql/analyze";
import { valuesInfo } from "./valuesHints";
import {
  shouldAutoCompleteSql,
  sqlCandidates,
  type CandidateKind,
  type SqlCandidate,
  type SqlCatalog,
} from "./sql/complete";
import { sqlDriverOf, type SqlDriver } from "./sql/dialect";
import { duckdbLanguage } from "./sql/duckdbHighlight";
import { WHOLE_FILE, sqlSupport, type SqlText } from "./sqlSupport";
import { snowflakeLanguage } from "./sql/snowflakeHighlight";
import {
  allowsPassiveConsoleMetadata,
  consoleHasPending,
  consoleUsesManualCommit,
  rebindConsole,
  closeInlineResults,
  inEditorResults,
  setInEditorResults,
  consoleSchema,
  consoleSource,
  executeConsole,
  explainConsole,
  finishTransaction,
  openHistory,
  loadCompletion,
  runSql,
  listsDatabases,
  loadDatabases,
  loadDuckdbCatalog,
  loadSchemas,
  loadSources,
  loadTables,
  tablesKey,
  setConsoleSchema,
  setManualCommit,
  reloadDdl,
  sourceById,
  useDatabase,
} from "./store";
import { ALL_ROWS, supportsAllRows } from "./resultView";
import styles from "./Database.module.css";
import { tx, txNumber } from "@/platform/i18n";
import { databaseRequest, projectRequest } from "./requests";
import type { ResultTab } from "./store";

/** `templates` feature's language-data key for finer template contexts. */
const TEMPLATE_CONTEXT_KEY = "openideaTemplateContexts";

import {
  confirmUnsafe,
  executionMarks,
  previewField,
  previewRanges,
  runField,
  setPreview,
  trackExecution,
} from "./executionMarks";
import { exceedsSqlCodeInsightLimit } from "./sqlSupport";
import { configuredSqlFileDialect, DB_CONSOLES_ROOT, SQL_LANGUAGE } from "./sqlLanguage";
import { jdbcDialect } from "./vendors";
import { relationModel } from "./virtualKeys";
export { SQL_LANGUAGE, previewRanges };
const ROW_LIMITS = ["100", "500", "1000", "5000", "50000", String(ALL_ROWS)];

/** Runs `from`–`to` of `view`, following each statement as it executes. */
async function executeRange(view: EditorView, path: string, from: number, to: number) {
  const sent = view.state.doc;
  const tracker = trackExecution(view, (error) => `[${sourceById(consoleSource(path))?.name ?? ""}] ${error}`);
  try {
    await executeConsole(
      path,
      sent.toString(),
      from,
      to,
      tracker.start,
      (events) => {
        const last = events[events.length - 1]!;
        const active = last.type === "started" ? { index: last.index, startedAt: Date.now() } : null;
        const completed = events.filter((event) => event.type !== "started");
        const spans = tracker.update(
          active,
          completed.map(({ index, outcome }) => ({
            index,
            error: outcome.error,
            ms: outcome.result?.elapsedMs ?? null,
          })),
        );
        const placed = new Map<number, DbStatementOutcome>();
        for (const { index, outcome } of completed) {
          const span = spans.get(index);
          if (span) placed.set(index, { ...outcome, statement: { ...outcome.statement, ...span } });
        }
        return placed;
      },
      confirmUnsafe(view, path, tracker.current),
    );
  } finally {
    tracker.end();
  }
}

/** Runs the statement at the caret (or the selected ones) of `view`. */
export async function executeInView(view: EditorView, path: string) {
  view.focus();
  const sel = view.state.selection.main;
  await executeRange(view, path, sel.from, sel.to);
}

/** Runs every statement of `view`, in order (stops at the first that fails). */
export async function executeScriptInView(view: EditorView, path: string) {
  view.focus();
  await executeRange(view, path, 0, view.state.doc.length);
}

/** Explain Plan of the statement at the caret (or the first selected one) of `view`. */
export async function explainInView(view: EditorView, path: string) {
  view.focus();
  const sel = view.state.selection.main;
  await explainConsole(path, view.state.doc.toString(), sel.from, sel.to);
}

const consolePath = Facet.define<string, string>({ combine: (v) => v[0] ?? "" });

/** How long typing pauses before the preview is split again (until then it follows the edit). */
const PREVIEW_TYPING_DELAY_MS = 150;

/** Re-splits the caret's (or the selection's) range for the preview, as `executeConsole` does. */
const previewSync = ViewPlugin.define((view) => {
  const path = view.state.facet(consolePath);
  let run = 0;
  let destroyed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight: RequestId | undefined;
  const stopPreview = () => {
    if (inflight === undefined) return;
    void commands.cancelRequest(inflight).catch(() => {});
    inflight = undefined;
  };
  const preview = () => {
    clearTimeout(timer);
    timer = undefined;
    const id = consoleSource(path);
    if (!id) return;
    const sent = view.state.doc;
    if (exceedsSqlCodeInsightLimit(sent)) {
      stopPreview();
      run++;
      if (view.state.field(previewField, false)?.length) {
        queueMicrotask(() => {
          if (!destroyed && view.state.doc === sent && view.state.field(previewField, false)?.length) {
            view.dispatch({ effects: setPreview.of([]) });
          }
        });
      }
      return;
    }
    const sel = view.state.selection.main;
    const token = ++run;
    stopPreview();
    const request = nextRequestId();
    inflight = request;
    void call(commands.dbStatements(id, sent.toString(), sel.from, sel.to, request))
      .then((statements) => {
        // A newer move, an edit, view teardown, or a run started since: what came back no longer applies.
        if (
          destroyed ||
          token !== run ||
          view.state.doc !== sent ||
          view.state.field(runField, false)?.executing ||
          view.state.field(previewField, false) === undefined
        )
          return;
        view.dispatch({ effects: setPreview.of(statements.map((st) => ({ from: st.from, to: st.to }))) });
      })
      .catch(() => {})
      .finally(() => {
        if (inflight === request) inflight = undefined;
      });
  };
  preview();
  return {
    update(u) {
      const executing = (s: EditorState) => !!s.field(runField, false)?.executing;
      if (executing(u.startState) && !executing(u.state)) preview();
      // While a run is in progress its submitted range stays; the caret is not followed.
      else if (executing(u.state)) return;
      // Typing sends the whole text each time: wait for a pause, the mapped preview meanwhile.
      else if (u.docChanged) {
        clearTimeout(timer);
        timer = setTimeout(preview, PREVIEW_TYPING_DELAY_MS);
      } else if (u.selectionSet) preview();
    },
    destroy() {
      destroyed = true;
      clearTimeout(timer);
      stopPreview();
      run++;
    },
  };
});

/** An in-editor result and the statement it shows under (mapped through edits). */
interface InlineAnchor {
  id: number;
  from: number;
  to: number;
}

/**
 * Where each in-editor result's statement is now and how tall the result is, by result id:
 * a console's view can be rebuilt (closed and reopened), and its results go back where they were.
 */
const anchors = new Map<number, { from: number; to: number }>();
const heights = new Map<number, number>();
const MAX_FIT_HEIGHT = 320;
const MIN_HEIGHT = 96;

/** Toolbar, notice, header row, the rows and room for the floating pager, up to `MAX_FIT_HEIGHT`. */
function fitHeight(tab: ResultTab | undefined): number {
  const rows = tab?.outcome.result?.rows.length ?? 0;
  return Math.max(MIN_HEIGHT, Math.min(MAX_FIT_HEIGHT, 40 + 24 + 24 + Math.max(rows, 1) * 24 + 56));
}

const setInline = StateEffect.define<InlineAnchor[]>();
/** An in-editor result was resized: its widget is redrawn so the editor measures it again. */
const resized = StateEffect.define<null>();

function anchorOf(tab: ResultTab): InlineAnchor {
  return { id: tab.id, ...(anchors.get(tab.id) ?? { from: tab.outcome.statement.from, to: tab.outcome.statement.to }) };
}

const inlineField = StateField.define<readonly InlineAnchor[]>({
  create: (state) => {
    const path = state.facet(consolePath);
    return useDatabase
      .getState()
      .inline.filter((t) => t.path === path)
      .map(anchorOf)
      .filter((a) => a.to <= state.doc.length);
  },
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setInline)) value = e.value;
      else if (e.is(resized)) value = [...value];
    }
    if (!tr.docChanged) return value;
    const next: InlineAnchor[] = [];
    for (const a of value) {
      const from = tr.changes.mapPos(a.from, 1);
      const to = tr.changes.mapPos(a.to, -1);
      // The statement was deleted: so is its result (the store drops it in `syncInline`).
      if (to <= from) continue;
      anchors.set(a.id, { from, to });
      next.push({ id: a.id, from, to });
    }
    return next;
  },
  // Under the statement's last line.
  provide: (f) =>
    EditorView.decorations.compute([f], (state) =>
      Decoration.set(
        state
          .field(f)
          .map((a) =>
            Decoration.widget({ widget: new InlineResultWidget(a.id, heightOf(a.id)), block: true, side: 1 }).range(
              state.doc.lineAt(a.to).to,
            ),
          ),
        true,
      ),
    ),
});

/**
 * Keeps the view's in-editor results in step with the store: a run's new results show under
 * their statements (replacing what those statements showed before), closed ones go away.
 */
const syncInline = ViewPlugin.define((view) => {
  const path = view.state.facet(consolePath);
  let destroyed = false;
  const sync = () => {
    if (destroyed) return;
    const current = view.state.field(inlineField);
    const tabs = useDatabase.getState().inline.filter((t) => t.path === path);
    const ids = new Set(tabs.map((t) => t.id));
    const known = new Set(current.map((a) => a.id));
    const len = view.state.doc.length;
    const added = tabs
      .filter((t) => !known.has(t.id))
      .map(anchorOf)
      .filter((a) => a.to <= len);
    const overlaps = (a: InlineAnchor) => added.some((b) => b.from < a.to && a.from < b.to);
    const replaced = current.filter((a) => ids.has(a.id) && overlaps(a)).map((a) => a.id);
    const kept = current.filter((a) => ids.has(a.id) && !replaced.includes(a.id));
    for (const a of current)
      if (!ids.has(a.id)) {
        anchors.delete(a.id);
        heights.delete(a.id);
      }
    if (!added.length && kept.length === current.length) return;
    for (const a of added) anchors.set(a.id, { from: a.from, to: a.to });
    view.dispatch({ effects: setInline.of([...kept, ...added].sort((a, b) => a.to - b.to || a.id - b.id)) });
    if (replaced.length) closeInlineResults(replaced);
  };
  let shown = view.state.field(inlineField);
  const stop = useDatabase.subscribe((s, prev) => {
    if (s.inline !== prev.inline) queueMicrotask(sync);
  });
  queueMicrotask(sync);
  return {
    // Results whose statements were deleted go too.
    update(u) {
      const next = u.state.field(inlineField);
      if (next === shown) return;
      const gone = shown.filter((a) => !next.some((b) => b.id === a.id)).map((a) => a.id);
      shown = next;
      if (gone.length && u.docChanged) queueMicrotask(() => closeInlineResults(gone));
    },
    destroy: () => {
      destroyed = true;
      stop();
    },
  };
});

function heightOf(id: number): number {
  return heights.get(id) ?? fitHeight(useDatabase.getState().inline.find((r) => r.id === id));
}

const InlineGrid = lazyComponent(() => import("./ResultsView").then((m) => m.Result));

function InlineResult({ id, view }: { id: number; view: EditorView }) {
  const tab = useDatabase((s) => s.inline.find((r) => r.id === id));
  const [height, setHeight] = useState(() => heightOf(id));
  const drag = useRef<{ y: number; height: number } | null>(null);
  const measured = useRef(height);
  useEffect(() => {
    if (measured.current === height) return;
    measured.current = height;
    view.dispatch({ effects: resized.of(null) });
  }, [height, view]);
  if (!tab) return null;
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { y: e.clientY, height };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const next = Math.max(MIN_HEIGHT, Math.round(drag.current.height + e.clientY - drag.current.y));
    heights.set(id, next);
    setHeight(next);
  };
  return (
    <div className={styles.inlineResult} style={{ height }}>
      <InlineGrid tab={tab} onClose={() => closeInlineResults([id])} />
      <div
        className={styles.inlineResize}
        role="separator"
        aria-orientation="horizontal"
        aria-label={tx("Resize")}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={() => (drag.current = null)}
      />
    </div>
  );
}

const inlineRoots = new WeakMap<HTMLElement, ReturnType<typeof createRoot>>();

class InlineResultWidget extends WidgetType {
  constructor(
    readonly id: number,
    readonly height: number,
  ) {
    super();
  }
  eq(other: InlineResultWidget) {
    return other.id === this.id && other.height === this.height;
  }
  /** A resized result keeps its DOM (and grid state); only the editor's measurement changes. */
  updateDOM(dom: HTMLElement) {
    return dom.dataset.result === String(this.id);
  }
  get estimatedHeight() {
    return this.height + 12;
  }
  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-openidea-db-inline";
    dom.contentEditable = "false";
    dom.dataset.result = String(this.id);
    const root = createRoot(dom);
    inlineRoots.set(dom, root);
    root.render(<InlineResult id={this.id} view={view} />);
    return dom;
  }
  destroy(dom: HTMLElement) {
    const root = inlineRoots.get(dom);
    inlineRoots.delete(dom);
    queueMicrotask(() => root?.unmount());
  }
  ignoreEvent() {
    return true;
  }
}

function ConsoleBar({ path, view }: { path: string; view: EditorView }) {
  const sources = useDatabase((s) => s.sources);
  const loaded = useDatabase((s) => s.loaded);
  const bound = useDatabase(() => consoleSource(path));
  const running = useDatabase((s) => !!s.running[path]);
  const maxRows = useDatabase((s) => s.maxRows);
  // A file this feature generated (Go to DDL): its text is a snapshot, so it gets a Reload.
  const ddlTable = useDatabase((s) => s.ddlFiles[path]);
  const manual = useDatabase((s) => !!bound && consoleUsesManualCommit(s, bound, path));
  const pending = useDatabase((s) => !!bound && consoleHasPending(s, bound, path));
  const inEditor = useProject((s) => inEditorResults(s.settings));
  // SQL resolution scopes in the settings can move the console to another data source.
  useProject((s) => s.settings);
  const boundId = bound ? splitTarget(bound).id : null;
  const source = sources.find((s) => s.id === boundId);
  const canExplain = supportsExplain(source);
  const driver = source?.driver;
  const canAllRows = !driver || supportsAllRows(driver);
  const jdbc = driver === "jdbc";
  const supportsTransactions = driver !== "clickhouse" && !jdbc;
  const switchable = schemaSwitchable(driver);
  // The console's active schema: its pick, else the connection's default (`completion.defaultSchema`).
  const pickedSchema = useDatabase((s) => s.consoleSchemas[path]);
  const defaultSchema = useDatabase((s) => (bound ? s.completion[bound]?.defaultSchema : undefined));
  const schemaList = useDatabase((s) => (bound ? s.schemas[bound] : undefined));
  const preloadMetadata = useDatabase((s) => !!bound && allowsPassiveConsoleMetadata(bound, s.pausedConsoleMetadata));
  const schema = activeSchema(pickedSchema, defaultSchema);
  useEffect(() => {
    if (
      preloadMetadata &&
      boundId &&
      allowsPassiveConsoleMetadata(boundId) &&
      listsDatabases(sourceById(boundId)) &&
      !useDatabase.getState().databases[boundId]
    )
      void loadDatabases(boundId);
  }, [boundId, preloadMetadata]);
  // Loads the list again after a refresh drops it.
  const schemasMissing = !schemaList;
  useEffect(() => {
    if (preloadMetadata && bound && allowsPassiveConsoleMetadata(bound) && switchable && schemasMissing)
      void loadSchemas(bound);
  }, [bound, preloadMetadata, switchable, schemasMissing]);
  const schemaOptions = useMemo(() => {
    if (!switchable) return [];
    const names = schemaList?.status === "ok" ? schemaList.value : [];
    const out = names.map((n) => ({ value: n, label: n, verbatim: true, icon: "db-schema" }));
    // The connection's default is offered even before its schema list loads.
    if (defaultSchema && !names.includes(defaultSchema))
      out.unshift({ value: defaultSchema, label: defaultSchema, verbatim: true, icon: "db-schema" });
    return out;
  }, [switchable, schemaList, defaultSchema]);
  // IDEA's order: pick the data source, then a database and a schema in it.
  const sourceOptions = useMemo(
    () =>
      sources
        .filter((s) => runsSql(s.driver))
        .map((s) => ({
          value: s.id ?? "",
          label: s.name ?? "",
          verbatim: true,
          detail: sourceLabel(s).slice((s.name ?? "").length + 1),
          icon: sourceIcon(s),
        })),
    [sources],
  );
  useEffect(() => {
    if (!loaded) void loadSources();
  }, [loaded]);
  useEffect(() => {
    if (preloadMetadata && bound && allowsPassiveConsoleMetadata(bound)) void loadCompletion(bound);
  }, [bound, preloadMetadata]);
  return (
    <Toolbar className={styles.consoleBar} aria-label="Query Console">
      <IconButton
        icon="run"
        title="Execute"
        shortcut={shortcutLabel("db.execute")}
        disabled={!bound || running}
        onClick={() => void executeInView(view, path)}
      />
      <IconButton
        icon="gutter-run-all"
        title="Execute Script"
        disabled={!bound || running}
        onClick={() => void executeScriptInView(view, path)}
      />
      <span className={styles.toolbarSeparator} />
      <IconButton icon="history" title="Browse Query History" disabled={!bound} onClick={() => openHistory(path)} />
      {canExplain && (
        <IconButton
          icon="db-plan"
          title="Explain Plan"
          disabled={!bound || running}
          onClick={() => void explainInView(view, path)}
        />
      )}
      <IconButton
        icon="db-in-editor-results"
        title="In-Editor Results"
        aria-pressed={inEditor}
        onClick={() => void setInEditorResults(!inEditor)}
      />
      <span className={styles.toolbarSeparator} />
      {supportsTransactions && (
        <Select
          variant="ghost"
          aria-label="Transaction mode"
          value={manual ? "manual" : "auto"}
          options={[
            { value: "auto", label: "Tx: Auto" },
            { value: "manual", label: "Tx: Manual" },
          ]}
          onChange={(v) => bound && void setManualCommit(bound, v === "manual", path)}
          disabled={!bound || running}
        />
      )}
      {supportsTransactions && manual && (
        <>
          <IconButton
            icon="commit"
            title="Commit"
            disabled={!pending || running}
            onClick={() => bound && void finishTransaction(bound, true, path)}
          />
          <IconButton
            icon="revert"
            title="Roll Back"
            disabled={!pending || running}
            onClick={() => bound && void finishTransaction(bound, false, path)}
          />
        </>
      )}
      <IconButton
        icon="stop"
        className={styles.cancelStatements}
        title="Cancel Running Statements"
        action="db.cancelRunningStatements"
        actionArg={path}
        disabled={!running}
      />
      <span className={styles.toolbarSeparator} />
      <Select
        variant="ghost"
        aria-label="Row limit"
        value={String(maxRows)}
        options={ROW_LIMITS.map((v) => ({
          value: v,
          label: Number(v) === ALL_ROWS ? tx`All` : tx`${txNumber(Number(v))} rows`,
          keywords: v,
          disabled: Number(v) === ALL_ROWS && !canAllRows,
        }))}
        onChange={(v) => useDatabase.setState({ maxRows: Number(v) })}
      />
      {ddlTable && <IconButton icon="refresh" title="Reload the DDL" onClick={() => void reloadDdl(path)} />}
      <span className={styles.spacer} />
      {bound && driver === "snowflake" && (
        <SnowflakeSession target={bound} idle={!running} schema={schema} path={path} />
      )}
      <Select
        variant="ghost"
        aria-label="Data source"
        value={boundId}
        placeholder={sources.length ? "<data source>" : "None configured"}
        options={sourceOptions}
        searchable
        onChange={(id) => {
          if (id !== boundId) void rebindConsole(path, id);
        }}
        disabled={!sources.length || running}
      />
      {bound && boundId && switchable && listsDatabases(sourceById(boundId)) ? (
        <DatabaseSchemaSwitcher path={path} bound={bound} sourceId={boundId} schema={schema} />
      ) : (
        switchable && (
          <Select
            variant="ghost"
            aria-label="Schema"
            value={schema || null}
            placeholder="<schema>"
            options={schemaOptions}
            searchable
            onOpen={() => {
              if (bound && !useDatabase.getState().schemas[bound]) void loadSchemas(bound);
            }}
            onChange={(v) => setConsoleSchema(path, v)}
            disabled={!bound}
          />
        )
      )}
      {driver === "sqlite" && (
        <span className={styles.consoleSchema} title={tx("Schema")}>
          <Icon name="db-schema" size={14} />
          {schema || "main"}
        </span>
      )}
    </Toolbar>
  );
}

/**
 * The `database.schema` switcher of a data source that shows several databases (IDEA's): a tree of
 * its databases, expanding to their schemas. Choosing a schema in another database moves the console there.
 */
function DatabaseSchemaSwitcher({
  path,
  bound,
  sourceId,
  schema,
}: {
  path: string;
  bound: string;
  sourceId: string;
  schema: string;
}) {
  const listed = useDatabase((s) => s.databases[sourceId]);
  const schemas = useDatabase((s) => s.schemas);
  const read = useDatabase((s) => s.catalogs[sourceId]?.databases);
  const paused = useDatabase((s) => s.pausedConsoleMetadata);
  const current = listed?.status === "ok" ? listed.value.current : null;
  const database = splitTarget(bound).database ?? current;
  // The console's database starts expanded, again whenever the console moves to another one.
  const [opened, setOpened] = useState<{ at: string | null; open: ReadonlySet<string> } | null>(null);
  const expanded = useMemo(
    () => (opened && opened.at === database ? opened.open : new Set(database ? [database] : [])),
    [opened, database],
  );
  const targetFor = (name: string) => (name === database ? bound : targetOf(sourceId, name, current));
  // Schemas of expanded databases that are not read yet, or were dropped by a refresh.
  const missing = [...expanded]
    .filter((name) => !read?.[name])
    .map(targetFor)
    .filter((target) => !schemas[target] && allowsPassiveConsoleMetadata(target, paused))
    .join("\n");
  useEffect(() => {
    for (const target of missing ? missing.split("\n") : []) {
      if (allowsPassiveConsoleMetadata(target) && !useDatabase.getState().schemas[target]) void loadSchemas(target);
    }
  }, [missing]);
  const rows = useMemo(() => {
    const names = listed?.status === "ok" ? [...listed.value.names] : [];
    // The console's database is offered even before the list loads.
    if (database && !names.includes(database)) names.unshift(database);
    return schemaTreeRows(names, expanded, (name) => {
      const target = name === database ? bound : targetOf(sourceId, name, current);
      const list = schemas[target];
      if (list?.status === "ok") return list.value;
      if (read?.[name]) return read[name].map((s) => s.name);
      return list?.status === "error" ? { error: list.message } : undefined;
    });
  }, [listed, database, expanded, schemas, read, bound, sourceId, current]);
  const value = database && schema ? schemaTreeValue(database, schema) : null;
  return (
    <Select
      variant="ghost"
      aria-label="Database and schema"
      value={value}
      placeholder="<schema>"
      options={rows}
      searchable
      renderValue={() => (database ? (schema ? `${database}.${schema}` : database) : tx("<schema>"))}
      onOpen={() => {
        const st = useDatabase.getState();
        if (!st.databases[sourceId]) void loadDatabases(sourceId);
        if (!st.schemas[bound]) void loadSchemas(bound);
      }}
      keepOpen={(v) => parseSchemaTreeValue(v).schema === null}
      onChange={(v) => {
        const pick = parseSchemaTreeValue(v);
        if (pick.schema === null) {
          const next = new Set(expanded);
          if (!next.delete(pick.database)) {
            next.add(pick.database);
            // Expanding again retries a database whose schemas could not be read.
            const target = targetFor(pick.database);
            const status = useDatabase.getState().schemas[target]?.status;
            if (status === "error" || (!status && !read?.[pick.database])) void loadSchemas(target);
          }
          setOpened({ at: database, open: next });
          return;
        }
        const target = targetFor(pick.database);
        if (target === bound) setConsoleSchema(path, pick.schema);
        else
          void rebindConsole(path, target).then((rebound) => {
            if (rebound) setConsoleSchema(path, pick.schema);
          });
      }}
    />
  );
}

const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * Warehouse and role of a Snowflake data source's session (its consoles share them). Read
 * once connected and after each run, since `USE WAREHOUSE` / `USE ROLE` in a console moves them too.
 * Neither moves the session out of the console's database and schema, which the new role may not
 * be allowed to enter.
 */
function SnowflakeSession({
  target,
  idle,
  schema,
  path,
}: {
  target: string;
  idle: boolean;
  schema: string;
  path: string;
}) {
  const connected = useDatabase((s) => s.connected.has(target));
  const [state, setState] = useState<DbSessionContext>({
    warehouse: "",
    role: "",
    warehouses: [],
    roles: [],
  });
  useEffect(() => {
    // Completion has the saved catalog before the first connect; a stale one is read again after it.
    void loadSavedCatalog(target);
    if (connected) void offerIntrospection(target);
  }, [connected, target]);
  useEffect(() => {
    if (!connected || !idle) return;
    let stale = false;
    call(commands.dbSessionContext(target))
      .then((context) => {
        if (!stale) setState(context);
      })
      // Not connected any more, or no privilege: the pickers keep what they showed.
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [target, connected, idle]);
  if (!connected) return null;
  const use = async (what: "WAREHOUSE" | "ROLE", name: string) => {
    // In the console's schema: the session enters it before the role changes, and stays there.
    if (await runSql(target, [`USE ${what} ${quoted(name)}`], schema, path))
      setState((s) => (what === "WAREHOUSE" ? { ...s, warehouse: name } : { ...s, role: name }));
  };
  const options = (names: string[], current: string) =>
    [...new Set(current ? [current, ...names] : names)].map((n) => ({ value: n, label: n, verbatim: true }));
  return (
    <>
      <Select
        variant="ghost"
        aria-label="Warehouse"
        value={state.warehouse || null}
        placeholder="<warehouse>"
        options={options(state.warehouses, state.warehouse)}
        searchable={state.warehouses.length > 10}
        onChange={(v) => void use("WAREHOUSE", v)}
        disabled={!idle}
      />
      <Select
        variant="ghost"
        aria-label="Role"
        value={state.role || null}
        placeholder="<role>"
        options={options(state.roles, state.role)}
        searchable={state.roles.length > 10}
        onChange={(v) => void use("ROLE", v)}
        disabled={!idle}
      />
    </>
  );
}

function consolePanel(path: string) {
  return (view: EditorView): Panel => {
    const dom = document.createElement("div");
    const root = createRoot(dom);
    root.render(<ConsoleBar path={path} view={view} />);
    return { dom, top: true, destroy: () => queueMicrotask(() => root.unmount()) };
  };
}

const ICONS: Record<CandidateKind, string | null> = {
  table: "db-table",
  view: "db-view",
  column: "db-column",
  columns: "db-columns",
  keyword: null,
  function: "symbol-function",
  schema: "db-schema",
  alias: null,
  join: "db-column-fk",
  type: null,
  variable: "symbol-variable",
  parameter: "symbol-parameter",
};

function iconOf(c: SqlCandidate): string | null {
  if (c.kind !== "column") return ICONS[c.kind];
  return columnIcon(c);
}

function docNode(text: string): Node {
  const pre = document.createElement("pre");
  pre.className = "cm-openidea-db-doc";
  pre.textContent = text;
  return pre;
}

function applyCandidate(c: SqlCandidate, driver: SqlDriver, sql: SqlText) {
  return (view: EditorView, completion: Completion, from: number, to: number) => {
    // A selected template placeholder is replaced, as CodeMirror's own string completions do.
    const sel = view.state.selection.main;
    if (to === sel.from) to = sel.to;
    const escape = (value: string, pos = from) => sql.escape?.(view.state, pos, value) ?? value;
    if (c.snippet) {
      snippet(escape(c.snippet))(view, completion, from, to);
      return;
    }
    const text = escape(c.insert ?? c.label);
    if (!c.addFrom) {
      // Every cursor, so a template variable used twice (`$alias$`) follows along.
      view.dispatch({
        ...insertCompletionText(view.state, text, from, to),
        userEvent: "input.complete",
        annotations: pickedCompletion.of(completion),
      });
      if (c.retrigger) setTimeout(() => startCompletion(view), 0);
      else finishTemplateField(view);
      return;
    }
    const changes: Array<{ from: number; to?: number; insert: string }> = [{ from, to, insert: text }];
    // Re-read the statement as it is now: the user may have typed on since the popup opened.
    const a = analyze(sql.text(view.state), to, driver);
    if (a.fromInsert !== null) {
      const clause = ` ${a.lowerKeywords ? "from" : "FROM"} ${c.addFrom}`;
      // Embedded SQL: the statement's end may not be a place in the host file's strings.
      if (a.fromInsert <= to || (sql.at && !sql.at(view.state, a.fromInsert))) changes[0]!.insert += escape(clause);
      else changes.push({ from: a.fromInsert, insert: escape(clause, a.fromInsert) });
    }
    view.dispatch({
      changes,
      selection: { anchor: from + text.length },
      userEvent: "input.complete",
      annotations: pickedCompletion.of(completion),
      scrollIntoView: true,
    });
  };
}

/** Picking an item for a template field moves on to the next field, as in IDEA. */
function finishTemplateField(view: EditorView) {
  if (hasNextSnippetField(view.state)) nextSnippetField(view);
}

/**
 * Context-aware SQL completion against the bound data source's schema (see
 * `sql/analyze` and `sql/complete`); keywords and functions without one.
 */
/**
 * The databases of Snowflake data source `id` with their loaded schemas and tables, so
 * completion can follow `database.schema.table` beyond the console's own database.
 */
function catalogOf(id: string): SqlCatalog | undefined {
  const st = useDatabase.getState();
  const { id: sourceId, database: bound } = splitTarget(id);
  const listed = st.databases[sourceId];
  const dbs = listed?.status === "ok" ? listed.value : null;
  // What introspection read comes first (it is there before connecting); a database it has not
  // reached falls back to what the tree loaded.
  const read = st.catalogs[sourceId]?.databases ?? {};
  if (!dbs && !Object.keys(read).length) return undefined;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const target = (database: string) => (dbs ? targetOf(sourceId, database, dbs.current) : null);
  const schemas = (database: string) => {
    if (read[database]) return read[database].map((s) => s.name);
    const at = target(database);
    const list = at ? st.schemas[at] : undefined;
    return list?.status === "ok" ? list.value : null;
  };
  const current = bound ?? dbs?.current ?? "";
  return {
    databases: dbs?.names ?? Object.keys(read),
    schemas,
    tables: (database, schema) => {
      const known = read[database]?.find((s) => same(s.name, schema));
      if (known) return known.tables.map((t) => ({ name: t.name, view: !isTable(t.kind) }));
      const exact = schemas(database)?.find((s) => same(s, schema));
      const at = target(database);
      const list = exact && at ? st.tables[tablesKey(at, exact)] : undefined;
      return list?.status === "ok" ? list.value.map((t) => ({ name: t.name, view: !isTable(t.kind) })) : null;
    },
    search: (prefix, limit) => {
      const wanted = prefix.toLowerCase();
      const found: Array<{ database: string; schema: string; name: string; view: boolean }> = [];
      for (const [database, list] of Object.entries(read)) {
        // The console's own database is in the schema model already.
        if (same(database, current)) continue;
        for (const schema of list)
          for (const t of schema.tables) {
            if (!t.name.toLowerCase().startsWith(wanted)) continue;
            found.push({ database, schema: schema.name, name: t.name, view: !isTable(t.kind) });
            if (found.length >= limit) return found;
          }
      }
      return found;
    },
  };
}

/** Loads what `database.` / `database.schema.` at the caret needs before it is completed. */
async function loadQualified(id: string, qualifier: readonly string[]): Promise<void> {
  if (!allowsPassiveConsoleMetadata(id)) return;
  const current = databaseRequest(id);
  const sourceId = splitTarget(id).id;
  // Introspection has it: nothing to load (and no reason to connect for it).
  const wanted = (qualifier[0] ?? "").toLowerCase();
  const read = useDatabase.getState().catalogs[sourceId]?.databases ?? {};
  if (Object.keys(read).some((d) => d.toLowerCase() === wanted)) return;
  if (!useDatabase.getState().databases[sourceId]) await loadDatabases(sourceId);
  if (!current()) return;
  const dbs = useDatabase.getState().databases[sourceId];
  if (dbs?.status !== "ok") return;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const database = dbs.value.names.find((d) => same(d, qualifier[0] ?? ""));
  if (!database) return;
  if (useDatabase.getState().catalogs[sourceId]?.databases[database]) return;
  const target = targetOf(sourceId, database, dbs.value.current);
  if (!allowsPassiveConsoleMetadata(target)) return;
  if (!useDatabase.getState().schemas[target]) await loadSchemas(target);
  if (!current() || !allowsPassiveConsoleMetadata(target)) return;
  if (qualifier.length < 2) return;
  const list = useDatabase.getState().schemas[target];
  const schema = list?.status === "ok" ? list.value.find((s) => same(s, qualifier[1]!)) : undefined;
  if (schema && !useDatabase.getState().tables[tablesKey(target, schema)]) await loadTables(target, schema);
}

/**
 * {@link completionSource} for SQL in another language's file, which can be the first thing opened:
 * it first reads the data sources and, unless metadata is paused, the schema, so the popup that opens
 * while typing already lists tables and columns.
 */
export function embeddedCompletionSource(path: string, sql: SqlText): CompletionSource {
  const complete = completionSource(path, sql);
  return async (ctx) => {
    if (sql.at && !sql.at(ctx.state, ctx.pos)) return null;
    if (!useDatabase.getState().loaded) await loadSources();
    const id = consoleSource(path);
    if (id && allowsPassiveConsoleMetadata(id)) await loadCompletion(id);
    return complete(ctx);
  };
}

/** SQL completion in `path`, where `sql` says the SQL is (the whole file, or a mapper's statements). */
export function completionSource(path: string, sql: SqlText = WHOLE_FILE): CompletionSource {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    if (sql.at && !sql.at(ctx.state, ctx.pos)) return null;
    const id = consoleSource(path);
    const current = id ? databaseRequest(id) : projectRequest();
    const source = sourceById(id);
    const driver = sqlDriverOf(source);
    // A custom JDBC source (`driver: "jdbc"`) says nothing about how its server folds
    // identifiers; its URL does (`jdbc:oracle:thin:@…`). Quoting follows that dialect.
    const dialect = driver === "jdbc" ? jdbcDialect(source?.url) : null;
    const model = id ? relationModel(id) : null;
    if (id && !model && allowsPassiveConsoleMetadata(id)) void loadCompletion(id);
    // Unqualified names resolve in the console's active schema (IDEA's schema dropdown).
    const schema = consoleSchema(path);
    const scoped = model && schema ? { ...model, defaultSchema: schema } : model;
    // A selected template placeholder (`alias`) is about to be replaced: analyze without it.
    const sel = ctx.state.selection.main;
    const placeholder = !sel.empty && (ctx.pos === sel.from || ctx.pos === sel.to);
    const doc = sql.text(ctx.state);
    const analysis = placeholder
      ? analyze(doc.slice(0, sel.from) + doc.slice(sel.to), sel.from, driver)
      : analyze(doc, ctx.pos, driver);
    if (!ctx.explicit && !shouldAutoCompleteSql(analysis)) return null;
    let catalog: SqlCatalog | undefined;
    if (id && driver === "snowflake") {
      if (analysis.qualifier?.length) await loadQualified(id, analysis.qualifier).catch(() => {});
      catalog = catalogOf(id);
    } else if (
      id &&
      driver === "duckdb" &&
      analysis.context.kind === "table" &&
      (analysis.qualifier?.length ?? 0) < 3
    ) {
      catalog = await loadDuckdbCatalog(id, analysis.qualifier?.[0]).catch(() => undefined);
    }
    if (ctx.aborted || !current() || consoleSource(path) !== id) return null;
    const candidates = sqlCandidates({
      model: scoped,
      analysis,
      driver,
      dialect,
      sourceName: source?.name ?? undefined,
      catalog,
    });
    if (!candidates.length) return null;
    // The editor's relevance sort reads sortText instead of CodeMirror's boost.
    const hasJoins = candidates.some((c) => c.kind === "join");
    return {
      from: analysis.prefix.from,
      options: candidates.map((c) => ({
        label: c.label,
        detail: c.tail,
        typeText: c.type,
        icon: iconOf(c),
        type: c.kind === "keyword" ? "keyword" : c.kind,
        boost: Math.max(-99, Math.min(99, c.boost)),
        sortText: hasJoins ? String(c.kind === "join" ? 100 - c.boost : 100).padStart(3, "0") + c.label : undefined,
        info: c.doc ? () => docNode(c.doc!) : undefined,
        apply: applyCandidate(c, driver, sql),
      })),
      validFor: /^[\p{L}\p{N}_$]*$/u,
    };
  };
}

// `filter: false` marks the empty list as the final answer, so the fallback does not move on to the grammar's keywords.
const noKeywords: CompletionSource = (ctx) => ({ from: ctx.pos, options: [], filter: false });

function editorDriverOf(path: string): SqlDriver {
  return sqlDriverOf(sourceById(consoleSource(path)));
}

const oracleEditorLanguage = sqlEditorLanguage(PLSQL);
const postgresEditorLanguage = sqlEditorLanguage(PostgreSQL);

/** Standalone files can override the parser without changing their bound data source. */
function dialectColours(path: string): Extension {
  const slot = new Compartment();
  const dialect = () => {
    const driver = editorDriverOf(path);
    return configuredSqlFileDialect(path) ?? (driver === "duckdb" || driver === "snowflake" ? driver : "generic");
  };
  const colours = (driver: ReturnType<typeof dialect>): Extension => {
    if (driver === "oracle") return Prec.high(oracleEditorLanguage.extension);
    if (driver === "postgres") return Prec.high(postgresEditorLanguage.extension);
    if (driver === "duckdb") return Prec.high(duckdbLanguage().extension);
    return driver === "snowflake" ? Prec.high(snowflakeLanguage().extension) : [];
  };
  const initial = dialect();
  return [
    sqlBackslashEscapes.of(() =>
      ["mysql", "clickhouse", "snowflake"].includes(configuredSqlFileDialect(path) ?? editorDriverOf(path)),
    ),
    slot.of(colours(initial)),
    ViewPlugin.define((view) => {
      let shown = initial;
      const update = () => {
        const driver = dialect();
        if (driver === shown) return;
        shown = driver;
        view.dispatch({ effects: slot.reconfigure(colours(driver)) });
      };
      const stopDatabase = useDatabase.subscribe(update);
      const stopSettings = useProject.subscribe(update);
      const stopRoots = useProjectViewRoots.subscribe((state, previous) => {
        if (state.roots.get(DB_CONSOLES_ROOT)?.path !== previous.roots.get(DB_CONSOLES_ROOT)?.path) update();
      });
      return {
        destroy: () => {
          stopDatabase();
          stopSettings();
          stopRoots();
        },
      };
    }),
  ];
}

/** Live template contexts at a position (`sql-statement` / `sql-query` / `sql-code`). */
function templateContextsAt(path: string) {
  return (state: EditorState, pos: number): readonly string[] =>
    templateContexts(analyze(state.doc.toString(), pos, editorDriverOf(path)));
}

/**
 * A template ending right after a qualifier (`selw`: `where o.|`) opens column
 * completion there; its other fields complete through the templates feature.
 */
const completeAfterTemplate = EditorView.updateListener.of((u) => {
  if (u.docChanged || !u.selectionSet || u.transactions.some((tr) => tr.isUserEvent("select"))) return;
  const active = (s: EditorState) => hasNextSnippetField(s) || hasPrevSnippetField(s);
  if (!active(u.startState) || active(u.state)) return;
  const head = u.state.selection.main.head;
  if (!u.state.selection.main.empty || u.state.sliceDoc(head - 1, head) !== ".") return;
  setTimeout(() => {
    if (u.view.state.selection === u.state.selection) startCompletion(u.view);
  }, 0);
});

/** Repeat the SQL comment prefix and its whitespace while preserving the pasted text's indentation. */
const pasteInComment = Prec.lowest(
  EditorState.transactionFilter.of((tr) => {
    const state = tr.startState;
    if (!tr.isUserEvent("input.paste") || !tr.docChanged || state.selection.ranges.length !== 1) return tr;
    const { from, to } = state.selection.main;
    const line = state.doc.lineAt(from);
    if (to > line.to || tr.newDoc.lines <= state.doc.lines) return tr;
    // Only transform pastes at the selection. Leave whole lines pasted above the caret alone.
    let pasted = "";
    tr.changes.iterChanges((start, stop, _newFrom, _newTo, content) => {
      if (start === from && stop === to) pasted = content.toString();
    });
    if (!pasted.includes("\n")) return tr;
    const comment = ensureSyntaxTree(state, from, 20)?.resolveInner(from, -1);
    if (comment?.name !== "LineComment") return tr;
    const marker = /^(?:--|#)[ \t]*/.exec(state.sliceDoc(comment.from, from))?.[0];
    if (!marker) return tr;
    const indent = /^[ \t]*/.exec(line.text)![0];
    const prefix = indent + marker;
    const insert = pasted.replace(/\n/g, () => "\n" + prefix);
    return {
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
      userEvent: "input.paste",
      annotations: indentedPaste.of(true),
      scrollIntoView: true,
    };
  }),
);

export function consoleExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== SQL_LANGUAGE || ctx.virtual) return [];
  if (ctx.readOnly) return ctx.large ? [] : dialectColours(ctx.path);
  if (ctx.large) {
    return [consolePath.of(ctx.path), executionMarks, inlineField, syncInline, showPanel.of(consolePanel(ctx.path))];
  }
  return [
    consolePath.of(ctx.path),
    executionMarks,
    previewField,
    previewSync,
    inlineField,
    syncInline,
    showPanel.of(consolePanel(ctx.path)),
    pasteInComment,
    // Shorten the SQL delay so continuous typing does not keep resetting the default 100 ms timer.
    // Briefly batch rapid edits. The editor still controls completion sources and the auto-popup setting.
    autocompletion({ activateOnTypingDelay: 35 }),
    EditorState.languageData.of(() => [
      { openideaCompletion: completionSource(ctx.path), [TEMPLATE_CONTEXT_KEY]: templateContextsAt(ctx.path) },
    ]),
    completeAfterTemplate,
    valuesInfo(ctx.path),
    sqlSupport(ctx.path),
    dialectColours(ctx.path),
    // The grammar's keyword list would duplicate ours (it is the fallback without a language server).
    Prec.highest(EditorState.languageData.of(() => [{ autocomplete: noKeywords }])),
  ];
}
