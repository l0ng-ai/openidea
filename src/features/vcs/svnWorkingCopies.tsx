/**
 * Subversion Working Copies Information, as IntelliJ's `CopiesPanel` / `WorkingCopyInfoPanel`:
 * a Refresh toolbar at the left; per working copy, sorted by path, its path in bold, then URL,
 * Format (with Change), Depth (with Fix), External / Switched and Working copy root, and the
 * links Cleanup, Configure Branches and Merge From…, one per row. OpenIDEA's own links follow.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import type { SvnWorkingCopyInfo } from "@/bindings";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { Dialog, IconButton, Radio, Spinner, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { confirmDialog, openDialog } from "./dialogs";
import { selectGitTab, setLogFilters } from "./logStore";
import { errorMessage, runOp } from "./ops";
import { notifySvnWorkingCopiesChanged, useSvnPanelRefresh, useVcs } from "./store";
import { svnCleanup, svnRelocate } from "./svn";
import { openSvnMergeDialog } from "./svnMerge";
import { openSvnCompareWithBranchDialog, openSvnConfigureBranchesDialog, openSvnSwitchUrlDialog } from "./svnPanels";
import { executeAction } from "@/platform/actions";
import commonStyles from "./common.module.css";
import styles from "./svnToolWindow.module.css";

/** `a` is an older format than `b` (`1.8` < `1.15`). */
export function olderFormat(a: string, b: string): boolean {
  const [am = 0, an = 0] = a.split(".").map(Number);
  const [bm = 0, bn = 0] = b.split(".").map(Number);
  return am < bm || (am === bm && an < bn);
}

/** svn's working copy format numbers, as IntelliJ's `WorkingCopyFormat` names them (and 1.15's). */
const FORMAT_VERSIONS: Record<string, string> = {
  "4": "1.3",
  "8": "1.4",
  "9": "1.5",
  "10": "1.6",
  "29": "1.7",
  "31": "1.8",
  "32": "1.15",
};

/** The Format row's value: the release a copy's format is named after (`31` → `1.8`), or null. */
export function formatVersion(format: string | null): string | null {
  if (!format) return null;
  return format.includes(".") ? format : (FORMAT_VERSIONS[format] ?? null);
}

/** Change: the formats the configured svn writes that are newer than the copy's. */
export function newerFormats(info: Pick<SvnWorkingCopyInfo, "format" | "formats">): string[] {
  const current = formatVersion(info.format);
  return current ? info.formats.filter((f) => olderFormat(current, f)) : [];
}

/** IntelliJ's sort of working copies: by path, as strings. */
export function sortedCopies(infos: readonly SvnWorkingCopyInfo[]): SvnWorkingCopyInfo[] {
  return [...infos].sort((a, b) => (a.root < b.root ? -1 : a.root > b.root ? 1 : 0));
}

function decodedUrl(url: string): string {
  try {
    return decodeURI(url);
  } catch {
    return url;
  }
}

const DETECTION_ERRORS = "svn.workingCopies.detectionErrors";

/**
 * IntelliJ's "Svn Roots Detection Errors" balloon: shown while a working copy cannot be read,
 * its Fix it shows this tab; gone once the copies read again.
 */
function reportDetectionErrors(failed: boolean) {
  const service = notifications();
  if (!failed) {
    service.expire?.(DETECTION_ERRORS);
    return;
  }
  service.notify({
    group: "vcs",
    key: DETECTION_ERRORS,
    level: "error",
    title: tx("Errors found while detecting Subversion working copies."),
    sticky: true,
    actions: [
      {
        label: tx("Fix it"),
        run: () => {
          service.expire?.(DETECTION_ERRORS);
          void executeAction("svn.showWorkingCopies");
        },
      },
    ],
  });
}

export function SvnWorkingCopiesPanel() {
  const roots = useVcs((s) => s.roots);
  const kinds = useVcs((s) => s.kinds);
  const heads = useVcs((s) => s.heads);
  const wcInfoVersion = useSvnPanelRefresh((s) => s.wcInfoVersion);
  const svnRoots = useMemo(() => roots.filter((r) => kinds[r] === "subversion"), [roots, kinds]);
  const headSignature = useMemo(
    () => svnRoots.map((r) => `${r}=${heads[r]?.head ?? ""}@${heads[r]?.headCommit ?? ""}`).join("\0"),
    [svnRoots, heads],
  );
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ key: string; infos: SvnWorkingCopyInfo[]; error: string | null }>({
    key: "",
    infos: [],
    error: null,
  });
  const fetchKey = svnRoots.length ? `${svnRoots.join("\0")}::${headSignature}::${tick}::${wcInfoVersion}` : "";
  const loading = !!fetchKey && state.key !== fetchKey;
  const infos = useMemo(() => (state.key === fetchKey ? sortedCopies(state.infos) : []), [state, fetchKey]);
  const error = state.key === fetchKey ? state.error : null;

  useEffect(() => {
    if (!fetchKey) return;
    let alive = true;
    void call(commands.svnWorkingCopyInfo(null))
      .then((res) => {
        if (!alive) return;
        setState({ key: fetchKey, infos: res, error: null });
        reportDetectionErrors(res.some((info) => !!info.error));
      })
      .catch((e) => {
        if (alive) setState({ key: fetchKey, infos: [], error: errorMessage(e) });
      });
    return () => {
      alive = false;
    };
  }, [fetchKey]);

  const reload = useCallback(() => setTick((t) => t + 1), []);

  if (!svnRoots.length) {
    return (
      <div className={styles.empty}>
        <T>No Subversion working copies detected in the project</T>
      </div>
    );
  }

  return (
    <div className={styles.withSideToolbar}>
      <div className={styles.sideToolbar} role="toolbar" aria-orientation="vertical" aria-label={tx("Working Copies")}>
        <IconButton icon="refresh" title="Refresh" size="small" disabled={loading} onClick={reload} />
      </div>
      <div className={styles.copies}>
        {error && <div className={commonStyles.error}>{error}</div>}
        {loading && !infos.length ? (
          <div className={styles.empty}>
            <Spinner />
          </div>
        ) : (
          infos.map((info) => <WorkingCopyInfoView key={info.root} info={info} onChanged={reload} />)
        )}
      </div>
    </div>
  );
}

function WorkingCopyInfoView({ info, onChanged }: { info: SvnWorkingCopyInfo; onChanged: () => void }) {
  const failed = !!info.error;
  const formats = newerFormats(info);
  const version = formatVersion(info.format);
  const changed = () => {
    onChanged();
    notifySvnWorkingCopiesChanged();
  };
  const link = (label: string, run: () => void, bold = false) => (
    <button type="button" className={bold ? styles.boldLink : commonStyles.linkButton} onClick={run}>
      <T>{label}</T>
    </button>
  );
  return (
    <section className={styles.copy} aria-label={info.root}>
      <div className={styles.copyPath}>
        {info.root}
        {info.revision !== null && <span className={styles.revision}>r{info.revision}</span>}
      </div>
      <span className={styles.label}>
        <T>URL:</T>
      </span>
      {failed ? (
        <span className={styles.copyError} role="alert">
          {info.error}
        </span>
      ) : (
        <span className={styles.value} title={info.url}>
          {decodedUrl(info.url)}
        </span>
      )}
      <span />
      <span className={styles.label}>
        <T>Format:</T>
      </span>
      <span className={styles.value}>{version ?? tx("unknown")}</span>
      <span>{!failed && formats.length > 0 && link("Change", () => changeFormat(info, changed))}</span>
      <span className={styles.label}>
        <T>Depth:</T>
      </span>
      <span className={styles.value}>{info.depth || tx("unknown")}</span>
      <span>
        {!failed && info.depth && info.depth !== "infinity" && link("Fix", () => void fixDepth(info, changed))}
      </span>
      {(info.isExternal || info.isSwitched) && (
        <span className={styles.italicRow}>
          <T>{info.isExternal ? "External" : "Switched"}</T>
        </span>
      )}
      {info.isWcRoot && (
        <span className={styles.italicRow}>
          <T>Working copy root</T>
        </span>
      )}
      {!failed && (
        <div className={styles.links}>
          {(!version || !olderFormat(version, "1.7")) && link("Cleanup", () => void svnCleanup(info.root))}
          {link("Configure Branches", () => openSvnConfigureBranchesDialog(info.root))}
          {link("Merge From…", () => openSvnMergeDialog(info.root), true)}
          {link("Show Log", () => {
            setLogFilters({ repositories: [info.root] });
            selectGitTab("log");
          })}
          {link("Update Project…", () => void executeAction("vcs.update", { repo: info.root }))}
          {link("Relocate…", () => void svnRelocate(info.root).then(changed))}
          {link("Switch to URL…", () => openSvnSwitchUrlDialog(info.root, info.url))}
          {link("Compare with Branch…", () =>
            openSvnCompareWithBranchDialog(info.root, info.isSwitched ? info.root : null),
          )}
        </div>
      )}
    </section>
  );
}

/** Depth › Fix: IntelliJ's confirmation, then the copy at infinity depth and HEAD. */
async function fixDepth(info: SvnWorkingCopyInfo, done: () => void) {
  const ok = await confirmDialog({
    title: "Set Working Copy Infinity Depth",
    message: tx`You are going to checkout into '${info.root}' with 'infinity' depth.\nThis will update your working copy to HEAD revision as well.`,
    okLabel: "OK",
    danger: true,
  });
  if (!ok) return;
  await runOp(tx("Set Working Copy Infinity Depth"), () =>
    call(
      commands.svnUpdateOptions(
        info.root,
        nextRequestId(),
        [info.root],
        { revision: "HEAD", depth: "infinity", setDepth: true },
        new Channel<string>(),
      ),
    ),
  );
  done();
}

/** Format › Change: IntelliJ's Convert Working Copy Format dialog, then `svn upgrade`. */
function changeFormat(info: SvnWorkingCopyInfo, done: () => void) {
  openDialog((close) => <ChangeFormatDialog info={info} onClose={close} onDone={done} />);
}

function ChangeFormatDialog({
  info,
  onClose,
  onDone,
}: {
  info: SvnWorkingCopyInfo;
  onClose: () => void;
  onDone: () => void;
}) {
  const current = formatVersion(info.format);
  const choices = useMemo(() => [...new Set([current ?? "", ...info.formats])].filter(Boolean), [current, info]);
  const [chosen, setChosen] = useState(current ?? choices[0] ?? "");
  return (
    <Dialog
      open
      title="Convert Working Copy Format"
      onClose={onClose}
      width={440}
      buttons={[
        {
          label: "OK",
          role: "default",
          disabled: !chosen || chosen === current,
          onClick: () => {
            onClose();
            void runOp(tx("Convert Working Copy Format"), () =>
              call(commands.svnUpgrade(nextRequestId(), info.root, chosen)),
            ).then(onDone);
          },
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={commonStyles.form} role="radiogroup" aria-label={tx("Format")}>
        <span>{tx`Change working copy '${info.root}' format to:`}</span>
        {choices.map((format) => (
          <Radio
            key={format}
            name="svn-format"
            checked={chosen === format}
            onChange={() => setChosen(format)}
            label={tx`${format} format`}
          />
        ))}
      </div>
    </Dialog>
  );
}
