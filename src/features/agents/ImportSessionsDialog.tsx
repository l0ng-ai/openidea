/** Pick external sessions and import them as agent tasks. */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { Button, Dialog, Icon, List, SearchField, Spinner, T, listNavigate, rowSelectionMode, selectRow } from "@/ui";
import { useRowHeight } from "@/ui/density";
import { hasPrimaryModifier } from "@/platform/keymap";
import { relativePath, useProject } from "@/platform/project";
import { formatMessage, useTx, type tx } from "@/platform/i18n";
import { age, providerIcon } from "./model";
import {
  externalKey,
  forkExternalSessions,
  hideImportSessions,
  importExternalSessions,
  refreshExternalSessions,
  useAgents,
} from "./store";
import styles from "./Agents.module.css";

const ROW = 24;

interface Row {
  key: string;
  provider: string;
  sessionId: string;
  title: string;
  cwd: string | null;
  folder: string;
  updatedMs: number;
  createdMs: number | null;
  /** Open in another app, which would keep writing to it too. */
  inUse: boolean;
  /** Has a transcript to copy; a session an ACP agent lists can only be imported. */
  forkable: boolean;
}

interface Selection {
  leadKey: string | null;
  anchorKey: string | null;
  keys: ReadonlySet<string> | null;
}

export function ImportSessionsOverlay() {
  const open = useAgents((s) => s.importOpen);
  return open ? <ImportSessionsDialog /> : null;
}

/** `cwd` shown relative to the project; empty when it is the project root. */
function folderOf(cwd: string | null, root: string | undefined): string {
  if (!cwd || cwd === root) return "";
  return root ? relativePath(root, cwd) : cwd;
}

/** Tooltip lines for a session row: title, where it ran, and when. */
function sessionTooltip(s: Row, translate: typeof tx): string {
  const lines = [s.title];
  if (s.cwd) lines.push(s.cwd);
  const localeTime = (ms: number) => new Date(ms).toLocaleString();
  if (s.createdMs != null)
    lines.push(formatMessage(translate("Created: {time}"), { time: localeTime(s.createdMs) }));
  if (s.updatedMs > 0)
    lines.push(formatMessage(translate("Last updated: {time}"), { time: localeTime(s.updatedMs) }));
  return lines.join("\n");
}

function ImportSessionsDialog() {
  const tx = useTx();
  const rowHeight = useRowHeight(ROW);
  const listId = useId();
  const root = useProject((s) => s.project?.root);
  const external = useAgents((s) => s.external);
  const externalError = useAgents((s) => s.externalError);
  const importing = useAgents((s) => s.importing);
  const providers = useAgents((s) => s.providers);
  // Scanned on every open, so sessions started meanwhile show up; no stale rows or "nothing found" first.
  const [loading, setLoading] = useState(true);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    void refreshExternalSessions().finally(() => live.current && setLoading(false));
    return () => {
      live.current = false;
    };
  }, []);
  const [query, setQuery] = useState("");
  // By key, so a filter or rescan never moves the selection onto another session.
  const [sel, setSel] = useState<Selection>({ leadKey: null, anchorKey: null, keys: null });
  const [progress, setProgress] = useState<{ done: number; total: number; fork?: boolean } | null>(null);
  // The batch's rows, listed while it imports (they leave `external` one by one).
  const [frozen, setFrozen] = useState<Row[] | null>(null);
  const abort = useRef<AbortController | null>(null);

  const matched = useMemo<Row[]>(() => {
    const q = query.trim().toLowerCase();
    return external
      .map((s) => ({
        key: externalKey(s.provider, s.sessionId),
        provider: s.provider,
        sessionId: s.sessionId,
        title: s.title,
        cwd: s.cwd ?? null,
        folder: folderOf(s.cwd ?? null, root),
        updatedMs: s.updatedMs ?? 0,
        createdMs: s.createdMs ?? null,
        inUse: s.inUse,
        forkable: s.forkable,
      }))
      .filter((r) => !importing.has(r.key))
      .filter(
        (r) =>
          !q ||
          r.title.toLowerCase().includes(q) ||
          r.folder.toLowerCase().includes(q) ||
          r.sessionId.toLowerCase().includes(q),
      );
  }, [external, importing, query, root]);
  // Every match is listed: the list is virtual, so a long history costs only the rows on screen.
  const view = frozen ?? matched;

  // The lead is drawn as selected: keep it on a selected row the list still shows, else on none.
  let lead = view.findIndex((r) => r.key === sel.leadKey);
  if (sel.keys) {
    if (lead < 0 || !sel.keys.has(view[lead]!.key)) lead = view.findIndex((r) => sel.keys!.has(r.key));
  } else if (lead < 0) lead = view.length ? 0 : -1;
  const chosen = sel.keys ? view.filter((r) => sel.keys!.has(r.key)) : lead >= 0 ? [view[lead]!] : [];
  const busy = progress !== null;
  const shown = !loading && !externalError;
  // Importing a session another app has open would let both write to it: a fork is a safe copy.
  const canFork = chosen.every((r) => r.forkable);
  const forkByDefault = canFork && chosen.some((r) => r.inUse);

  const select = (index: number, e?: KeyboardEvent | MouseEvent) => {
    if (busy) return;
    const anchor = view.findIndex((r) => r.key === sel.anchorKey);
    const next = selectRow(
      view,
      { lead, anchor: anchor < 0 ? lead : anchor, keys: sel.keys },
      index,
      rowSelectionMode(e),
    );
    setSel({ leadKey: view[next.lead]?.key ?? null, anchorKey: view[next.anchor]?.key ?? null, keys: next.keys });
  };
  const selectAll = () => {
    if (busy || !view.length) return;
    setSel({
      leadKey: view[Math.max(lead, 0)]!.key,
      anchorKey: view[0]!.key,
      keys: new Set(view.map((r) => r.key)),
    });
  };
  const runChosen = (fork: boolean) => {
    if (busy || !shown || !chosen.length || (fork && !canFork)) return;
    setFrozen(chosen);
    setSel({ leadKey: chosen[0]!.key, anchorKey: chosen[0]!.key, keys: new Set(chosen.map((r) => r.key)) });
    const total = chosen.length;
    setProgress({ done: 0, total, fork });
    const controller = new AbortController();
    abort.current = controller;
    const progress = (done: number) => live.current && setProgress({ done, total, fork });
    const finish = () => live.current && hideImportSessions();
    if (fork) {
      const batch = chosen.map((r) => ({
        provider: r.provider,
        sessionId: r.sessionId,
        cwd: r.cwd ?? root ?? "",
        title: r.title,
      }));
      void forkExternalSessions(batch, progress, controller.signal).finally(finish);
    } else {
      const batch = chosen.map((r) => ({ provider: r.provider, sessionId: r.sessionId, title: r.title }));
      void importExternalSessions(batch, progress, controller.signal).finally(finish);
    }
  };
  const importChosen = () => runChosen(false);
  // Cancel, Esc and the close button stop a running batch after the import in flight.
  const close = () => {
    abort.current?.abort();
    hideImportSessions();
  };
  const forkChosen = () => runChosen(true);
  const runDefault = () => runChosen(forkByDefault);
  const onFilterKey = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runDefault();
      return;
    }
    // Home / End move the caret in the filter text.
    if (e.key === "Home" || e.key === "End") return;
    const next = listNavigate(e.key, { items: view, active: lead, pageSize: 10 });
    if (next === null) return;
    e.preventDefault();
    select(next, e);
  };
  const onListKey = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runDefault();
    } else if (e.key.toLowerCase() === "a" && hasPrimaryModifier(e)) {
      e.preventDefault();
      selectAll();
    }
  };
  const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id;
  const importLabel = chosen.length > 1 ? tx`Import ${chosen.length}` : tx("Import");
  const forkLabel = chosen.length > 1 ? tx`Fork ${chosen.length}` : tx("Fork");

  return (
    <Dialog
      open
      onClose={close}
      title="Import Sessions"
      width={560}
      footerStart={
        <span className={styles.chooserFooter}>
          <Button onClick={selectAll} disabled={busy || !shown || !view.length}>
            <T>Select All</T>
          </Button>
          {progress ? (
            <span className={styles.chooserHint}>
              {progress.fork
                ? tx`Forking ${Math.min(progress.done + 1, progress.total)} of ${progress.total}…`
                : tx`Importing ${Math.min(progress.done + 1, progress.total)} of ${progress.total}…`}
            </span>
          ) : shown && forkByDefault ? (
            <span className={styles.chooserHint}>
              <T>Another app has this session open. Fork copies it so both can continue.</T>
            </span>
          ) : null}
        </span>
      }
      buttons={[
        { label: "Cancel", role: "cancel" },
        {
          label: forkLabel,
          role: forkByDefault ? "default" : undefined,
          onClick: forkChosen,
          disabled: busy || !shown || !chosen.length || !canFork,
        },
        {
          label: importLabel,
          role: forkByDefault ? undefined : "default",
          onClick: importChosen,
          disabled: busy || !shown || !chosen.length,
        },
      ]}
    >
      <div className={styles.chooser}>
        <SearchField
          value={query}
          onChange={setQuery}
          clearable
          placeholder={tx("Filter sessions")}
          aria-label={tx("Filter sessions")}
          role="combobox"
          aria-expanded
          aria-autocomplete="list"
          aria-controls={listId}
          aria-activedescendant={shown && lead >= 0 ? `${listId}-${lead}` : undefined}
          onKeyDown={onFilterKey}
        />
        <div
          className={styles.chooserList}
          onKeyDown={onListKey}
          onDoubleClick={(e) => {
            if ((e.target as Element).closest('[role="option"]')) runDefault();
          }}
        >
          {loading ? (
            <div className={styles.loading}>
              <Spinner />
            </div>
          ) : externalError ? (
            <div className={styles.empty}>{externalError}</div>
          ) : (
            <List<Row>
              id={listId}
              items={view}
              getKey={(r) => r.key}
              activeIndex={lead}
              onSelect={select}
              isSelected={(r) => !!sel.keys?.has(r.key)}
              rowHeight={rowHeight}
              aria-label={tx("Sessions from other apps")}
              empty={
                <div className={styles.empty}>
                  {query.trim() ? <T>No matching sessions</T> : <T>No sessions from other apps</T>}
                </div>
              }
              renderItem={(r) => (
                <span className={styles.chooserRow} title={sessionTooltip(r, tx)}>
                  <Icon name={providerIcon(r.provider)} size={16} label={providerName(r.provider)} />
                  <span className={styles.title}>{r.title}</span>
                  {r.folder && <span className={styles.chooserFolder}>{r.folder}</span>}
                  {r.inUse && (
                    <span className={styles.inUse} title={tx("Open in another app")}>
                      <T>In use</T>
                    </span>
                  )}
                  <span className={styles.age}>{age(r.updatedMs)}</span>
                </span>
              )}
            />
          )}
        </div>
      </div>
    </Dialog>
  );
}
