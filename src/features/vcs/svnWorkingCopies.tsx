/**
 * Subversion Working Copies Information, as IntelliJ's `CopiesPanel` / `WorkingCopyInfoPanel`:
 * a Refresh toolbar at the left; per working copy, sorted by path, its path in bold, then URL,
 * Format (with Change), Depth (with Fix), External / Switched and Working copy root, and the
 * links Cleanup, Configure Branches and Merge From…, one per row. OpenIDEA's own links follow.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import type { SvnWorkingCopyInfo } from "@/bindings";
import { tx, useI18n } from "@/platform/i18n";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { Dialog, IconButton, Radio, Spinner, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { upsertTaskSoon } from "@/workbench/tasks";
import { confirmDialog, openDialog } from "./dialogs";
import { selectGitTab, setLogFilters } from "./logStore";
import { errorMessage, logConsole, runOp, saveAll } from "./ops";
import {
  notifySvnProjectUpdated,
  notifySvnWorkingCopiesChanged,
  refreshNow,
  useSvnPanelRefresh,
  useVcs,
} from "./store";
import { forgetIncoming } from "./svnIncoming";
import { clearSvnUpdates } from "./svnUpdateInfo";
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

/**
 * The project's side of the Subversion tabs: when the working copies change, each is read
 * (`svn info`, no server) and one that cannot be is reported, whether or not its tab is open, as
 * IntelliJ detects them; another project starts with no Update Info tabs, Incoming or balloon.
 */
export function installSvnToolWindow(): () => void {
  let generation = 0;
  let lastRoots = "";
  const detect = () => {
    const { roots, kinds } = useVcs.getState();
    const svnRoots = roots.filter((r) => kinds[r] === "subversion");
    const key = svnRoots.join("\0");
    if (key === lastRoots) return;
    lastRoots = key;
    const mine = ++generation;
    if (!svnRoots.length) {
      reportDetectionErrors(false);
      return;
    }
    void Promise.all(
      svnRoots.map((root) =>
        call(commands.svnWorkingCopyInfo(nextRequestId(), root)).then(
          () => true,
          () => false,
        ),
      ),
    ).then((read) => mine === generation && reportDetectionErrors(read.includes(false)));
  };
  const offVcs = useVcs.subscribe(detect);
  const offProject = useProject.subscribe((s, previous) => {
    if (s.project === previous.project) return;
    clearSvnUpdates();
    forgetIncoming();
    lastRoots = "";
    generation++;
    reportDetectionErrors(false);
  });
  return () => {
    offVcs();
    offProject();
  };
}

export function SvnWorkingCopiesPanel() {
  useI18n((s) => s.locale);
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
  // While the same working copies read again, the last read stays (no spinner, the scroll kept).
  const sameCopies = state.key.startsWith(`${svnRoots.join("\0")}::`);
  const infos = useMemo(() => (sameCopies ? sortedCopies(state.infos) : []), [state, sameCopies]);
  const error = state.key === fetchKey ? state.error : null;

  useEffect(() => {
    if (!fetchKey) return;
    let alive = true;
    // Leaving the tab stops the scan for switched folders.
    const request = nextRequestId();
    void call(commands.svnWorkingCopyInfo(request, null))
      .then((res) => {
        if (!alive) return;
        setState({ key: fetchKey, infos: res, error: null });
        // The tab shows a copy's error itself; a clean read takes the balloon away.
        if (!res.some((info) => !!info.error)) reportDetectionErrors(false);
      })
      .catch((e) => {
        if (alive) setState({ key: fetchKey, infos: [], error: errorMessage(e) });
      })
      .finally(() => {
        alive = false;
      });
    return () => {
      if (alive) void commands.cancelRequest(request).catch(() => undefined);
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
          infos.map((info) => <WorkingCopyInfoView key={info.root} info={info} isRoot={svnRoots.includes(info.root)} />)
        )}
      </div>
    </div>
  );
}

/**
 * One working copy. A folder switched inside one (not a working copy the project has) keeps its
 * Switch to URL… and Compare with Branch…; what acts on the whole working copy (Cleanup, Merge
 * From…, Update Project…) is on the working copy's own entry, where it acts on that copy.
 */
function WorkingCopyInfoView({ info, isRoot }: { info: SvnWorkingCopyInfo; isRoot: boolean }) {
  const failed = !!info.error;
  // svn upgrades a whole checkout, which cannot go back: only from its own root.
  const formats = info.isWcRoot ? newerFormats(info) : [];
  const version = formatVersion(info.format);
  const changed = () => notifySvnWorkingCopiesChanged();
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
      <span className={styles.label}>
        <T>Format:</T>
      </span>
      <span className={styles.value}>
        {version ?? tx("unknown")}
        {!failed && formats.length > 0 && link("Change", () => changeFormat(info, formats, changed))}
      </span>
      <span className={styles.label}>
        <T>Depth:</T>
      </span>
      <span className={styles.value}>
        {info.depth || tx("unknown")}
        {!failed && isRoot && info.depth && info.depth !== "infinity" && link("Fix", () => void fixDepth(info))}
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
          {isRoot && (!version || !olderFormat(version, "1.7")) && link("Cleanup", () => void svnCleanup(info.root))}
          {isRoot && link("Configure Branches", () => openSvnConfigureBranchesDialog(info.root))}
          {isRoot && link("Merge From…", () => openSvnMergeDialog(info.root), true)}
          {isRoot &&
            link("Show Log", () => {
              setLogFilters({ repositories: [info.root] });
              selectGitTab("log");
            })}
          {isRoot && link("Update Project…", () => void executeAction("vcs.update", { repo: info.root }))}
          {isRoot && link("Relocate…", () => void svnRelocate(info.root).then(changed))}
          {link("Switch to URL…", () => openSvnSwitchUrlDialog(info.root, info.url))}
          {link("Compare with Branch…", () =>
            openSvnCompareWithBranchDialog(info.root, info.isSwitched ? info.root : null),
          )}
        </div>
      )}
    </section>
  );
}

/**
 * Depth › Fix: IntelliJ's confirmation, then the copy at infinity depth and HEAD (`svn update
 * --set-depth infinity`), as a background task that can be stopped, its output in the console.
 * Conflicts it leaves are offered for resolving; Incoming reads again.
 */
async function fixDepth(info: SvnWorkingCopyInfo) {
  const ok = await confirmDialog({
    title: "Set Working Copy Infinity Depth",
    message: tx`You are going to checkout into '${info.root}' with 'infinity' depth.\nThis will update your working copy to HEAD revision as well.`,
    okLabel: "OK",
    danger: true,
  });
  if (!ok) return;
  const project = useProject.getState().project;
  await saveAll();
  if (project !== useProject.getState().project) return;
  const title = tx("Set Working Copy Infinity Depth");
  const request = nextRequestId();
  const taskId = `svn.setDepth:${info.root}`;
  const task = (message: string | null, done: boolean) =>
    upsertTaskSoon({
      id: taskId,
      title,
      message,
      fraction: done ? 1 : null,
      done,
      cancel: () => void commands.cancelRequest(request),
    });
  const channel = new Channel<string>();
  channel.onmessage = (line) => {
    const text = line.trimEnd();
    if (!text) return;
    logConsole("out", text);
    task(text, false);
  };
  logConsole("cmd", `svn update --set-depth infinity -r HEAD ${info.root}`);
  task(null, false);
  try {
    const res = await call(
      commands.svnUpdateOptions(
        info.root,
        request,
        [info.root],
        { revision: "HEAD", depth: "infinity", setDepth: true, ignoreExternals: false },
        channel,
      ),
    );
    notifySvnProjectUpdated();
    await refreshNow();
    notifications().notify(
      res.conflicted > 0
        ? {
            group: "vcs",
            level: "warning",
            title: tx`Update finished with ${res.conflicted} conflicts`,
            actions: [
              {
                label: tx("Resolve…"),
                run: () => void executeAction("vcs.resolveConflicts", { repositories: [info.root] }),
              },
            ],
          }
        : {
            group: "vcs",
            level: "info",
            title: res.revision !== null ? tx`Updated to r${res.revision}` : tx("Updated working copy"),
          },
    );
  } catch (e) {
    if (!isCancelled(e)) notifications().notify({ group: "vcs", level: "error", title, body: errorMessage(e) });
  } finally {
    task(null, true);
    notifySvnWorkingCopiesChanged();
  }
}

/** Format › Change: IntelliJ's Convert Working Copy Format dialog, then `svn upgrade`. */
function changeFormat(info: SvnWorkingCopyInfo, newer: readonly string[], done: () => void) {
  openDialog((close) => <ChangeFormatDialog info={info} newer={newer} onClose={close} onDone={done} />);
}

function ChangeFormatDialog({
  info,
  newer,
  onClose,
  onDone,
}: {
  info: SvnWorkingCopyInfo;
  newer: readonly string[];
  onClose: () => void;
  onDone: () => void;
}) {
  const current = formatVersion(info.format);
  // The current format and the newer ones: a format cannot go back.
  const choices = [...(current ? [current] : []), ...newer];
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
            void runOp(tx("Convert Working Copy Format"), async () => {
              await call(commands.svnUpgrade(nextRequestId(), info.root, chosen));
              onDone();
            });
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
        <span className={commonStyles.hint}>
          <T>A newer format cannot be changed back, and older Subversion clients cannot read the working copy.</T>
        </span>
      </div>
    </Dialog>
  );
}
