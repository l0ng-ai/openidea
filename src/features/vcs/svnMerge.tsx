/** Subversion Merge From… dialog and Log Reverse Merge helper. */
import { Channel } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import type { SvnDepth, SvnEligibleRevision, SvnMergeResult } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { Button, Checkbox, Dialog, Input, Select, Spinner, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { groupOf } from "./changes";
import commonStyles from "./common.module.css";
import { openDialog } from "./dialogs";
import { rootOf } from "./model";
import { errorMessage, logConsole, saveAll } from "./ops";
import { refreshNow, useVcs } from "./store";
import styles from "./svn.module.css";

type MergeMode = "all" | "select" | "reintegrate";
type WhitespaceIgnoreMode = "" | "change" | "all" | "eol";

const EMPTY_REVS: ReadonlySet<number> = new Set();

const MERGE_WHITESPACE_OPTIONS: { value: WhitespaceIgnoreMode; label: string }[] = [
  { value: "", label: "Compare all whitespaces" },
  { value: "change", label: "Ignore whitespace changes" },
  { value: "all", label: "Ignore all whitespace" },
  { value: "eol", label: "Ignore end-of-line differences" },
];

const MERGE_DEPTH_OPTIONS: { value: SvnDepth | ""; label: string }[] = [
  { value: "", label: "Working copy depth (keep current)" },
  { value: "infinity", label: "Infinity (full recursion)" },
  { value: "immediates", label: "Immediates (direct children)" },
  { value: "files", label: "Files (direct file children)" },
  { value: "empty", label: "Empty (target only)" },
];

const ELIGIBLE_PAGE_SIZE = 200;

async function confirmLocalChangesBeforeSvnMerge(repo: string | null): Promise<boolean> {
  await saveAll();
  await refreshNow();
  const { status, roots, repo: activeRepo } = useVcs.getState();
  const targetRepo = repo ?? activeRepo ?? roots[0] ?? null;
  const dirtyPaths = status
    .filter((file) => {
      if (groupOf(file) !== "changes") return false;
      if (!targetRepo) return true;
      return rootOf(file.path, roots) === targetRepo;
    })
    .map((file) => file.relPath);
  if (dirtyPaths.length === 0) return true;
  const { reviewLocalChanges } = await import("./LocalChangesReviewDialog");
  const decision = await reviewLocalChanges("svnMerge", [[targetRepo, dirtyPaths]], false);
  return decision !== null;
}

/** Formats Subversion merge revision specs (`100:120` -> `-r 100:120`, `105, 108` -> `-c 105,108`). */
export function formatSvnMergeRevisionFlags(raw: string): string | null {
  const parts = raw
    .split(",")
    .map((p) => p.replace(/^-c\s*/i, "").trim())
    .filter(Boolean);
  if (!parts.length) return null;
  const singleRevs: string[] = [];
  const flags: string[] = [];
  for (const part of parts) {
    const rangeMatch = /^[rR]?(\d+)\s*[-:]\s*[rR]?(\d+)$/.exec(part);
    if (rangeMatch) {
      if (singleRevs.length) {
        flags.push(`-c ${singleRevs.join(",")}`);
        singleRevs.length = 0;
      }
      flags.push(`-r ${rangeMatch[1]}:${rangeMatch[2]}`);
    } else if (/^[rR]?\d+$/.test(part)) {
      singleRevs.push(part.replace(/^[rR]/, ""));
    } else {
      return null;
    }
  }
  if (singleRevs.length) flags.push(`-c ${singleRevs.join(",")}`);
  return flags.join(" ");
}

export function openSvnMergeDialog(repo: string | null, initialSourceUrl?: string, initialRevisions?: string) {
  openDialog((close) => (
    <SvnMergeDialog
      repo={repo}
      initialSourceUrl={initialSourceUrl}
      initialRevisions={initialRevisions}
      onClose={close}
    />
  ));
}

export async function svnRevertRevision(repo: string | null, revisionRaw: string) {
  const rev = Number.parseInt(revisionRaw.trim().replace(/^[rR]/, ""), 10);
  if (!Number.isFinite(rev) || rev <= 0) {
    notifications().notify({ group: "vcs", level: "error", title: tx`Invalid Subversion revision: ${revisionRaw}` });
    return;
  }
  if (!(await confirmLocalChangesBeforeSvnMerge(repo))) return;
  const req = nextRequestId();
  const channel = new Channel<string>();
  logConsole("cmd", `svn merge -c -${rev}`);
  channel.onmessage = (line) => {
    const trimmed = line.trimEnd();
    if (trimmed) logConsole("out", trimmed);
  };
  try {
    const res = await call(commands.svnRevertRevision(repo, req, rev, channel));
    await refreshNow();
    if (res.conflicted > 0) {
      notifications().notify({
        group: "vcs",
        level: "warning",
        title: tx`Reverse merge of r${rev} left ${res.conflicted} conflicts`,
        actions: repo
          ? [{ label: tx("Resolve…"), run: () => void executeAction("vcs.resolveConflicts", { repositories: [repo] }) }]
          : undefined,
      });
    } else {
      notifications().notify({ group: "vcs", level: "info", title: tx`Reverse-merged r${rev} into working copy` });
    }
  } catch (e) {
    notifications().notify({
      group: "vcs",
      level: "error",
      title: tx("Reverse Merge failed"),
      body: errorMessage(e),
    });
  }
}

export function SvnMergeDialog({
  repo,
  initialSourceUrl,
  initialRevisions,
  onClose,
}: {
  repo: string | null;
  initialSourceUrl?: string;
  initialRevisions?: string;
  onClose: () => void;
}) {
  const [sourceUrl, setSourceUrl] = useState(initialSourceUrl ?? "");
  const [mode, setMode] = useState<MergeMode>(initialRevisions ? "select" : "all");
  const [revisions, setRevisions] = useState(initialRevisions ?? "");
  const [revSelection, setRevSelection] = useState<{ source: string; revs: Set<number> }>(() => ({
    source: (initialSourceUrl ?? "").trim(),
    revs: new Set(),
  }));
  const [revFilter, setRevFilter] = useState("");
  const [eligibleState, setEligibleState] = useState<{
    key: string;
    items: SvnEligibleRevision[];
    hasMore: boolean;
    total: number;
    loadingMore: boolean;
    error: string | null;
  }>({ key: "", items: [], hasMore: false, total: 0, loadingMore: false, error: null });
  const [eligibleTick, setEligibleTick] = useState(0);

  const [dryRun, setDryRun] = useState(false);
  const [recordOnly, setRecordOnly] = useState(false);
  const [ignoreAncestry, setIgnoreAncestry] = useState(false);
  const [force, setForce] = useState(false);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState<WhitespaceIgnoreMode>("");
  const [depth, setDepth] = useState<SvnDepth | "">("");

  const [branchUrls, setBranchUrls] = useState<{ value: string; label: string }[]>([]);
  const [result, setResult] = useState<SvnMergeResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void call(commands.svnMergeSources(repo)).then(
      (sources) => {
        if (!alive) return;
        const opts = sources.map((s) => ({
          value: s.url,
          label: s.current ? tx`${s.name} (current)` : s.name,
        }));
        setBranchUrls(opts);
        const trunk = sources.find((s) => s.name === "trunk");
        if (!initialSourceUrl && trunk) {
          setSourceUrl(trunk.url);
        }
      },
      () => {
        if (alive) setBranchUrls([]);
      },
    );
    return () => {
      alive = false;
    };
  }, [repo, initialSourceUrl]);

  const trimmedSource = sourceUrl.trim();
  const selectedRevs: ReadonlySet<number> = revSelection.source === trimmedSource ? revSelection.revs : EMPTY_REVS;
  const eligibleKey = mode === "select" && trimmedSource ? `${repo ?? ""}::${trimmedSource}::${eligibleTick}` : "";

  useEffect(() => {
    if (!eligibleKey) return;
    let alive = true;
    const req = nextRequestId();
    void call(commands.svnEligibleRevisions(repo, trimmedSource, ELIGIBLE_PAGE_SIZE, null, req)).then(
      (page) => {
        if (alive) {
          setEligibleState({
            key: eligibleKey,
            items: page.items,
            hasMore: page.hasMore,
            total: page.total,
            loadingMore: false,
            error: null,
          });
        }
      },
      (e) => {
        if (alive) {
          setEligibleState({
            key: eligibleKey,
            items: [],
            hasMore: false,
            total: 0,
            loadingMore: false,
            error: errorMessage(e),
          });
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [eligibleKey, repo, trimmedSource]);

  const eligibleLoading = !!eligibleKey && eligibleState.key !== eligibleKey;

  const loadMoreEligible = async () => {
    if (!eligibleKey || eligibleState.loadingMore || !eligibleState.hasMore || !eligibleState.items.length) return;
    const oldest = eligibleState.items[eligibleState.items.length - 1]!.revision;
    const activeKey = eligibleKey;
    setEligibleState((prev) => (prev.key === activeKey ? { ...prev, loadingMore: true } : prev));
    try {
      const page = await call(
        commands.svnEligibleRevisions(repo, trimmedSource, ELIGIBLE_PAGE_SIZE, oldest, nextRequestId()),
      );
      setEligibleState((prev) => {
        if (prev.key !== activeKey) return prev;
        const seen = new Set(prev.items.map((item) => item.revision));
        const appended = page.items.filter((item) => !seen.has(item.revision));
        return {
          ...prev,
          items: [...prev.items, ...appended],
          hasMore: page.hasMore,
          total: page.total,
          loadingMore: false,
        };
      });
    } catch (e) {
      setEligibleState((prev) =>
        prev.key === activeKey ? { ...prev, loadingMore: false, error: errorMessage(e) } : prev,
      );
    }
  };

  const filteredEligible = useMemo(() => {
    const q = revFilter.trim().toLowerCase();
    if (!q) return eligibleState.items;
    return eligibleState.items.filter(
      (r) => `r${r.revision}`.includes(q) || r.author.toLowerCase().includes(q) || r.message.toLowerCase().includes(q),
    );
  }, [eligibleState.items, revFilter]);

  const toggleRev = (rev: number) => {
    setRevSelection((prev) => {
      const base = prev.source === trimmedSource ? prev.revs : EMPTY_REVS;
      const next = new Set(base);
      if (next.has(rev)) next.delete(rev);
      else next.add(rev);
      return { source: trimmedSource, revs: next };
    });
  };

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
    const revFlags = revArg ? formatSvnMergeRevisionFlags(revArg) : null;
    if (revArg && !revFlags) {
      setError(tx("Enter revisions like 100:120 or 105,108"));
      return;
    }

    setBusy(true);
    setError(null);
    if (!dryRun && !(await confirmLocalChangesBeforeSvnMerge(repo))) {
      setBusy(false);
      return;
    }
    const req = nextRequestId();
    const channel = new Channel<string>();
    logConsole(
      "cmd",
      `svn merge${mode === "reintegrate" ? " --reintegrate" : ""}${revFlags ? ` ${revFlags}` : ""} ${trimmedSource}`,
    );
    channel.onmessage = (line) => {
      const trimmed = line.trimEnd();
      if (trimmed) logConsole("out", trimmed);
    };
    try {
      const res = await call(
        commands.svnMerge(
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
            ignoreWhitespace: ignoreWhitespace || null,
            depth: depth || null,
          },
          channel,
        ),
      );
      setResult(res);
      if (!dryRun) {
        await refreshNow();
        if (res.conflicted > 0) {
          notifications().notify({
            group: "vcs",
            level: "warning",
            title: tx`Merge finished with ${res.conflicted} conflicts`,
            actions: repo
              ? [
                  {
                    label: tx("Resolve…"),
                    run: () => void executeAction("vcs.resolveConflicts", { repositories: [repo] }),
                  },
                ]
              : undefined,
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
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={repo ? tx`Merge From (${repo})` : tx("Merge From")}
      onClose={busy ? () => {} : onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Merging…" : "Merge", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
      width={620}
    >
      <div className={commonStyles.form}>
        {branchUrls.length > 0 && (
          <div className={commonStyles.inlinePrompt}>
            <span className={commonStyles.fieldLabel}>
              <T>Source branch</T>
            </span>
            <Select
              value={branchUrls.some((c) => c.value === sourceUrl) ? sourceUrl : ""}
              onChange={(v) => {
                if (v) setSourceUrl(v);
              }}
              options={[{ value: "", label: tx("(custom URL)") }, ...branchUrls]}
            />
          </div>
        )}
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Source URL</T>
          </span>
          <Input
            mono
            value={sourceUrl}
            onChange={(e) => setSourceUrl(e.target.value)}
            placeholder="https://svn.example.com/repos/project/branches/feature"
          />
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
                placeholder={tx("Filter eligible revisions…")}
              />
              <Button onClick={() => setEligibleTick((t) => t + 1)} disabled={eligibleLoading || !trimmedSource}>
                <T>Refresh</T>
              </Button>
            </div>
            <div className={styles.eligibleList}>
              {eligibleLoading ? (
                <div className={styles.emptyBox}>
                  <Spinner />
                </div>
              ) : eligibleState.error ? (
                <div className={commonStyles.error}>{eligibleState.error}</div>
              ) : filteredEligible.length === 0 ? (
                <div className={styles.emptyBox}>
                  <T>No eligible revisions reported for this source URL</T>
                </div>
              ) : (
                <>
                  {filteredEligible.map((item) => (
                    <label key={item.revision} className={styles.eligibleRow}>
                      <Checkbox checked={selectedRevs.has(item.revision)} onChange={() => toggleRev(item.revision)} />
                      <span className={styles.badge}>r{item.revision}</span>
                      <span className={styles.metaCell}>{item.author}</span>
                      <span className={styles.path} title={item.message}>
                        {item.message || tx("(no comment)")}
                      </span>
                    </label>
                  ))}
                  {eligibleState.hasMore && (
                    <div className={styles.inlineRow}>
                      <Button onClick={() => void loadMoreEligible()} disabled={eligibleState.loadingMore}>
                        {eligibleState.loadingMore ? tx("Loading…") : tx("Load older revisions…")}
                      </Button>
                    </div>
                  )}
                </>
              )}
            </div>
            <div className={commonStyles.inlinePrompt}>
              <span className={commonStyles.fieldLabel}>
                <T>Or enter revision / range</T>
              </span>
              <Input
                mono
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
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Whitespace handling</T>
          </span>
          <Select
            value={ignoreWhitespace}
            onChange={(v) => setIgnoreWhitespace(v as WhitespaceIgnoreMode)}
            options={MERGE_WHITESPACE_OPTIONS}
          />
        </div>
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Depth</T>
          </span>
          <Select
            aria-label={tx("Depth")}
            value={depth}
            onChange={(v) => setDepth(v as SvnDepth | "")}
            options={MERGE_DEPTH_OPTIONS}
          />
        </div>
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
