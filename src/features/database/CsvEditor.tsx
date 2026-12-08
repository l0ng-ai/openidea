/**
 * `.csv` / `.tsv` files with DataGrip's Text / Data tabs under the editor: Data shows the text
 * as a table with the result grid's sort, local filter and search; editing a cell rewrites that
 * field in the text (one undo step in the editor). Large files are parsed in a worker; the table
 * re-reads the text after edits only while it is shown.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { editorsFor } from "@/editor/api";
import { useTabs } from "@/editor/core/controller";
import { useContextKeys } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { bindingsFor, normalizeBinding, registerKeyClaim } from "@/platform/keymap";
import { Checkbox, Tabs, T } from "@/ui";
import { csvCellAt, csvField, csvFieldRange, type CsvTable } from "./csv";
import {
  initialCsvMode,
  selectCsvMode,
  useCsvLastSearch,
  useCsvModes,
  useCsvReveals,
  useCsvSearches,
  useCsvVersions,
  type CsvMode,
} from "./csvModes";
import { DataView, EMPTY_SEARCH, type DataPanel, type DataSearch, type DataViewProps } from "./DataView";
import styles from "./Database.module.css";

const DELIMITER_NAMES: Record<string, string> = { ",": "Comma", ";": "Semicolon", "\t": "Tab", "|": "Pipe" };

function CsvData({ path }: { path: string }) {
  const version = useCsvVersions((s) => s[path] ?? 0);
  const [header, setHeader] = useState<boolean | undefined>();
  const [table, setTable] = useState<CsvTable | null>(null);
  const [failed, setFailed] = useState(false);
  const [panel, setPanel] = useState<DataPanel | null>(null);
  const saved = useCsvSearches((s) => s[path]);
  const searchOpen = saved?.open ?? false;
  const keepSearch = (next: { open: boolean; search: DataSearch }) => {
    useCsvSearches.setState({ [path]: next });
    if (next.search.query) useCsvLastSearch.setState({ search: { ...next.search, current: 0 } });
  };
  const setSearchOpen = (open: boolean) => {
    const current = useCsvSearches.getState()[path]?.search;
    keepSearch({ open, search: current ?? useCsvLastSearch.getState().search ?? EMPTY_SEARCH });
  };
  const onSearchChange = (search: DataSearch) => keepSearch({ open: searchOpen, search });
  const [findRequest, setFindRequest] = useState<DataViewProps["findRequest"]>(null);
  const root = useRef<HTMLDivElement>(null);
  // Find searches the table, as in IDEA's CSV table editor, instead of the hidden text's Find bar.
  useEffect(
    () =>
      registerKeyClaim((e, stroke) => {
        const el = root.current;
        const keys = useContextKeys.getState();
        if (!el || failed || el.closest("[inert]") || keys.popupOpen || keys.dbJsonValueFocus) return false;
        const target = e.target;
        // Next / Previous only from the table, so a Find bar left open on the text keeps them.
        const action = findAction(stroke, searchOpen && target instanceof Node && el.contains(target));
        const pane = el.closest("[data-pane-id]");
        if (
          !action ||
          !pane ||
          pane.getAttribute("data-pane-id") !== useTabs.getState().activePane ||
          !(target instanceof Node) ||
          (target !== document.body && !pane.contains(target))
        )
          return false;
        e.preventDefault();
        e.stopPropagation();
        setFindRequest({ action });
        return true;
      }),
    [searchOpen, failed],
  );
  // A navigation into the text while the table is shown (Find in Files, Go to Line) selects its cell.
  const reveal = useCsvReveals((s) => s[path]);
  const [shownFrom] = useState(() => useCsvReveals.getState()[path]?.seq ?? 0);
  const revealCell = useMemo(() => {
    if (!table || !reveal || reveal.seq <= shownFrom) return null;
    const text = editorsFor(path)[0]?.view.state.doc.toString();
    const cell = text == null ? null : csvCellAt(text, table.delimiter, reveal.offset);
    const row = cell ? cell.record - (table.header ? 1 : 0) : -1;
    return cell && row >= 0 && cell.col < table.columns.length ? { row, col: cell.col } : null;
  }, [table, reveal, path, shownFrom]);

  useEffect(() => {
    const text = editorsFor(path)[0]?.view.state.doc.toString();
    if (text == null) return;
    const worker = new Worker(new URL("./csv.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<CsvTable>) => {
      worker.terminate();
      setFailed(false);
      setTable(e.data);
    };
    worker.onerror = () => {
      worker.terminate();
      setFailed(true);
    };
    worker.postMessage({ text, path, header });
    return () => worker.terminate();
  }, [path, version, header]);

  const columns = useMemo(() => table?.columns.map((name) => ({ name, type: "" })) ?? [], [table]);
  const editor = editorsFor(path)[0];
  const editable = !!editor && !editor.view.state.readOnly;
  const onEdit = (row: number, col: number, cell: string | null) => {
    const view = editorsFor(path)[0]?.view;
    if (!view || !table || view.state.readOnly) return;
    const text = view.state.doc.toString();
    const field = csvFieldRange(text, table.delimiter, row + (table.header ? 1 : 0), col);
    if (!field) return;
    const value = table.delimiter.repeat(field.missing) + csvField(cell ?? "", table.delimiter);
    view.dispatch({ changes: { from: field.from, to: field.to, insert: value }, userEvent: "input.csv" });
  };
  const value = useMemo(() => {
    const rows = table?.rows ?? [];
    return (r: number, c: number) => rows[r]?.[c] ?? "";
  }, [table]);

  // While the table loads, Find is still claimed: the table opens its search once it is shown.
  if (!table)
    return (
      <div ref={root} className={styles.csvStatus}>
        {failed ? <T>Cannot read the file as a table</T> : null}
      </div>
    );
  const delimiter = tx(DELIMITER_NAMES[table.delimiter] ?? "Comma");
  const count = table.rows.length;
  return (
    <div ref={root} className={styles.csvData}>
      <div className={styles.toolbar}>
        <Checkbox label="First row is header" checked={table.header} onChange={setHeader} />
        <span className={styles.spacer} />
        <span className={styles.csvSummary}>
          {tx`Delimiter: ${delimiter}`} · {tx`${count} rows`}
        </span>
      </div>
      <div className={styles.fill}>
        <DataView
          columns={columns}
          rowCount={table.rows.length}
          value={value}
          panel={panel}
          onPanelChange={setPanel}
          searchOpen={searchOpen}
          onSearchOpenChange={setSearchOpen}
          search={saved?.search ?? EMPTY_SEARCH}
          onSearchChange={onSearchChange}
          findRequest={findRequest}
          revealCell={revealCell}
          editable={editable}
          onEdit={onEdit}
          aria-label={tx("Table view of the file")}
        />
      </div>
    </div>
  );
}

function findAction(stroke: string, stepping: boolean) {
  // PreviewFind's order: Next and Previous win over Find when they share a stroke.
  const ids = stepping ? (["find.next", "find.previous", "find.inFile"] as const) : (["find.inFile"] as const);
  return ids.find((id) => bindingsFor(id).some((b) => normalizeBinding(b) === stroke));
}

export function CsvEditor({ path, tabId, children }: { path: string; tabId: string; children: ReactNode }) {
  const [initial] = useState(initialCsvMode);
  const mode = useCsvModes((s) => s[tabId]) ?? initial;
  // Fixed once the editor opens: a view chosen in another CSV editor later doesn't switch this one.
  useEffect(() => {
    if (useCsvModes.getState()[tabId] === undefined) useCsvModes.setState({ [tabId]: initial });
  }, [tabId, initial]);
  return (
    <div className={styles.csvEditor}>
      <div className={clsx(styles.csvSource, mode === "data" && styles.csvHidden)}>{children}</div>
      {mode === "data" && <CsvData path={path} />}
      <Tabs
        variant="compact"
        className={styles.csvTabs}
        items={[
          { id: "text", label: "Text" },
          { id: "data", label: "Data" },
        ]}
        activeId={mode}
        onSelect={(id) => selectCsvMode(tabId, id as CsvMode)}
        aria-label={tx("CSV editor view")}
      />
    </div>
  );
}
