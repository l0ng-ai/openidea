/**
 * Read-only partial table preview for `.csv` / `.tsv` files too large to open as text:
 * reads bounded byte chunks on demand via `fsReadRange`, reuses the normal Data tab's
 * delimiter/header detection and `DataView` grid, and offers Load More, Open in Hex View,
 * and Open in Associated Application.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTabs } from "@/editor/core/controller";
import { executeAction, getAction } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { canOpenWithSystemApp } from "@/platform/fileManager";
import { txNumber, useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { bindingsFor, isFindStroke, normalizeBinding, registerKeyClaim } from "@/platform/keymap";
import { Checkbox, Icon, T } from "@/ui";
import { editorService, usePaneShown, type EditorInput } from "@/workbench/contributions";
import {
  CSV_PREVIEW_CHUNK_BYTES,
  CSV_PREVIEW_MAX_BYTES_PER_LOAD,
  CsvStreamParser,
  MAX_OPEN_TEXT_SIZE,
  decodeBase64Bytes,
  formatPreviewPercent,
  formatPreviewSize,
  type CsvPreviewInputData,
} from "./csvPreview";
import { useCsvLastSearch, useCsvSearches } from "./csvModes";
import { DataView, EMPTY_SEARCH, type DataPanel, type DataSearch, type DataViewProps } from "./DataView";
import styles from "./Database.module.css";

const DELIMITER_NAMES: Record<string, string> = { ",": "Comma", ";": "Semicolon", "\t": "Tab", "|": "Pipe" };
const OPEN_WITH_APP = "project.openWithAssociatedApp";
const OPEN_IN_HEX = "viewers.openInHex";

function findAction(stroke: string, stepping: boolean) {
  const matches = (id: string) => bindingsFor(id).some((b) => normalizeBinding(b) === stroke);
  if (stepping) {
    if (matches("find.next")) return "find.next" as const;
    if (matches("find.previous")) return "find.previous" as const;
  }
  return isFindStroke(stroke) ? ("find.inFile" as const) : undefined;
}

export function CsvPreviewEditor({ input }: { input: EditorInput }) {
  const tx = useTx();
  const shown = usePaneShown();
  const path = input.path!;
  const initialSize = (input.data as CsvPreviewInputData | undefined)?.size ?? 0;

  const parserRef = useRef<CsvStreamParser | null>(null);
  const offsetRef = useRef(0);
  const totalRef = useRef(initialSize);
  const loadingRef = useRef(false);
  const sessionRef = useRef<{ cancelled: boolean }>({ cancelled: false });

  const [total, setTotal] = useState(initialSize);
  const [bytesLoaded, setBytesLoaded] = useState(0);
  const [eof, setEof] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [header, setHeader] = useState<boolean | undefined>(undefined);
  const [revision, setRevision] = useState(0);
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

  const loadMore = useCallback(async () => {
    if (loadingRef.current) return;
    const parser = parserRef.current;
    if (!parser) return;
    const session = sessionRef.current;
    loadingRef.current = true;
    setLoading(true);
    setError(null);
    let stepBytes = 0;
    let reachedEnd = false;
    let latestTotal = totalRef.current;
    try {
      let addedRows = 0;
      while (stepBytes < CSV_PREVIEW_MAX_BYTES_PER_LOAD) {
        // oxlint-disable-next-line no-await-in-loop -- sequential file offsets
        const range = await call(commands.fsReadRange(path, offsetRef.current, CSV_PREVIEW_CHUNK_BYTES));
        if (session.cancelled) return;
        latestTotal = range.total;
        totalRef.current = latestTotal;
        const bytes = decodeBase64Bytes(range.data);
        const nextOffset = offsetRef.current + bytes.length;
        reachedEnd = bytes.length === 0 || nextOffset >= range.total;
        offsetRef.current = nextOffset;
        stepBytes += bytes.length;
        addedRows += parser.pushBytes(bytes, reachedEnd);
        // Keep reading within the per-step cap until at least 2 records exist so header detection can evaluate.
        if (reachedEnd || (addedRows > 0 && parser.recordCount >= 2)) break;
      }
      if (session.cancelled) return;
      setTotal(latestTotal);
      setBytesLoaded(offsetRef.current);
      setEof(reachedEnd);
      setRevision((r) => r + 1);
    } catch (e) {
      if (session.cancelled) return;
      if (stepBytes > 0) {
        setTotal(latestTotal);
        setBytesLoaded(offsetRef.current);
        setEof(reachedEnd);
        setRevision((r) => r + 1);
      }
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!session.cancelled) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  }, [path]);

  useEffect(() => {
    const session = { cancelled: false };
    sessionRef.current = session;
    parserRef.current = new CsvStreamParser(path);
    offsetRef.current = 0;
    totalRef.current = initialSize;
    loadingRef.current = false;
    setTotal(initialSize);
    setBytesLoaded(0);
    setEof(false);
    setError(null);
    setHeader(undefined);
    setRevision(0);
    void loadMore();
    return () => {
      session.cancelled = true;
      loadingRef.current = false;
    };
    // Initial load resets only when the file path changes.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  // Zero-copy read-only snapshot; header toggle updates immediately without re-reading disk or cloning rows.
  const snapshot = useMemo(
    () => (revision === 0 ? null : (parserRef.current?.snapshot(header) ?? null)),
    [revision, header],
  );

  const hasMore = !eof && bytesLoaded < total;
  const dataVisible = !!snapshot && (snapshot.columns.length > 0 || !hasMore);

  // ⌘F / Ctrl+F inside the preview searches the table only while this keepAlive tab is the shown one.
  useEffect(() => {
    if (!shown || !dataVisible) return;
    return registerKeyClaim((e, stroke) => {
      const el = root.current;
      const keys = useContextKeys.getState();
      if (!el || el.closest("[inert]") || keys.popupOpen || keys.dbJsonValueFocus) return false;
      const target = e.target;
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
    });
  }, [shown, dataVisible, searchOpen]);

  const onReachEnd = useCallback(() => {
    if (hasMore && !loadingRef.current && !error) void loadMore();
  }, [hasMore, error, loadMore]);

  const columns = useMemo(() => snapshot?.columns.map((name) => ({ name, type: "" })) ?? [], [snapshot]);
  const value = useMemo(() => snapshot?.cell ?? (() => ""), [snapshot]);

  const loadedText = formatPreviewSize(bytesLoaded);
  const totalText = formatPreviewSize(total);
  const percentText = formatPreviewPercent(bytesLoaded, total);
  const delimiter = tx(DELIMITER_NAMES[snapshot?.delimiter ?? ","] ?? "Comma");
  const count = snapshot?.rowCount ?? 0;

  return (
    <div ref={root} className={styles.csvEditor}>
      <div className={styles.csvPreviewBanner} role="status">
        <span className={styles.csvPreviewNotice}>
          <Icon name="lock" size={14} className={styles.csvPreviewIcon} />
          <span>
            {hasMore
              ? tx`Showing ${loadedText} of ${totalText} (${percentText}) — read-only preview.`
              : tx`Showing all ${totalText} — read-only preview.`}
          </span>
        </span>
        <div className={styles.csvPreviewActions}>
          {hasMore && (
            <button type="button" className={styles.csvPreviewLink} disabled={loading} onClick={() => void loadMore()}>
              {loading ? <T>Loading…</T> : <T>Load More</T>}
            </button>
          )}
          {total > 0 && total <= MAX_OPEN_TEXT_SIZE && (
            <button
              type="button"
              className={styles.csvPreviewLink}
              onClick={() => void editorService().openFile(path, { asText: true })}
            >
              <T>Open as Text</T>
            </button>
          )}
          {getAction(OPEN_IN_HEX) && (
            <button
              type="button"
              className={styles.csvPreviewLink}
              onClick={() => void executeAction(OPEN_IN_HEX, { path, size: total, binary: false })}
            >
              <T>Open in Hex View</T>
            </button>
          )}
          {canOpenWithSystemApp() && getAction(OPEN_WITH_APP) && (
            <button
              type="button"
              className={styles.csvPreviewLink}
              onClick={() => void executeAction(OPEN_WITH_APP, path)}
            >
              <T>Open in Associated Application</T>
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className={styles.csvPreviewError} role="alert">
          <span>{tx`Cannot read the file: ${error}`}</span>
          <button type="button" className={styles.csvPreviewLink} disabled={loading} onClick={() => void loadMore()}>
            <T>Retry</T>
          </button>
        </div>
      )}

      {!snapshot ? (
        <div className={styles.csvStatus}>{loading ? <T>Loading preview…</T> : null}</div>
      ) : snapshot.columns.length === 0 && hasMore ? (
        <div className={styles.csvStatus}>
          {tx`No complete rows in the first ${loadedText}. Click Load More or open in Hex View.`}
        </div>
      ) : (
        <div className={styles.csvData}>
          <div className={styles.toolbar}>
            <Checkbox label="First row is header" checked={snapshot.header} onChange={setHeader} />
            <span className={styles.spacer} />
            <span className={styles.csvSummary}>
              {tx`Delimiter: ${delimiter}`} · {tx`${txNumber(count)} rows`}
            </span>
          </div>
          <div className={styles.fill}>
            <DataView
              columns={columns}
              rowCount={snapshot.rowCount}
              value={value}
              panel={panel}
              onPanelChange={setPanel}
              searchOpen={searchOpen}
              onSearchOpenChange={setSearchOpen}
              search={saved?.search ?? EMPTY_SEARCH}
              onSearchChange={onSearchChange}
              findRequest={findRequest}
              editable={false}
              plainText
              onReachEnd={hasMore ? onReachEnd : undefined}
              aria-label={tx("Table view of the file")}
            />
          </div>
        </div>
      )}
    </div>
  );
}
