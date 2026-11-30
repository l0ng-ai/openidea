/** Subversion modal dialogs aligned with IntelliJ IDEA (Update, Switch, Branch/Tag, Merge, Configure Branches, Cleanup, Relocate, Info, Properties, Lock/Unlock, Compare with Branch). */
import { useEffect, useMemo, useState } from "react";
import type {
  ChangedFile,
  SvnBranchLayout,
  SvnCopySource,
  SvnDepth,
  SvnEligibleRevision,
  SvnInfo,
  SvnMergeResult,
  SvnPropertyDiff,
} from "@/bindings";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { workflowSettings } from "@/platform/workflowSettings";
import { Button, Checkbox, Dialog, Icon, Input, Radio, Select, Spinner, T, type DialogButton } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { showConflictsDialog } from "../conflictsUi";
import { openDialog } from "../dialogs";
import { openDiff } from "../diffInput";
import { KIND_COLOR, formatTime } from "../model";
import { errorMessage, runOp } from "../ops";
import { refreshNow, repoName, useVcs } from "../store";
import commonStyles from "../common.module.css";
import styles from "../svn.module.css";
import { pickSvnRemoteUrl } from "./browser";
import {
  DEPTH_OPTIONS,
  PROPERTY_PRESETS,
  SVN_EOL_VALUES,
  activeSvnRepo,
  branchChoiceOptions,
  getSvnBranchConfig,
  joinSvnUrl,
  logSvnCommand,
  normalizeSvnUrl,
  resolveUrlInBranch,
  saveSvnBranchConfig,
  svnChannel,
  svnConfigKeyForRepo,
} from "./shared";

// ---------------------------------------------------------------------------
// Update Project / Directory

export function openSvnUpdateDialog(repo?: string | null, paths?: string[]) {
  const targetRepo = activeSvnRepo(repo);
  if (!targetRepo) return;
  openDialog((close) => <SvnUpdateDialog repo={targetRepo} paths={paths} onClose={close} />);
}

export function SvnUpdateDialog({ repo, paths, onClose }: { repo: string; paths?: string[]; onClose: () => void }) {
  const [useHead, setUseHead] = useState(true);
  const [revision, setRevision] = useState("");
  const [depth, setDepth] = useState<SvnDepth | "">("");
  const [stickyDepth, setStickyDepth] = useState(false);
  const [ignoreExternals, setIgnoreExternals] = useState(() => workflowSettings().vcs.svn.ignoreExternals);
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    if (!useHead && !/^\d+$/.test(revision.trim())) {
      setError(tx("Enter a numeric revision"));
      return;
    }
    setBusy(true);
    setError(null);
    setLog([]);
    const req = nextRequestId();
    const channel = svnChannel((line) => setLog((prev) => [...prev, line]));
    const revArg = useHead ? null : revision.trim();
    const depthArg = depth || null;
    logSvnCommand(
      `update${revArg ? ` -r ${revArg}` : ""}${depthArg ? ` ${stickyDepth ? "--set-depth" : "--depth"} ${depthArg}` : ""}`,
    );
    try {
      const res = await call(
        commands.vcsSvnUpdate(
          repo,
          req,
          {
            revision: revArg,
            depth: depthArg,
            setDepth: depth ? stickyDepth : false,
            ignoreExternals,
            force,
            paths: paths?.length ? paths : null,
          },
          channel,
        ),
      );
      await refreshNow();
      const summary = res.revision !== null ? tx`Updated to r${res.revision}` : tx("Updated working copy");
      if (res.conflicted > 0) {
        notifications().notify({
          group: "vcs",
          level: "warning",
          title: summary,
          body: tx`${res.conflicted} conflicted paths`,
          actions: [{ label: tx("Resolve…"), run: () => showConflictsDialog(repo) }],
        });
      } else {
        notifications().notify({ group: "vcs", level: "info", title: summary });
      }
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  const buttons: DialogButton[] = [
    { label: "Cancel", role: "cancel", disabled: busy },
    { label: busy ? "Updating…" : "OK", role: "default", onClick: () => void submit(), disabled: busy },
  ];

  return (
    <Dialog open title={tx`Update Project (${repoName(repo)})`} onClose={onClose} buttons={buttons} width={460}>
      <div className={commonStyles.form}>
        {paths?.length ? (
          <div className={styles.popupMeta}>
            <T>Scope:</T> {paths.join(", ")}
          </div>
        ) : null}
        <label className={commonStyles.radioRow}>
          <Radio name="svn-update-rev" checked={useHead} onChange={() => setUseHead(true)} />
          <span>
            <T>HEAD (latest revision)</T>
          </span>
        </label>
        <label className={commonStyles.radioRow}>
          <Radio name="svn-update-rev" checked={!useHead} onChange={() => setUseHead(false)} />
          <div className={styles.inlineRow}>
            <span>
              <T>Revision:</T>
            </span>
            <Input
              value={revision}
              onChange={(e) => {
                setUseHead(false);
                setRevision(e.target.value);
              }}
              placeholder="123"
            />
          </div>
        </label>
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Depth</T>
          </span>
          <Select value={depth} onChange={(v) => setDepth(v as SvnDepth | "")} options={DEPTH_OPTIONS} />
        </div>
        {depth !== "" && (
          <Checkbox checked={stickyDepth} onChange={setStickyDepth} label="Update depth permanently (--set-depth)" />
        )}
        <Checkbox checked={ignoreExternals} onChange={setIgnoreExternals} label="Ignore externals" />
        <Checkbox checked={force} onChange={setForce} label="Force update (overwrite conflicting unversioned items)" />
        {log.length > 0 && <div className={styles.logBox}>{log.join("\n")}</div>}
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Switch

export function openSvnSwitchDialog(repo?: string | null, initialUrl?: string, path?: string | null) {
  const targetRepo = activeSvnRepo(repo);
  if (!targetRepo) return;
  openDialog((close) => <SvnSwitchDialog repo={targetRepo} initialUrl={initialUrl} path={path} onClose={close} />);
}

function SvnSwitchDialog({
  repo,
  initialUrl,
  path,
  onClose,
}: {
  repo: string;
  initialUrl?: string;
  path?: string | null;
  onClose: () => void;
}) {
  const knownUrl = useVcs((s) => s.svnInfos[repo]?.url ?? "");
  const [url, setUrl] = useState(initialUrl ?? knownUrl);
  const [revision, setRevision] = useState("");
  const [depth, setDepth] = useState<SvnDepth | "">("");
  const [stickyDepth, setStickyDepth] = useState(false);
  const [ignoreAncestry, setIgnoreAncestry] = useState(false);
  const [force, setForce] = useState(false);
  const [layout, setLayout] = useState<SvnBranchLayout | null>(null);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const req = nextRequestId();
    void call(commands.vcsSvnListBranches(repo, req))
      .then((res) => {
        if (alive) setLayout(res);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [repo]);

  const choices = useMemo(() => branchChoiceOptions(layout), [layout]);

  const browseUrl = async () => {
    const picked = await pickSvnRemoteUrl(url || layout?.repoRootUrl || knownUrl);
    if (picked) setUrl(picked);
  };

  const submit = async () => {
    if (busy) return;
    const trimmed = url.trim();
    if (!trimmed) {
      setError(tx("Enter a repository URL"));
      return;
    }
    const revArg = revision.trim() || null;
    if (revArg && !/^\d+$/.test(revArg) && revArg.toUpperCase() !== "HEAD") {
      setError(tx("Enter HEAD or a numeric revision"));
      return;
    }
    setBusy(true);
    setError(null);
    setLog([]);
    const req = nextRequestId();
    const channel = svnChannel((line) => setLog((prev) => [...prev, line]));
    const depthArg = depth || null;
    logSvnCommand(
      `switch ${trimmed}${revArg ? ` -r ${revArg}` : ""}${depthArg ? ` ${stickyDepth ? "--set-depth" : "--depth"} ${depthArg}` : ""}`,
    );
    try {
      await call(
        commands.vcsSvnSwitch(
          repo,
          req,
          {
            url: trimmed,
            revision: revArg,
            depth: depthArg,
            setDepth: depth ? stickyDepth : false,
            ignoreAncestry,
            force,
            path: path ?? null,
          },
          channel,
        ),
      );
      await refreshNow();
      notifications().notify({ group: "vcs", level: "info", title: tx`Switched to ${trimmed}` });
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={tx`Switch Working Copy (${repoName(repo)})`}
      onClose={onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Switching…" : "OK", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
      width={500}
    >
      <div className={commonStyles.form}>
        {path ? (
          <div className={styles.popupMeta}>
            <T>Target:</T> {path}
          </div>
        ) : null}
        {choices.length > 0 && (
          <div className={commonStyles.inlinePrompt}>
            <span className={commonStyles.fieldLabel}>
              <T>Known branch / tag</T>
            </span>
            <Select
              value={choices.some((c) => c.value === url) ? url : ""}
              onChange={(v) => {
                if (v) setUrl(v);
              }}
              options={[{ value: "", label: tx("Choose…") }, ...choices]}
            />
          </div>
        )}
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>To URL</T>
          </span>
          <div className={styles.inlineRow}>
            <Input
              className={styles.grow}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://svn.example.com/repos/project/branches/feature"
            />
            <Button onClick={() => void browseUrl()} disabled={busy}>
              <T>Browse…</T>
            </Button>
          </div>
        </div>
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Revision (empty = HEAD)</T>
          </span>
          <Input value={revision} onChange={(e) => setRevision(e.target.value)} placeholder="HEAD" />
        </div>
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Depth</T>
          </span>
          <Select value={depth} onChange={(v) => setDepth(v as SvnDepth | "")} options={DEPTH_OPTIONS} />
        </div>
        {depth !== "" && (
          <Checkbox checked={stickyDepth} onChange={setStickyDepth} label="Update depth permanently (--set-depth)" />
        )}
        <Checkbox checked={ignoreAncestry} onChange={setIgnoreAncestry} label="Ignore ancestry" />
        <Checkbox checked={force} onChange={setForce} label="Force switch" />
        {log.length > 0 && <div className={styles.logBox}>{log.join("\n")}</div>}
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Branch or Tag

export function openSvnBranchOrTagDialog(repo?: string | null, initialRev?: string) {
  const targetRepo = activeSvnRepo(repo);
  if (!targetRepo) return;
  openDialog((close) => <SvnBranchOrTagDialog repo={targetRepo} initialRev={initialRev} onClose={close} />);
}

function SvnBranchOrTagDialog({
  repo,
  initialRev,
  onClose,
}: {
  repo: string;
  initialRev?: string;
  onClose: () => void;
}) {
  const wcMeta = useVcs((s) => s.svnInfos[repo]);
  const [info, setInfo] = useState<SvnInfo | null>(null);
  const [sourceKind, setSourceKind] = useState<"head" | "workingCopy" | "revision">(initialRev ? "revision" : "head");
  const [rev, setRev] = useState(initialRev?.replace(/^r/, "") ?? "");
  const [copyToMode, setCopyToMode] = useState<"structured" | "any">("structured");
  const [baseLocation, setBaseLocation] = useState("");
  const [branchName, setBranchName] = useState("");
  const [destUrl, setDestUrl] = useState(() => {
    const base = normalizeSvnUrl(wcMeta?.url ?? "").replace(/\/trunk$/, "");
    return base ? `${base}/branches/` : "";
  });
  const [message, setMessage] = useState("");
  const [switchTo, setSwitchTo] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void call(commands.vcsSvnInfo(repo, null))
      .then((res) => {
        if (!alive || !res) return;
        setInfo(res);
        setDestUrl((cur) => (cur ? cur : `${res.repoRootUrl.replace(/\/+$/, "")}/branches/`));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [repo]);

  const branchLocations = useMemo(() => {
    const cfg = getSvnBranchConfig(repo, info?.repoRootUrl);
    const locs = [...(cfg?.branchLocations ?? [])];
    const base = info?.repoRootUrl.replace(/\/+$/, "") ?? "";
    if (base) {
      if (!locs.some((u) => normalizeSvnUrl(u).endsWith("/branches"))) locs.push(`${base}/branches`);
      if (!locs.some((u) => normalizeSvnUrl(u).endsWith("/tags"))) locs.push(`${base}/tags`);
    }
    return [...new Set(locs.map(normalizeSvnUrl).filter(Boolean))];
  }, [repo, info?.repoRootUrl]);

  const effectiveBase = baseLocation || branchLocations[0] || "";
  const resolvedStructuredUrl = useMemo(() => {
    if (!effectiveBase) return "";
    return branchName.trim() ? joinSvnUrl(effectiveBase, branchName) : `${normalizeSvnUrl(effectiveBase)}/`;
  }, [effectiveBase, branchName]);

  const targetUrl = copyToMode === "structured" ? resolvedStructuredUrl : destUrl.trim();

  const browseAnyUrl = async () => {
    const picked = await pickSvnRemoteUrl(destUrl || info?.repoRootUrl || wcMeta?.url);
    if (picked) setDestUrl(picked);
  };

  const submit = async () => {
    if (busy) return;
    const target = targetUrl.trim();
    if (!target || target.endsWith("/") || target.endsWith("/branches") || target.endsWith("/tags")) {
      setError(tx("Enter a branch or tag name and complete destination URL"));
      return;
    }
    const cleanRev = rev.trim().replace(/^r/, "");
    const source: SvnCopySource =
      sourceKind === "workingCopy"
        ? { kind: "workingCopy" }
        : sourceKind === "revision"
          ? { kind: "revision", rev: cleanRev }
          : { kind: "head" };
    if (source.kind === "revision" && !/^\d+$/.test(source.rev)) {
      setError(tx("Enter a numeric source revision"));
      return;
    }
    setBusy(true);
    setError(null);
    const req = nextRequestId();
    const channel = svnChannel();
    logSvnCommand(`copy -> ${target}`);
    try {
      await call(
        commands.vcsSvnBranchOrTag(repo, req, source, target, message.trim() || "Create branch/tag", switchTo, channel),
      );
      await refreshNow();
      notifications().notify({ group: "vcs", level: "info", title: tx`Created ${target}` });
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={tx`Branch or Tag (${repoName(repo)})`}
      onClose={onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Creating…" : "OK", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
      width={520}
    >
      <div className={commonStyles.form}>
        <div className={commonStyles.fieldLabel}>
          <T>Copy From</T>
        </div>
        <label className={commonStyles.radioRow}>
          <Radio name="svn-copy-src" checked={sourceKind === "head"} onChange={() => setSourceKind("head")} />
          <span>
            <T>HEAD revision in repository</T>
          </span>
        </label>
        <label className={commonStyles.radioRow}>
          <Radio
            name="svn-copy-src"
            checked={sourceKind === "workingCopy"}
            onChange={() => setSourceKind("workingCopy")}
          />
          <span>
            <T>Working copy (including local modifications)</T>
          </span>
        </label>
        <label className={commonStyles.radioRow}>
          <Radio name="svn-copy-src" checked={sourceKind === "revision"} onChange={() => setSourceKind("revision")} />
          <div className={styles.inlineRow}>
            <span>
              <T>Specified revision:</T>
            </span>
            <Input
              value={rev}
              onChange={(e) => {
                setSourceKind("revision");
                setRev(e.target.value);
              }}
              placeholder="123"
            />
          </div>
        </label>

        <div className={commonStyles.fieldLabel}>
          <T>Copy To</T>
        </div>
        <label className={commonStyles.radioRow}>
          <Radio
            name="svn-copy-dest"
            checked={copyToMode === "structured"}
            onChange={() => setCopyToMode("structured")}
          />
          <span>
            <T>Branch or tag</T>
          </span>
        </label>
        {copyToMode === "structured" && (
          <div className={commonStyles.form} style={{ paddingLeft: 20 }}>
            <div className={commonStyles.inlinePrompt}>
              <span className={commonStyles.fieldLabel}>
                <T>Base location</T>
              </span>
              <Select
                value={effectiveBase}
                onChange={setBaseLocation}
                options={branchLocations.map((u) => ({ value: u, label: u }))}
              />
            </div>
            <div className={commonStyles.inlinePrompt}>
              <span className={commonStyles.fieldLabel}>
                <T>Name</T>
              </span>
              <Input value={branchName} onChange={(e) => setBranchName(e.target.value)} placeholder="feature-name" />
            </div>
            {resolvedStructuredUrl && (
              <div className={styles.popupMeta} title={resolvedStructuredUrl}>
                {resolvedStructuredUrl}
              </div>
            )}
          </div>
        )}

        <label className={commonStyles.radioRow}>
          <Radio name="svn-copy-dest" checked={copyToMode === "any"} onChange={() => setCopyToMode("any")} />
          <span>
            <T>Any location</T>
          </span>
        </label>
        {copyToMode === "any" && (
          <div className={styles.inlineRow} style={{ paddingLeft: 20 }}>
            <Input
              className={styles.grow}
              value={destUrl}
              onChange={(e) => setDestUrl(e.target.value)}
              placeholder="https://svn.example.com/repos/project/branches/feature"
            />
            <Button onClick={() => void browseAnyUrl()} disabled={busy}>
              <T>Browse…</T>
            </Button>
          </div>
        )}

        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Commit comment</T>
          </span>
          <textarea
            className={styles.textarea}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            rows={3}
            placeholder="Create branch or tag…"
          />
        </div>
        <Checkbox checked={switchTo} onChange={setSwitchTo} label="Switch working copy to new branch or tag" />
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Merge From (3 IDEA modes: Merge All, Select Revisions with eligible checklist, Reintegrate Branch)

type MergeMode = "all" | "select" | "reintegrate";

export function openSvnMergeDialog(repo?: string | null, initialSourceUrl?: string, initialRevisions?: string) {
  const targetRepo = activeSvnRepo(repo);
  if (!targetRepo) return;
  openDialog((close) => (
    <SvnMergeDialog
      repo={targetRepo}
      initialSourceUrl={initialSourceUrl}
      initialRevisions={initialRevisions}
      onClose={close}
    />
  ));
}

export function SvnMergeDialog({
  repo,
  initialSourceUrl,
  initialRevisions,
  onClose,
}: {
  repo: string;
  initialSourceUrl?: string;
  initialRevisions?: string;
  onClose: () => void;
}) {
  const [sourceUrl, setSourceUrl] = useState(initialSourceUrl ?? "");
  const [mode, setMode] = useState<MergeMode>(initialRevisions ? "select" : "all");
  const [revisions, setRevisions] = useState(initialRevisions ?? "");
  const [selectedRevs, setSelectedRevs] = useState<Set<number>>(() => new Set());
  const [revFilter, setRevFilter] = useState("");
  const [eligibleState, setEligibleState] = useState<{
    key: string;
    items: SvnEligibleRevision[];
    error: string | null;
  }>({ key: "", items: [], error: null });
  const [eligibleTick, setEligibleTick] = useState(0);

  const [dryRun, setDryRun] = useState(false);
  const [recordOnly, setRecordOnly] = useState(false);
  const [ignoreAncestry, setIgnoreAncestry] = useState(false);
  const [force, setForce] = useState(false);
  const [ignoreSpaces, setIgnoreSpaces] = useState(false);
  const [ignoreAllSpaces, setIgnoreAllSpaces] = useState(false);
  const [ignoreEol, setIgnoreEol] = useState(false);

  const [layout, setLayout] = useState<SvnBranchLayout | null>(null);
  const [result, setResult] = useState<SvnMergeResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const req = nextRequestId();
    void call(commands.vcsSvnListBranches(repo, req))
      .then((res) => {
        if (!alive) return;
        setLayout(res);
        if (!initialSourceUrl && res.trunkUrl) setSourceUrl(res.trunkUrl);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [repo, initialSourceUrl]);

  const trimmedSource = sourceUrl.trim();
  const eligibleKey = mode === "select" && trimmedSource ? `${repo}::${trimmedSource}::${eligibleTick}` : "";

  useEffect(() => {
    if (!eligibleKey) return;
    let alive = true;
    const req = nextRequestId();
    void call(commands.vcsSvnEligibleRevisions(repo, trimmedSource, req)).then(
      (items) => {
        if (alive) setEligibleState({ key: eligibleKey, items, error: null });
      },
      (e) => {
        if (alive) setEligibleState({ key: eligibleKey, items: [], error: errorMessage(e) });
      },
    );
    return () => {
      alive = false;
    };
  }, [eligibleKey, repo, trimmedSource]);

  const eligibleLoading = !!eligibleKey && eligibleState.key !== eligibleKey;

  const filteredEligible = useMemo(() => {
    const q = revFilter.trim().toLowerCase();
    if (!q) return eligibleState.items;
    return eligibleState.items.filter(
      (r) => `r${r.revision}`.includes(q) || r.author.toLowerCase().includes(q) || r.message.toLowerCase().includes(q),
    );
  }, [eligibleState.items, revFilter]);

  const choices = useMemo(() => branchChoiceOptions(layout), [layout]);

  const browseSource = async () => {
    const picked = await pickSvnRemoteUrl(sourceUrl || layout?.repoRootUrl);
    if (picked) setSourceUrl(picked);
  };

  const toggleRev = (rev: number) => {
    setSelectedRevs((prev) => {
      const next = new Set(prev);
      if (next.has(rev)) next.delete(rev);
      else next.add(rev);
      return next;
    });
  };

  const whitespaceArg = ignoreAllSpaces
    ? "ignore-all-space"
    : ignoreSpaces
      ? "ignore-space-change"
      : ignoreEol
        ? "ignore-eol-style"
        : null;

  const submit = async () => {
    if (busy) return;
    if (!trimmedSource) {
      setError(tx("Select or enter a merge source URL"));
      return;
    }
    const checkedRevList = [...selectedRevs].sort((a, b) => a - b).join(",");
    const revArg = mode === "select" ? revisions.trim() || checkedRevList || null : null;
    if (mode === "select" && !revArg) {
      setError(tx("Select at least one revision or enter a revision range"));
      return;
    }

    setBusy(true);
    setError(null);
    const req = nextRequestId();
    const channel = svnChannel();
    logSvnCommand(
      `merge${mode === "reintegrate" ? " --reintegrate" : ""}${revArg ? ` -c ${revArg}` : ""} ${trimmedSource}`,
    );
    try {
      const res = await call(
        commands.vcsSvnMerge(
          repo,
          req,
          {
            sourceUrl: trimmedSource,
            revisions: revArg,
            reintegrate: mode === "reintegrate",
            dryRun,
            recordOnly,
            ignoreAncestry,
            force,
            ignoreWhitespace: whitespaceArg,
            targetPath: null,
          },
          channel,
        ),
      );
      setResult(res);
      setBusy(false);
      if (!res.dryRun) {
        await refreshNow();
        if (res.conflicted > 0) {
          notifications().notify({
            group: "vcs",
            level: "warning",
            title: tx`Merge finished with ${res.conflicted} conflicts`,
            actions: [{ label: tx("Resolve…"), run: () => showConflictsDialog(repo) }],
          });
        } else {
          notifications().notify({
            group: "vcs",
            level: "info",
            title: tx`Merged from ${trimmedSource}`,
          });
        }
        onClose();
      }
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={tx`Merge From (${repoName(repo)})`}
      onClose={onClose}
      buttons={[
        { label: "Close", role: "cancel", disabled: busy },
        {
          label: busy ? "Merging…" : dryRun ? "Run Dry-Run" : "Merge",
          role: "default",
          onClick: () => void submit(),
          disabled: busy,
        },
      ]}
      width={560}
    >
      <div className={commonStyles.form}>
        {choices.length > 0 && (
          <div className={commonStyles.inlinePrompt}>
            <span className={commonStyles.fieldLabel}>
              <T>Source branch / tag</T>
            </span>
            <Select
              value={choices.some((c) => c.value === sourceUrl) ? sourceUrl : ""}
              onChange={(v) => {
                if (v) setSourceUrl(v);
              }}
              options={[{ value: "", label: tx("Choose…") }, ...choices]}
            />
          </div>
        )}
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Source URL</T>
          </span>
          <div className={styles.inlineRow}>
            <Input
              className={styles.grow}
              value={sourceUrl}
              onChange={(e) => setSourceUrl(e.target.value)}
              placeholder="https://svn.example.com/repos/project/branches/feature"
            />
            <Button onClick={() => void browseSource()} disabled={busy}>
              <T>Browse…</T>
            </Button>
          </div>
        </div>

        <div className={styles.modeTabs}>
          <Button variant={mode === "all" ? "primary" : undefined} onClick={() => setMode("all")}>
            <T>Merge All</T>
          </Button>
          <Button variant={mode === "select" ? "primary" : undefined} onClick={() => setMode("select")}>
            <T>Select Revisions</T>
          </Button>
          <Button variant={mode === "reintegrate" ? "primary" : undefined} onClick={() => setMode("reintegrate")}>
            <T>Reintegrate Branch</T>
          </Button>
        </div>

        {mode === "select" && (
          <div className={commonStyles.form}>
            <div className={styles.inlineRow}>
              <Input
                className={styles.grow}
                value={revFilter}
                onChange={(e) => setRevFilter(e.target.value)}
                placeholder="Filter eligible revisions…"
              />
              <Button onClick={() => setEligibleTick((t) => t + 1)} disabled={eligibleLoading || !trimmedSource}>
                <T>Refresh</T>
              </Button>
            </div>
            <div className={styles.eligibleList}>
              {eligibleLoading ? (
                <div className={styles.empty}>
                  <Spinner />
                </div>
              ) : eligibleState.error ? (
                <div className={commonStyles.error}>{eligibleState.error}</div>
              ) : filteredEligible.length === 0 ? (
                <div className={styles.empty}>
                  <T>No eligible revisions reported for this source URL</T>
                </div>
              ) : (
                filteredEligible.map((item) => (
                  <label key={item.revision} className={styles.eligibleRow}>
                    <Checkbox checked={selectedRevs.has(item.revision)} onChange={() => toggleRev(item.revision)} />
                    <span className={styles.badge}>r{item.revision}</span>
                    <span className={styles.metaCell}>{item.author}</span>
                    <span className={styles.path} title={item.message}>
                      {item.message || tx("(no comment)")}
                    </span>
                  </label>
                ))
              )}
            </div>
            <div className={commonStyles.inlinePrompt}>
              <span className={commonStyles.fieldLabel}>
                <T>Or enter revision / range</T>
              </span>
              <Input
                value={revisions}
                onChange={(e) => setRevisions(e.target.value)}
                placeholder="100:120 or 105,108"
              />
            </div>
          </div>
        )}

        <Checkbox
          checked={recordOnly}
          onChange={setRecordOnly}
          label="Only record merge in svn:mergeinfo (--record-only)"
        />
        <Checkbox checked={ignoreAncestry} onChange={setIgnoreAncestry} label="Ignore ancestry" />
        <Checkbox checked={force} onChange={setForce} label="Force merge" />
        <Checkbox checked={ignoreSpaces} onChange={setIgnoreSpaces} label="Ignore whitespace changes" />
        <Checkbox checked={ignoreAllSpaces} onChange={setIgnoreAllSpaces} label="Ignore all whitespace" />
        <Checkbox checked={ignoreEol} onChange={setIgnoreEol} label="Ignore end-of-line differences" />
        <Checkbox checked={dryRun} onChange={setDryRun} label="Dry run (test merge without modifying files)" />

        {result && (
          <div className={styles.logBox}>
            {result.output.length > 0
              ? result.output.join("\n")
              : tx`Updated: ${result.updated}, Added: ${result.added}, Deleted: ${result.deleted}, Conflicted: ${result.conflicted}`}
          </div>
        )}
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Configure Branches (IDEA's Configure Branches… dialog)

export function openSvnConfigureBranchesDialog(repo?: string | null) {
  const targetRepo = activeSvnRepo(repo);
  if (!targetRepo) return;
  openDialog((close) => <SvnConfigureBranchesDialog repo={targetRepo} onClose={close} />);
}

function SvnConfigureBranchesDialog({ repo, onClose }: { repo: string; onClose: () => void }) {
  const wcMeta = useVcs((s) => s.svnInfos[repo]);
  const [info, setInfo] = useState<SvnInfo | null>(null);
  const existing = getSvnBranchConfig(repo, info?.repoRootUrl);
  const baseRoot = info?.repoRootUrl.replace(/\/+$/, "") ?? "";

  const [trunkUrl, setTrunkUrl] = useState(
    () => existing?.trunkUrl || (wcMeta?.url ? normalizeSvnUrl(wcMeta.url) : ""),
  );
  const [locations, setLocations] = useState<string[]>(() => existing?.branchLocations ?? []);
  const [newLocation, setNewLocation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void call(commands.vcsSvnInfo(repo, null))
      .then((res) => {
        if (!alive || !res) return;
        setInfo(res);
        const cfg = getSvnBranchConfig(repo, res.repoRootUrl);
        const rootBase = res.repoRootUrl.replace(/\/+$/, "");
        setTrunkUrl((cur) => cur || cfg?.trunkUrl || (rootBase ? `${rootBase}/trunk` : ""));
        setLocations((cur) =>
          cur.length
            ? cur
            : cfg?.branchLocations?.length
              ? cfg.branchLocations
              : rootBase
                ? [`${rootBase}/branches`, `${rootBase}/tags`]
                : [],
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [repo]);

  const browseTrunk = async () => {
    const picked = await pickSvnRemoteUrl(trunkUrl || baseRoot);
    if (picked) setTrunkUrl(picked);
  };

  const browseNewLocation = async () => {
    const picked = await pickSvnRemoteUrl(newLocation || baseRoot);
    if (picked) setNewLocation(picked);
  };

  const addLocation = () => {
    const clean = normalizeSvnUrl(newLocation);
    if (!clean || locations.includes(clean)) return;
    setLocations((prev) => [...prev, clean]);
    setNewLocation("");
  };

  const removeLocation = (loc: string) => {
    setLocations((prev) => prev.filter((item) => item !== loc));
  };

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const key = svnConfigKeyForRepo(repo, info?.repoRootUrl);
      await saveSvnBranchConfig(key, {
        trunkUrl: normalizeSvnUrl(trunkUrl),
        branchLocations: locations,
      });
      await refreshNow();
      notifications().notify({
        group: "vcs",
        level: "info",
        title: tx`Saved Subversion branch configuration for ${repoName(repo)}`,
      });
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={tx`Configure Subversion Branches (${repoName(repo)})`}
      onClose={onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: "OK", role: "default", onClick: () => void save(), disabled: busy },
      ]}
      width={520}
    >
      <div className={commonStyles.form}>
        {info?.repoRootUrl && (
          <div className={styles.popupMeta} title={info.repoRootUrl}>
            <T>Repository Root:</T> {info.repoRootUrl}
          </div>
        )}
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Trunk location</T>
          </span>
          <div className={styles.inlineRow}>
            <Input
              className={styles.grow}
              value={trunkUrl}
              onChange={(e) => setTrunkUrl(e.target.value)}
              placeholder="https://svn.example.com/repos/project/trunk"
            />
            <Button onClick={() => void browseTrunk()} disabled={busy}>
              <T>Browse…</T>
            </Button>
          </div>
        </div>
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Branch & Tag locations</T>
          </span>
          <div className={styles.locationsList}>
            {locations.map((loc) => (
              <div key={loc} className={styles.inlineRow}>
                <Input
                  className={styles.grow}
                  value={loc}
                  onChange={(e) => setLocations((prev) => prev.map((x) => (x === loc ? e.target.value : x)))}
                />
                <Button onClick={() => removeLocation(loc)} title="Remove location">
                  <Icon name="trash" />
                </Button>
              </div>
            ))}
          </div>
          <div className={styles.inlineRow}>
            <Input
              className={styles.grow}
              value={newLocation}
              onChange={(e) => setNewLocation(e.target.value)}
              placeholder="https://svn.example.com/repos/project/branches"
            />
            <Button onClick={() => void browseNewLocation()} disabled={busy}>
              <T>Browse…</T>
            </Button>
            <Button onClick={addLocation} disabled={busy || !newLocation.trim()}>
              <T>Add</T>
            </Button>
          </div>
        </div>
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Cleanup

export function openSvnCleanupDialog(repo?: string | null, path?: string | null) {
  const targetRepo = activeSvnRepo(repo);
  if (!targetRepo) return;
  openDialog((close) => <SvnCleanupDialog repo={targetRepo} path={path} onClose={close} />);
}

function SvnCleanupDialog({ repo, path, onClose }: { repo: string; path?: string | null; onClose: () => void }) {
  const [removeUnversioned, setRemoveUnversioned] = useState(false);
  const [removeIgnored, setRemoveIgnored] = useState(false);
  const [includeExternals, setIncludeExternals] = useState(false);
  const [vacuumPristines, setVacuumPristines] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    logSvnCommand(`cleanup ${path ?? repo}`);
    try {
      await call(
        commands.vcsSvnCleanup(repo, path ?? null, removeUnversioned, removeIgnored, includeExternals, vacuumPristines),
      );
      notifications().notify({ group: "vcs", level: "info", title: tx("Subversion cleanup completed") });
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={tx`Cleanup Working Copy (${repoName(repo)})`}
      onClose={onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Cleaning up…" : "Cleanup", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
      width={420}
    >
      <div className={commonStyles.form}>
        <Checkbox
          checked={removeUnversioned}
          onChange={setRemoveUnversioned}
          label="Delete unversioned files and directories"
        />
        <Checkbox checked={removeIgnored} onChange={setRemoveIgnored} label="Delete ignored files and directories" />
        <Checkbox checked={includeExternals} onChange={setIncludeExternals} label="Include externals" />
        <Checkbox checked={vacuumPristines} onChange={setVacuumPristines} label="Vacuum pristine copies" />
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Relocate

export function openSvnRelocateDialog(repo?: string | null) {
  const targetRepo = activeSvnRepo(repo);
  if (!targetRepo) return;
  openDialog((close) => <SvnRelocateDialog repo={targetRepo} onClose={close} />);
}

function SvnRelocateDialog({ repo, onClose }: { repo: string; onClose: () => void }) {
  const currentUrl = useVcs((s) => s.svnInfos[repo]?.url ?? "");
  const [toUrl, setToUrl] = useState(currentUrl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const browseUrl = async () => {
    const picked = await pickSvnRemoteUrl(toUrl || currentUrl);
    if (picked) setToUrl(picked);
  };

  const submit = async () => {
    if (busy) return;
    const trimmed = toUrl.trim();
    if (!trimmed) {
      setError(tx("Enter a target URL"));
      return;
    }
    setBusy(true);
    setError(null);
    logSvnCommand(`relocate ${trimmed}`);
    try {
      await call(commands.vcsSvnRelocate(repo, trimmed));
      await refreshNow();
      notifications().notify({ group: "vcs", level: "info", title: tx`Relocated to ${trimmed}` });
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={tx`Relocate Working Copy (${repoName(repo)})`}
      onClose={onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Relocating…" : "Relocate", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
      width={480}
    >
      <div className={commonStyles.form}>
        {currentUrl && (
          <div className={commonStyles.inlinePrompt}>
            <span className={commonStyles.fieldLabel}>
              <T>From URL</T>
            </span>
            <Input value={currentUrl} readOnly />
          </div>
        )}
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>To URL</T>
          </span>
          <div className={styles.inlineRow}>
            <Input className={styles.grow} value={toUrl} onChange={(e) => setToUrl(e.target.value)} />
            <Button onClick={() => void browseUrl()} disabled={busy}>
              <T>Browse…</T>
            </Button>
          </div>
        </div>
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Working Copy Info

export function openSvnInfoDialog(repo?: string | null, path?: string | null) {
  const targetRepo = activeSvnRepo(repo);
  if (!targetRepo) return;
  openDialog((close) => <SvnInfoDialog repo={targetRepo} path={path} onClose={close} />);
}

function SvnInfoDialog({ repo, path, onClose }: { repo: string; path?: string | null; onClose: () => void }) {
  const [state, setState] = useState<{ key: string; info: SvnInfo | null }>({
    key: "",
    info: null,
  });
  const key = `${repo}::${path ?? ""}`;

  useEffect(() => {
    let alive = true;
    void call(commands.vcsSvnInfo(repo, path ?? null))
      .then((res) => {
        if (alive) setState({ key, info: res });
      })
      .catch(() => {
        if (alive) setState({ key, info: null });
      });
    return () => {
      alive = false;
    };
  }, [repo, path, key]);

  const info = state.key === key ? state.info : null;
  const urlToCopy = info?.url ?? "";

  return (
    <Dialog
      open
      title={tx`Working Copy Info (${repoName(repo)})`}
      onClose={onClose}
      buttons={[
        ...(urlToCopy
          ? [
              {
                label: "Copy URL",
                onClick: () => {
                  void writeClipboardText(urlToCopy);
                  notifications().notify({ group: "vcs", level: "info", title: tx("Copied URL") });
                },
              } satisfies DialogButton,
            ]
          : []),
        { label: "Close", role: "cancel" },
      ]}
      width={560}
    >
      {!info ? (
        <div className={styles.empty}>
          <Spinner />
        </div>
      ) : (
        <table className={styles.table}>
          <tbody>
            <tr>
              <th>
                <T>Path</T>
              </th>
              <td>{path ?? info.root}</td>
            </tr>
            <tr>
              <th>
                <T>URL</T>
              </th>
              <td>{info.url}</td>
            </tr>
            {info.relativeUrl && (
              <tr>
                <th>
                  <T>Relative URL</T>
                </th>
                <td>{info.relativeUrl}</td>
              </tr>
            )}
            <tr>
              <th>
                <T>Repository Root</T>
              </th>
              <td>{info.repoRootUrl}</td>
            </tr>
            {info.uuid && (
              <tr>
                <th>
                  <T>Repository UUID</T>
                </th>
                <td>{info.uuid}</td>
              </tr>
            )}
            {info.kind && (
              <tr>
                <th>
                  <T>Node Kind</T>
                </th>
                <td>{info.kind}</td>
              </tr>
            )}
            <tr>
              <th>
                <T>Revision</T>
              </th>
              <td>r{info.revision}</td>
            </tr>
            {info.depth && (
              <tr>
                <th>
                  <T>Depth</T>
                </th>
                <td>{info.depth}</td>
              </tr>
            )}
            {info.schedule && (
              <tr>
                <th>
                  <T>Schedule</T>
                </th>
                <td>{info.schedule}</td>
              </tr>
            )}
            {info.wcFormat && (
              <tr>
                <th>
                  <T>Working Copy Format</T>
                </th>
                <td>{info.wcFormat}</td>
              </tr>
            )}
            {info.branch && (
              <tr>
                <th>
                  <T>Branch</T>
                </th>
                <td>{info.branch}</td>
              </tr>
            )}
            {info.lastChangedRev !== null && (
              <tr>
                <th>
                  <T>Last Changed</T>
                </th>
                <td>
                  r{info.lastChangedRev}
                  {info.lastChangedAuthor ? ` · ${info.lastChangedAuthor}` : ""}
                  {info.lastChangedTimeMs !== null ? ` · ${formatTime(info.lastChangedTimeMs)}` : ""}
                </td>
              </tr>
            )}
            {info.lockOwner && (
              <tr>
                <th>
                  <T>Lock</T>
                </th>
                <td>
                  {info.lockOwner}
                  {info.lockComment ? ` (${info.lockComment})` : ""}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Properties & Set Property

export function openSvnPropertiesDialog(path: string) {
  openDialog((close) => <SvnPropertiesDialog path={path} onClose={close} />);
}

export function openSvnSetPropertyDialog(
  path: string,
  initialName?: string,
  initialValue?: string,
  onSaved?: () => void,
) {
  openDialog((close) => (
    <SvnSetPropertyDialog
      path={path}
      initialName={initialName}
      initialValue={initialValue}
      onSaved={onSaved}
      onClose={close}
    />
  ));
}

export function SvnPropertiesDialog({ path, onClose }: { path: string; onClose: () => void }) {
  const [reloadTick, setReloadTick] = useState(0);
  const [deleteRecursive, setDeleteRecursive] = useState(false);
  const [state, setState] = useState<{ key: string; props: SvnPropertyDiff[]; error: string | null }>({
    key: "",
    props: [],
    error: null,
  });

  const key = `${path}::${reloadTick}`;
  useEffect(() => {
    let alive = true;
    void call(commands.vcsSvnProplistDiff(path)).then(
      (props) => {
        if (alive) setState({ key, props, error: null });
      },
      (e) => {
        if (alive) setState({ key, props: [], error: errorMessage(e) });
      },
    );
    return () => {
      alive = false;
    };
  }, [path, key]);

  const loading = state.key !== key;

  const del = async (propName: string, recursive: boolean) => {
    logSvnCommand(`propdel ${recursive ? "-R " : ""}${propName} ${path}`);
    await runOp(tx`Delete property ${propName}`, () => call(commands.vcsSvnPropdel(path, propName, recursive)));
    setReloadTick((t) => t + 1);
  };

  const diffProp = (prop: SvnPropertyDiff) => {
    void openDiff(
      {
        path,
        left: { type: "text", text: prop.baseValue ?? "", label: tx`BASE (${prop.name})` },
        right: { type: "text", text: prop.value ?? "", label: tx`Working Copy (${prop.name})` },
      },
      { preview: true },
    );
  };

  return (
    <Dialog
      open
      title={tx`Subversion Properties (${path.split("/").pop() ?? path})`}
      onClose={onClose}
      buttons={[
        {
          label: "Set Property…",
          onClick: () => openSvnSetPropertyDialog(path, undefined, undefined, () => setReloadTick((t) => t + 1)),
        },
        { label: "Close", role: "cancel" },
      ]}
      width={600}
    >
      <div className={commonStyles.form}>
        <div className={styles.propList}>
          {loading ? (
            <div className={styles.empty}>
              <Spinner />
            </div>
          ) : state.error ? (
            <div className={commonStyles.error}>{state.error}</div>
          ) : state.props.length === 0 ? (
            <div className={styles.empty}>
              <T>No Subversion properties set</T>
            </div>
          ) : (
            <table className={styles.table}>
              <tbody>
                {state.props.map((p) => {
                  const statusLabel =
                    p.baseValue === null
                      ? tx("Added")
                      : p.value === null
                        ? tx("Deleted")
                        : p.baseValue !== p.value
                          ? tx("Modified")
                          : "";
                  return (
                    <tr key={p.name}>
                      <th>
                        <div>{p.name}</div>
                        {statusLabel && <span className={styles.pill}>{statusLabel}</span>}
                      </th>
                      <td>
                        <div className={styles.inlineRow}>
                          <span className={styles.grow}>{p.value ?? p.baseValue ?? ""}</span>
                          {(p.baseValue !== p.value || p.baseValue !== null) && (
                            <Button onClick={() => diffProp(p)} title="Compare with BASE">
                              <T>Diff</T>
                            </Button>
                          )}
                          {p.value !== null && (
                            <>
                              <Button
                                onClick={() =>
                                  openSvnSetPropertyDialog(path, p.name, p.value ?? "", () =>
                                    setReloadTick((t) => t + 1),
                                  )
                                }
                              >
                                <T>Edit…</T>
                              </Button>
                              <Button onClick={() => void del(p.name, deleteRecursive)} title="Delete property">
                                <Icon name="trash" />
                              </Button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
        <Checkbox checked={deleteRecursive} onChange={setDeleteRecursive} label="Delete recursively (-R)" />
      </div>
    </Dialog>
  );
}

function SvnSetPropertyDialog({
  path,
  initialName = "svn:ignore",
  initialValue = "",
  onSaved,
  onClose,
}: {
  path: string;
  initialName?: string;
  initialValue?: string;
  onSaved?: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [value, setValue] = useState(initialValue);
  const [recursive, setRecursive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    if (!name.trim()) {
      setError(tx("Enter a property name"));
      return;
    }
    setBusy(true);
    setError(null);
    logSvnCommand(`propset ${recursive ? "-R " : ""}${name.trim()} ${path}`);
    try {
      await call(commands.vcsSvnPropset(path, name.trim(), value, recursive));
      await refreshNow();
      onSaved?.();
      notifications().notify({ group: "vcs", level: "info", title: tx`Updated property ${name.trim()}` });
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={tx`Set Property (${path.split("/").pop() ?? path})`}
      onClose={onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Saving…" : "OK", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
      width={460}
    >
      <div className={commonStyles.form}>
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Property name</T>
          </span>
          <div className={styles.inlineRow}>
            <Select
              value={PROPERTY_PRESETS.includes(name) ? name : ""}
              onChange={(v) => {
                if (v) {
                  setName(v);
                  if (v === "svn:needs-lock" && !value) setValue("*");
                }
              }}
              options={[{ value: "", label: tx("Preset…") }, ...PROPERTY_PRESETS.map((p) => ({ value: p, label: p }))]}
            />
            <Input className={styles.grow} value={name} onChange={(e) => setName(e.target.value)} />
          </div>
        </div>
        {name.trim() === "svn:eol-style" && (
          <div className={styles.inlineRow}>
            {SVN_EOL_VALUES.map((v) => (
              <Button key={v} onClick={() => setValue(v)}>
                {v}
              </Button>
            ))}
          </div>
        )}
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Property value</T>
          </span>
          <textarea className={styles.textarea} value={value} onChange={(e) => setValue(e.target.value)} rows={4} />
        </div>
        <Checkbox checked={recursive} onChange={setRecursive} label="Set property recursively (-R)" />
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Lock / Unlock

export function openSvnLockDialog(paths: string[]) {
  if (!paths.length) return;
  openDialog((close) => <SvnLockDialog paths={paths} onClose={close} />);
}

function SvnLockDialog({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const [message, setMessage] = useState("");
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    logSvnCommand(`lock${force ? " --force" : ""} ${paths.join(" ")}`);
    try {
      await call(commands.vcsSvnLock(paths, message.trim() || null, force));
      await refreshNow();
      notifications().notify({
        group: "vcs",
        level: "info",
        title: paths.length === 1 ? tx("Locked 1 file") : tx`Locked ${paths.length} files`,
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
      title={tx`Lock Files (${paths.length})`}
      onClose={onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Locking…" : "Lock", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
      width={420}
    >
      <div className={commonStyles.form}>
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Lock comment (optional)</T>
          </span>
          <textarea className={styles.textarea} value={message} onChange={(e) => setMessage(e.target.value)} rows={3} />
        </div>
        <Checkbox checked={force} onChange={setForce} label="Steal existing locks (--force)" />
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}

export function openSvnUnlockDialog(paths: string[]) {
  if (!paths.length) return;
  openDialog((close) => <SvnUnlockDialog paths={paths} onClose={close} />);
}

function SvnUnlockDialog({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    logSvnCommand(`unlock${force ? " --force" : ""} ${paths.join(" ")}`);
    try {
      await call(commands.vcsSvnUnlock(paths, force));
      await refreshNow();
      notifications().notify({
        group: "vcs",
        level: "info",
        title: paths.length === 1 ? tx("Unlocked 1 file") : tx`Unlocked ${paths.length} files`,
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
      title={tx`Unlock Files (${paths.length})`}
      onClose={onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Unlocking…" : "Unlock", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
      width={400}
    >
      <div className={commonStyles.form}>
        <Checkbox checked={force} onChange={setForce} label="Break existing locks owned by other users (--force)" />
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Compare with Branch

export function openSvnCompareWithBranchDialog(targetPath: string, repo?: string | null, initialBranchUrl?: string) {
  const targetRepo = activeSvnRepo(repo);
  if (!targetRepo) return;
  openDialog((close) => (
    <SvnCompareWithBranchDialog
      repo={targetRepo}
      targetPath={targetPath}
      initialBranchUrl={initialBranchUrl}
      onClose={close}
    />
  ));
}

function SvnCompareWithBranchDialog({
  repo,
  targetPath,
  initialBranchUrl,
  onClose,
}: {
  repo: string;
  targetPath: string;
  initialBranchUrl?: string;
  onClose: () => void;
}) {
  const rootInfo = useVcs((s) => s.svnInfos[repo]);
  const [layout, setLayout] = useState<SvnBranchLayout | null>(null);
  const [branchUrl, setBranchUrl] = useState(initialBranchUrl ?? "");
  const [dirDiff, setDirDiff] = useState<{ label: string; remoteDirUrl: string; files: ChangedFile[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void call(commands.vcsSvnListBranches(repo, nextRequestId()))
      .then((res) => {
        if (!alive) return;
        setLayout(res);
        if (!initialBranchUrl) {
          const first = branchChoiceOptions(res)[0];
          if (first) setBranchUrl((cur) => cur || first.value);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [repo, initialBranchUrl]);

  const choices = useMemo(() => branchChoiceOptions(layout), [layout]);

  const browse = async () => {
    const picked = await pickSvnRemoteUrl(branchUrl || layout?.repoRootUrl || rootInfo?.url);
    if (picked) {
      setBranchUrl(picked);
      setDirDiff(null);
    }
  };

  const openChangedFile = async (file: ChangedFile) => {
    if (!dirDiff) return;
    const baseLocal = targetPath.replace(/[\\/]+$/, "");
    const localFilePath = `${baseLocal}/${file.path}`;
    const remoteFileUrl = joinSvnUrl(dirDiff.remoteDirUrl, file.path);
    const label = dirDiff.label;
    try {
      if (file.kind === "added") {
        void openDiff(
          {
            path: localFilePath,
            left: { type: "text", text: "", label, absent: true },
            right: { type: "worktree", label: tx("Local") },
          },
          { preview: true },
        );
        return;
      }
      logSvnCommand(`cat ${remoteFileUrl}`);
      const remoteContent = await call(commands.vcsSvnCatUrl(nextRequestId(), remoteFileUrl, null));
      void openDiff(
        {
          path: localFilePath,
          left: { type: "text", text: remoteContent, label },
          right:
            file.kind === "deleted"
              ? { type: "text", text: "", label: tx("Local"), absent: true }
              : { type: "worktree", label: tx("Local") },
        },
        { preview: true },
      );
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const compare = async () => {
    if (busy) return;
    const selectedBranch = branchUrl.trim();
    if (!selectedBranch) {
      setError(tx("Select a branch or repository URL"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const targetInfo = await call(commands.vcsSvnInfo(repo, targetPath));
      if (!targetInfo) {
        setError(tx("Selected path is not under Subversion control"));
        setBusy(false);
        return;
      }
      const rootUrl = rootInfo?.url ?? targetInfo.repoRootUrl;
      const remoteUrl = resolveUrlInBranch(targetInfo.url, rootUrl, selectedBranch, layout);
      const label = choices.find((c) => c.value === selectedBranch)?.label ?? selectedBranch;
      if (targetInfo.kind === "dir") {
        logSvnCommand(`diff --summarize --old=${remoteUrl} --new=${targetPath}`);
        const files = await call(commands.vcsSvnCompareWithUrl(repo, targetPath, remoteUrl, nextRequestId()));
        setDirDiff({ label, remoteDirUrl: remoteUrl, files });
        setBusy(false);
        return;
      }
      logSvnCommand(`cat ${remoteUrl}`);
      const remoteContent = await call(commands.vcsSvnCatUrl(nextRequestId(), remoteUrl, null));
      onClose();
      void openDiff(
        {
          path: targetPath,
          left: { type: "text", text: remoteContent, label },
          right: { type: "worktree", label: tx("Local") },
        },
        { preview: true },
      );
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={tx("Compare with Branch")}
      onClose={onClose}
      buttons={[
        { label: dirDiff ? "Close" : "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Loading…" : "Compare", role: "default", onClick: () => void compare(), disabled: busy },
      ]}
      width={dirDiff ? 560 : 480}
    >
      <div className={commonStyles.form}>
        {choices.length > 0 && (
          <div className={commonStyles.inlinePrompt}>
            <span className={commonStyles.fieldLabel}>
              <T>Branch or Tag</T>
            </span>
            <Select
              value={choices.some((c) => c.value === branchUrl) ? branchUrl : ""}
              onChange={(v) => {
                if (v) {
                  setBranchUrl(v);
                  setDirDiff(null);
                }
              }}
              options={[{ value: "", label: tx("Choose…") }, ...choices]}
            />
          </div>
        )}
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Or branch URL</T>
          </span>
          <div className={styles.inlineRow}>
            <Input
              className={styles.grow}
              value={branchUrl}
              onChange={(e) => {
                setBranchUrl(e.target.value);
                setDirDiff(null);
              }}
            />
            <Button onClick={() => void browse()} disabled={busy}>
              <T>Browse…</T>
            </Button>
          </div>
        </div>
        {dirDiff && (
          <div className={styles.propList}>
            {dirDiff.files.length === 0 ? (
              <div className={styles.empty}>
                <T>No differences found</T>
              </div>
            ) : (
              dirDiff.files.map((file) => {
                const badge = file.kind[0]?.toUpperCase() ?? "M";
                return (
                  <div
                    key={file.path}
                    role="button"
                    tabIndex={0}
                    className={styles.branchRow}
                    onClick={() => void openChangedFile(file)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        void openChangedFile(file);
                      }
                    }}
                  >
                    <span className={styles.badge} style={{ color: KIND_COLOR[file.kind] ?? "var(--fg-secondary)" }}>
                      {badge}
                    </span>
                    <span className={styles.path} title={file.path}>
                      {file.path}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        )}
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}
