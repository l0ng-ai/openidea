/** Subversion Repository Browser (IDEA's SVN Repositories tool window) & Export dialog. */
import { useEffect, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import type { Commit, SvnDepth } from "@/bindings";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import {
  Button,
  Checkbox,
  Dialog,
  Input,
  Select,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  T,
  showContextMenu,
  type DialogButton,
  type SelectOption,
} from "@/ui";
import { notifications } from "@/workbench/contributions";
import { confirmDialog, openDialog, promptText } from "./dialogs";
import { formatTime } from "./model";
import { errorMessage, logConsole, runOp } from "./ops";
import { askSvnCheckout, SvnRepositoryTree, type SvnTreeSelection } from "./svnCheckout";
import { discardSvnLocation } from "./svnLocations";
import clsx from "clsx";
import { joinSvnUrl, normalizeSvnUrl } from "./svnUrls";
import commonStyles from "./common.module.css";

export { joinSvnUrl, normalizeSvnUrl };
import styles from "./svn.module.css";

export const SVN_DEPTH_OPTIONS: readonly SelectOption[] = [
  { value: "infinity", label: "Infinity (full recursion)" },
  { value: "immediates", label: "Immediates (direct children)" },
  { value: "files", label: "Files (direct file children)" },
  { value: "empty", label: "Empty (target only)" },
];

function parentUrl(url: string): string {
  const clean = normalizeSvnUrl(url);
  const idx = clean.lastIndexOf("/");
  if (idx <= clean.indexOf("://") + 2) return clean;
  return clean.slice(0, idx);
}

/** Validates an optional SVN revision (`HEAD`, numeric, or `{YYYY-MM-DD}`). */
export function validateSvnRevision(value: string): string | null {
  const rev = value.trim();
  if (!rev) return null;
  if (/^\d+$/.test(rev) || rev.toUpperCase() === "HEAD") return null;
  if (/^\{\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?Z?\}$/.test(rev)) return null;
  return "Enter HEAD, a numeric revision, or {YYYY-MM-DD}";
}

export function openSvnRepositoryBrowser(initialUrl?: string, initialRevision?: string) {
  openDialog((close) => (
    <SvnRepositoryBrowserDialog initialUrl={initialUrl} initialRevision={initialRevision} onClose={close} />
  ));
}

export interface PickedSvnTarget {
  url: string;
  revision: string | null;
}

export function pickSvnRemoteTarget(initialUrl?: string, initialRevision?: string): Promise<PickedSvnTarget | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: PickedSvnTarget | null, close: () => void) => {
      if (settled) return;
      settled = true;
      close();
      resolve(value);
    };
    openDialog((close) => (
      <SvnRepositoryBrowserDialog
        initialUrl={initialUrl}
        initialRevision={initialRevision}
        onPick={(url, revision) => finish({ url, revision }, close)}
        onClose={() => finish(null, close)}
      />
    ));
  });
}

export async function pickSvnRemoteUrl(initialUrl?: string): Promise<string | null> {
  return (await pickSvnRemoteTarget(initialUrl))?.url ?? null;
}

export function openSvnExportDialog(initialSource?: string, initialRevision?: string) {
  openDialog((close) => (
    <SvnExportDialog initialSource={initialSource} initialRevision={initialRevision} onClose={close} />
  ));
}

type DetailTab = "history" | "preview";

export function SvnRepositoryBrowserDialog({
  initialUrl,
  initialRevision = "",
  onPick,
  onClose,
}: {
  initialUrl?: string;
  initialRevision?: string;
  onPick?: (url: string, revision: string | null) => void;
  onClose: () => void;
}) {
  const [revision, setRevision] = useState(initialRevision);
  const [selected, setSelected] = useState<SvnTreeSelection | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>("history");
  const [reload, setReload] = useState<{ url: string; tick: number } | null>(null);
  const [previewState, setPreviewState] = useState<{
    key: string;
    content: string | null;
    error: string | null;
  }>({ key: "", content: null, error: null });
  const [historyState, setHistoryState] = useState<{
    key: string;
    commits: Commit[];
    error: string | null;
  }>({ key: "", commits: [], error: null });

  const revInvalid = validateSvnRevision(revision);
  const effectiveRev = !revInvalid && revision.trim() ? revision.trim() : null;
  const isHistorical = Boolean(effectiveRev && effectiveRev.toUpperCase() !== "HEAD");
  const refresh = (url: string) => setReload((r) => ({ url: normalizeSvnUrl(url), tick: (r?.tick ?? 0) + 1 }));

  const previewKey =
    detailTab === "preview" && selected?.kind === "file" && !revInvalid
      ? `${selected.url}::${effectiveRev ?? "HEAD"}`
      : "";
  useEffect(() => {
    if (!previewKey || !selected) return;
    let alive = true;
    const req = nextRequestId();
    logConsole("cmd", `svn cat ${effectiveRev ? `-r ${effectiveRev} ` : ""}${selected.url}`);
    void call(commands.svnCatUrl(req, selected.url, effectiveRev)).then(
      (content) => {
        if (alive) setPreviewState({ key: previewKey, content, error: null });
      },
      (e) => {
        if (alive) setPreviewState({ key: previewKey, content: null, error: errorMessage(e) });
      },
    );
    return () => {
      alive = false;
    };
  }, [previewKey, selected, effectiveRev]);

  const historyKey =
    detailTab === "history" && selected?.url && !revInvalid ? `${selected.url}::${effectiveRev ?? "HEAD"}` : "";
  useEffect(() => {
    if (!historyKey || !selected?.url) return;
    let alive = true;
    const req = nextRequestId();
    logConsole("cmd", `svn log --xml ${effectiveRev ? `-r ${effectiveRev}:1 ` : ""}--limit 100 ${selected.url}`);
    void call(commands.svnRemoteLog(req, selected.url, effectiveRev, 100)).then(
      (commits) => {
        if (alive) setHistoryState({ key: historyKey, commits, error: null });
      },
      (e) => {
        if (alive) setHistoryState({ key: historyKey, commits: [], error: errorMessage(e) });
      },
    );
    return () => {
      alive = false;
    };
  }, [historyKey, selected?.url, effectiveRev]);

  /** Checkout…: Destination Directory and SVN Checkout Options, then the checkout with its progress. */
  const checkoutTarget = async (target: SvnTreeSelection) => {
    const plan = await askSvnCheckout(target);
    if (plan) (await import("./clone")).runSvnCheckout(plan);
  };

  const createRemoteFolder = async (baseUrl: string) => {
    const nameRes = await promptText({
      title: "New Remote Folder",
      label: "Folder name:",
      okLabel: "Create",
      validate: (v) => (v.trim() && !v.trim().startsWith("-") ? null : tx("Enter a folder name")),
    });
    if (!nameRes) return;
    const msgRes = await promptText({
      title: "Commit Message",
      label: "Message:",
      initial: tx`Create folder ${nameRes.value.trim()}`,
      okLabel: "Create",
    });
    if (!msgRes) return;
    const targetUrl = joinSvnUrl(baseUrl, nameRes.value.trim());
    logConsole("cmd", `svn mkdir ${targetUrl}`);
    await runOp(tx("New Remote Folder"), () =>
      call(commands.svnRemoteMkdir(nextRequestId(), targetUrl, msgRes.value.trim() || "Create directory")),
    );
    refresh(baseUrl);
  };

  const copyRemoteItem = async (sourceUrl: string) => {
    const destRes = await promptText({
      title: "Branch or Tag",
      label: "Destination URL:",
      initial: parentUrl(sourceUrl),
      okLabel: "Copy",
      validate: (v) => (v.trim().includes("://") ? null : tx("Enter a destination URL")),
    });
    if (!destRes) return;
    const msgRes = await promptText({
      title: "Commit Message",
      label: "Message:",
      initial: "Copy in Subversion repository",
      okLabel: "Copy",
    });
    if (!msgRes) return;
    const destUrl = normalizeSvnUrl(destRes.value);
    logConsole("cmd", `svn copy ${sourceUrl} ${destUrl}`);
    await runOp(tx("Branch or Tag"), () =>
      call(commands.svnRemoteCopy(nextRequestId(), sourceUrl, destUrl, effectiveRev, msgRes.value.trim() || "Copy")),
    );
    refresh(parentUrl(destUrl));
  };

  const deleteRemoteItem = async (target: SvnTreeSelection) => {
    const ok = await confirmDialog({
      title: "Delete from Repository",
      message: tx`Delete ${target.url} from the Subversion repository?`,
      okLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    const msgRes = await promptText({
      title: "Commit Message",
      label: "Message:",
      initial: tx`Delete ${target.url.split("/").pop() ?? target.url}`,
      okLabel: "Delete",
    });
    if (!msgRes) return;
    logConsole("cmd", `svn delete ${target.url}`);
    await runOp(tx("Delete from Repository"), () =>
      call(commands.svnRemoteDelete(nextRequestId(), target.url, msgRes.value.trim() || "Delete")),
    );
    if (target.isRoot) await discardSvnLocation(target.url);
    else refresh(parentUrl(target.url));
    setSelected(null);
  };

  const openEntryContextMenu = (e: React.MouseEvent, entry: SvnTreeSelection) => {
    e.preventDefault();
    const dirTarget = entry.kind === "dir" ? entry.url : parentUrl(entry.url);
    showContextMenu({ x: e.clientX, y: e.clientY }, [
      { label: "Checkout…", disabled: entry.kind !== "dir", run: () => void checkoutTarget(entry) },
      { label: "Export…", run: () => openSvnExportDialog(entry.url, effectiveRev ?? undefined) },
      { kind: "separator" },
      { label: "Branch or Tag…", disabled: isHistorical, run: () => void copyRemoteItem(entry.url) },
      { label: "New Folder…", disabled: isHistorical, run: () => void createRemoteFolder(dirTarget) },
      { label: "Delete…", disabled: isHistorical, run: () => void deleteRemoteItem(entry) },
      { kind: "separator" },
      {
        label: "Copy URL",
        run: () => {
          void writeClipboardText(entry.url);
          notifications().notify({ group: "vcs", level: "info", title: tx("Copied URL") });
        },
      },
      { label: "Refresh", run: () => refresh(dirTarget) },
    ]);
  };

  const previewLoading = !!previewKey && previewState.key !== previewKey;
  const historyLoading = !!historyKey && historyState.key !== historyKey;

  const buttons: DialogButton[] = onPick
    ? [
        { label: "Cancel", role: "cancel" },
        {
          label: "Select",
          role: "default",
          disabled: !selected,
          onClick: () => {
            if (selected) onPick(selected.url, effectiveRev);
          },
        },
      ]
    : [{ label: "Close", role: "cancel" }];

  return (
    <Dialog
      open
      title={onPick ? tx("Select Subversion URL") : tx("Browse Subversion Repository")}
      onClose={onClose}
      buttons={buttons}
      width="min(940px, calc(100vw - 48px))"
      resizable="both"
    >
      <div className={styles.browserWrap}>
        <div className={styles.browserBar}>
          <Input
            mono
            className={styles.revInput}
            aria-label={tx("Revision")}
            value={revision}
            invalid={!!revInvalid}
            onChange={(e) => setRevision(e.target.value)}
            placeholder="HEAD"
          />
          {selected && !onPick && (
            <>
              <Button disabled={selected.kind !== "dir"} onClick={() => void checkoutTarget(selected)}>
                <T>Checkout…</T>
              </Button>
              <Button onClick={() => openSvnExportDialog(selected.url, effectiveRev ?? undefined)}>
                <T>Export…</T>
              </Button>
              <Button
                disabled={isHistorical}
                onClick={() =>
                  void createRemoteFolder(selected.kind === "dir" ? selected.url : parentUrl(selected.url))
                }
              >
                <T>New Folder…</T>
              </Button>
            </>
          )}
        </div>
        {revInvalid && <div className={commonStyles.error}>{tx(revInvalid)}</div>}

        <SplitGroup orientation="horizontal" className={styles.browserSplit}>
          <SplitPanel defaultSize={45} minSize={24}>
            <div className={styles.browserPane}>
              <SvnRepositoryTree
                revision={revInvalid ? null : effectiveRev}
                showFiles
                selected={selected}
                onSelect={setSelected}
                onContextMenu={openEntryContextMenu}
                initialUrl={initialUrl}
                reload={reload}
              />
            </div>
          </SplitPanel>

          <SplitHandle />

          <SplitPanel defaultSize={55} minSize={25}>
            <div className={styles.browserPane}>
              <div className={styles.browserTabs}>
                <Button
                  variant={detailTab === "history" ? "primary" : undefined}
                  onClick={() => setDetailTab("history")}
                >
                  <T>History</T>
                </Button>
                <Button
                  variant={detailTab === "preview" ? "primary" : undefined}
                  onClick={() => setDetailTab("preview")}
                >
                  <T>Preview</T>
                </Button>
                {selected && (
                  <span className={styles.branchesPaneUrl} title={selected.url}>
                    {selected.url}
                  </span>
                )}
              </div>

              {detailTab === "preview" ? (
                selected?.kind !== "file" ? (
                  <div className={styles.browserEmpty}>
                    <T>Select a file in the repository tree to preview its contents</T>
                  </div>
                ) : previewLoading ? (
                  <div className={styles.browserEmpty}>
                    <Spinner />
                  </div>
                ) : previewState.error ? (
                  <div className={commonStyles.error}>{previewState.error}</div>
                ) : (
                  <pre className={styles.previewCode}>{previewState.content ?? ""}</pre>
                )
              ) : historyLoading ? (
                <div className={styles.browserEmpty}>
                  <Spinner />
                </div>
              ) : historyState.error ? (
                <div className={commonStyles.error}>{historyState.error}</div>
              ) : historyState.commits.length === 0 ? (
                <div className={styles.browserEmpty}>
                  <T>No revision history loaded</T>
                </div>
              ) : (
                <div className={styles.browserTree}>
                  {historyState.commits.map((c) => (
                    <div key={c.id} className={styles.branchRow}>
                      <span className={styles.browserRow}>
                        <span className={styles.revBadge}>r{c.id}</span>
                        <span className={styles.path}>{c.summary || tx("(no comment)")}</span>
                        <span className={styles.metaCell}>{c.author}</span>
                        <span className={styles.metaCell}>{formatTime(c.timeMs)}</span>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </SplitPanel>
        </SplitGroup>
      </div>
    </Dialog>
  );
}

export function SvnExportDialog({
  initialSource = "",
  initialRevision = "",
  onClose,
}: {
  initialSource?: string;
  initialRevision?: string;
  onClose: () => void;
}) {
  const [source, setSource] = useState(initialSource);
  const [dest, setDest] = useState("");
  const [revision, setRevision] = useState(initialRevision);
  const [depth, setDepth] = useState<SvnDepth>("infinity");
  const [ignoreExternals, setIgnoreExternals] = useState(false);
  const [overwrite, setOverwrite] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const browseRemote = async () => {
    const picked = await pickSvnRemoteTarget(source || undefined, revision.trim() || undefined);
    if (!picked) return;
    setSource(picked.url);
    if (picked.revision) setRevision(picked.revision);
  };

  const browseDest = async () => {
    const { open } = await import("@/platform/dialog");
    const picked = await open({
      directory: true,
      multiple: false,
      title: "Select Export Destination Directory",
      defaultPath: dest || undefined,
    });
    const dir = Array.isArray(picked) ? picked[0] : picked;
    if (dir) setDest(dir);
  };

  const submit = async () => {
    if (busy) return;
    const src = source.trim();
    const dst = dest.trim();
    if (!src) {
      setError(tx("Enter a Subversion URL or working copy path to export"));
      return;
    }
    if (!dst) {
      setError(tx("Select a destination directory"));
      return;
    }
    const revError = validateSvnRevision(revision);
    if (revError) {
      setError(tx(revError));
      return;
    }
    const rev = revision.trim() || null;
    setBusy(true);
    setError(null);
    setLog([]);
    logConsole("cmd", `svn export ${src} ${dst}`);
    const req = nextRequestId();
    const channel = new Channel<string>();
    channel.onmessage = (line) => {
      const trimmed = line.trim();
      if (trimmed) setLog((prev) => [...prev, trimmed]);
    };
    try {
      await call(commands.svnExport(req, src, dst, rev, depth, ignoreExternals, overwrite, channel));
      notifications().notify({
        group: "vcs",
        level: "info",
        title: tx`Exported Subversion tree to ${dst}`,
      });
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title="Export from Subversion"
      onClose={busy ? () => {} : onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Exporting…" : "Export", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
      width={540}
    >
      <div className={commonStyles.form}>
        <div className={clsx(commonStyles.inlinePrompt, styles.fieldRows)}>
          <span className={commonStyles.fieldLabel}>
            <T>From URL / Path</T>
          </span>
          <div className={styles.inlineRow}>
            <Input
              className={styles.grow}
              mono
              aria-label={tx("From URL / Path")}
              value={source}
              disabled={busy}
              onChange={(e) => setSource(e.target.value)}
              placeholder="https://svn.example.com/repos/project/trunk"
            />
            <Button onClick={() => void browseRemote()} disabled={busy}>
              <T>Browse…</T>
            </Button>
          </div>
          <span className={commonStyles.fieldLabel}>
            <T>To directory</T>
          </span>
          <div className={styles.inlineRow}>
            <Input
              className={styles.grow}
              mono
              aria-label={tx("To directory")}
              value={dest}
              disabled={busy}
              onChange={(e) => setDest(e.target.value)}
              placeholder="/path/to/export-dir"
            />
            <Button onClick={() => void browseDest()} disabled={busy}>
              <T>Browse…</T>
            </Button>
          </div>
          <span className={commonStyles.fieldLabel}>
            <T>Revision</T>
          </span>
          <Input
            mono
            aria-label={tx("Revision")}
            value={revision}
            disabled={busy}
            onChange={(e) => setRevision(e.target.value)}
            placeholder="HEAD"
          />
          <span className={commonStyles.fieldLabel}>
            <T>Depth</T>
          </span>
          <Select
            aria-label={tx("Depth")}
            value={depth}
            disabled={busy}
            onChange={(v) => setDepth(v as SvnDepth)}
            options={SVN_DEPTH_OPTIONS}
          />
        </div>
        <Checkbox checked={ignoreExternals} disabled={busy} onChange={setIgnoreExternals} label="Ignore externals" />
        <Checkbox checked={overwrite} disabled={busy} onChange={setOverwrite} label="Overwrite existing files" />
        {log.length > 0 && <div className={styles.logBox}>{log.join("\n")}</div>}
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}
