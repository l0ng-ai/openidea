import type { Commit, LogDetails } from "@/bindings";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { Dialog, Icon, IconButton, selectableText, type MenuItem } from "@/ui";
import { notifications } from "@/workbench/contributions";
import clsx from "clsx";
import { useMemo, useState, useContext } from "react";
import { CommitMessageContent } from "../CommitMessageContent";
import { copyWithHint } from "../copyRepositoryPath";
import styles from "../GitLog.module.css";
import { IssueText } from "../issueLinks";
import { useCommitDetails } from "../logDetails";
import { refLabels, type RefKind, type RefLabel } from "../logOptions";
import { goToRef } from "../logStore";
import { commitKey, commitRepo } from "../multiRoot";
import { CommitHoverCardContext } from "../logContext";
import { currentRepo, repoName, useVcs, useVcsKind } from "../store";
import { openDialog } from "../dialogs";
import { useBranchLastCommits } from "./containingBranchTimes";
import { useDropdownMenu } from "./logHooks";

const REF_KIND_CLASS = {
  head: styles.refHead,
  local: styles.refLocal,
  remote: styles.refRemote,
  tag: styles.refTag,
};

const NO_REMOTES: ReadonlySet<string> = new Set();

export function RefLabels({
  refs,
  compact = false,
  tagNames = true,
  remoteNames = NO_REMOTES,
  current = null,
  left = false,
}: {
  refs: string[];
  compact?: boolean;
  tagNames?: boolean;
  remoteNames?: ReadonlySet<string>;
  /** The checked-out branch of the commit's repository; `null` when HEAD is detached or unknown. */
  current?: string | null;
  left?: boolean;
}) {
  return (
    <RefGroup
      labels={refLabels(refs, { compact, tagNames, current }, remoteNames)}
      className={clsx(styles.refs, compact && styles.refsCompact, left && styles.refsLeft)}
    />
  );
}

function refIcons(kinds: readonly RefKind[]) {
  // Stacked tags repeat a kind; number each repeat for a stable key.
  const seen = new Map<RefKind, number>();
  return kinds.map((kind) => {
    const n = seen.get(kind) ?? 0;
    seen.set(kind, n + 1);
    return <span key={`${kind}:${n}`} className={clsx(styles.refIcon, REF_KIND_CLASS[kind])} />;
  });
}

function RefGroup({ labels, className }: { labels: RefLabel[]; className: string | undefined }) {
  const cardOpen = useContext(CommitHoverCardContext);
  if (!labels.length) return null;
  return (
    <span className={className}>
      {labels.map((l) => (
        <span
          key={`${l.kind}:${l.title}`}
          className={styles.ref}
          // The hover card already lists the references in full; its native tooltip would cover it.
          title={cardOpen ? undefined : l.title}
        >
          <span className={styles.refIcons} aria-hidden="true">
            {refIcons(l.kinds)}
          </span>
          {l.text && <span className={styles.refText}>{l.text}</span>}
        </span>
      ))}
    </span>
  );
}

function CommitReferences({ refs }: { refs: string[] }) {
  const labels = refLabels(refs, { compact: false, tagNames: true }, NO_REMOTES);
  return (
    <div className={styles.meta}>
      <RefGroup labels={labels.filter((label) => label.kind !== "tag")} className={styles.detailRefGroup} />
      <RefGroup labels={labels.filter((label) => label.kind === "tag")} className={styles.detailRefGroup} />
    </div>
  );
}

// One branch per line; a long list stays folded until asked.
const FOLDED_BRANCHES = 5;
type BranchSort = "name" | "recent";

function ContainingBranches({
  branches,
  goTo,
  repo,
}: {
  branches: string[];
  goTo: (rev: string) => void;
  repo: string | null;
}) {
  const [all, setAll] = useState(false);
  const [sort, setSort] = useState<BranchSort>("name");
  const [menuBelow, dropdown] = useDropdownMenu();
  // The whole branch list, read only for the order that needs it.
  const lastCommits = useBranchLastCommits(sort === "recent" ? repo : null);
  const sorted = useMemo(() => {
    const list = [...branches];
    if (sort === "name") return list.sort((a, b) => a.localeCompare(b));
    return list.sort(
      (a, b) => (lastCommits.get(b) ?? -Infinity) - (lastCommits.get(a) ?? -Infinity) || a.localeCompare(b),
    );
  }, [branches, lastCommits, sort]);
  const shown = all ? sorted : sorted.slice(0, FOLDED_BRANCHES);
  const sortMenu: MenuItem[] = [
    { label: tx("Sort Alphabetically"), checked: sort === "name", run: () => setSort("name") },
    { label: tx("Sort by Last Commit"), checked: sort === "recent", run: () => setSort("recent") },
  ];
  return (
    <div className={styles.meta}>
      <div className={styles.containingBranchesHeader}>
        <span>
          {tx("Containing branches")}
          {branches.length > 0 && ` (${branches.length})`}: {!branches.length && tx("None")}
        </span>
        {branches.length > 1 && (
          <IconButton
            icon="sort"
            size="small"
            title="Sort Containing Branches"
            aria-haspopup="menu"
            onClick={(e) => menuBelow(e, sortMenu)}
          />
        )}
        {branches.length > FOLDED_BRANCHES && (
          <button type="button" className={styles.linkButton} aria-expanded={all} onClick={() => setAll((v) => !v)}>
            {all ? tx("Show less") : tx("Show all")}
          </button>
        )}
      </div>
      {shown.map((branch) => (
        <div key={branch} className={styles.containingBranch}>
          <button type="button" className={clsx(styles.linkButton, styles.branchLink)} onClick={() => goTo(branch)}>
            {branch}
          </button>
          <IconButton
            icon="copy"
            size="small"
            className={styles.branchCopy}
            title="Copy Branch Name"
            onClick={() => void copyWithHint(branch)}
          />
        </div>
      ))}
      {dropdown}
    </div>
  );
}

const goToLinked = (rev: string, repo: string | null) => void goToRef(rev, repo);

/**
 * A commit's message and metadata; `compact` (one of several selected): without the body.
 * `goToLink` follows its hash and branch links.
 */
export function CommitMessage({
  commit,
  compact = false,
  goToLink = goToLinked,
}: {
  commit: Commit;
  compact?: boolean;
  goToLink?: (rev: string, repo: string | null) => void;
}) {
  const { details, error } = useCommitDetails(commit, !compact);
  const repo = commitRepo(commit) ?? currentRepo();
  const git = useVcsKind(repo) === "git";
  const manyRoots = useVcs((s) => s.roots.length > 1);
  const cardOpen = useContext(CommitHoverCardContext);
  const goTo = (rev: string) => goToLink(rev, repo);
  return (
    <div className={clsx(compact && styles.commitEntry)}>
      {/* Which repository the commit belongs to, only when the log spans several (submodules). */}
      {manyRoots && repo && (
        <div className={styles.meta}>
          {tx("Repository")}: {repoName(repo)}
        </div>
      )}
      <CommitMessageContent
        commit={commit}
        message={details?.message || commit.message}
        compact={compact}
        renderText={(text) => <CommitMessageText text={text} goTo={goTo} />}
        revision={
          <button
            type="button"
            className={styles.linkButton}
            title={tx("Copy revision number")}
            onClick={() => void writeClipboardText(commit.id)}
          >
            {commit.shortId}
          </button>
        }
      />
      {!compact &&
        commit.committer &&
        (commit.committer !== commit.author ||
          commit.committerEmail !== commit.email ||
          commit.commitTimeMs !== commit.timeMs) && (
          <div className={styles.meta}>
            {tx("Committed by")} {commit.committer} &lt;{commit.committerEmail}&gt;{" "}
            {commit.commitTimeMs ? new Date(commit.commitTimeMs).toLocaleString() : ""}
          </div>
        )}
      {commit.parents.length > 0 && (
        <div className={styles.meta}>
          {tx(commit.parents.length > 1 ? "Merge of" : "Parent")}{" "}
          {commit.parents.map((id, i) => (
            <span key={id}>
              {i > 0 ? ", " : ""}
              <button type="button" className={styles.linkButton} onClick={() => goTo(id)}>
                {id.slice(0, 8)}
              </button>
            </span>
          ))}
        </div>
      )}
      {commit.refs.length > 0 && <CommitReferences refs={commit.refs} />}
      {/* Branches containing a commit and its signature are Git's. */}
      {details && git && (
        <>
          <ContainingBranches key={commitKey(commit)} branches={details.containingBranches} goTo={goTo} repo={repo} />
          <div className={styles.meta} title={cardOpen ? undefined : signatureDescription(details)}>
            {tx("Signature")}: {signatureLabel(details.signature)}
            {details.signer ? ` · ${details.signer}` : ""}
          </div>
        </>
      )}
      {error && (
        <div role="status" className={styles.meta}>
          {tx("Could not load containing branches or signature details")}
        </div>
      )}
    </div>
  );
}

export function openCommitMessages(commits: readonly Commit[]) {
  if (!commits.length) return;
  openDialog((close) => <CommitMessageDialog commits={commits} onClose={close} />);
}

function CommitMessageDialog({ commits, onClose }: { commits: readonly Commit[]; onClose: () => void }) {
  // Like IDEA's popup: close first, then go to the commit. Selecting it can unmount the
  // control the dialog gave focus back to: the log takes focus unless the user moved it.
  const goToLink = (rev: string, repo: string | null) => {
    onClose();
    void goToRef(rev, repo).then((found) => {
      if (!found)
        notifications().notify({ group: "vcs", level: "warning", title: `'${rev}' was not found in the log` });
      else if (!document.activeElement || document.activeElement === document.body)
        document.querySelector<HTMLElement>("[data-vcs-log-commits][data-active]")?.focus({ preventScroll: true });
    });
  };
  return (
    <Dialog
      open
      title={tx(commits.length > 1 ? "Commit Messages" : "Commit Message")}
      onClose={onClose}
      width={960}
      maxHeight={720}
      resizable="both"
      buttons={[{ label: "Close", role: "cancel" }]}
    >
      <div className={clsx(styles.messageDialog, selectableText)}>
        {commits.map((commit) => (
          <div key={`${commitRepo(commit) ?? ""}:${commit.id}`} className={styles.messageDialogEntry}>
            <CommitMessage commit={commit} goToLink={goToLink} />
          </div>
        ))}
      </div>
    </Dialog>
  );
}

function signatureLabel(code: string) {
  return tx(
    (
      {
        G: "Verified",
        U: "Good signature with unknown trust",
        B: "Bad signature",
        E: "Could not verify",
        N: "Unsigned",
        X: "Expired signature",
        Y: "Expired signing key",
        R: "Revoked signing key",
      } as Record<string, string>
    )[code] ?? "Could not verify",
  );
}

function signatureDescription({ signature, signer, fingerprint, key }: LogDetails) {
  return [
    signatureLabel(signature),
    signer && tx`Signed by ${signer}`,
    fingerprint ? tx`Key fingerprint ${fingerprint}` : key && tx`Signing key ${key}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function CommitSignature({ commit }: { commit: Commit }) {
  const { details, error } = useCommitDetails(commit);
  if (details?.signature === "N" || (!details && !error)) return null;
  const code = details?.signature ?? "E";
  const label = signatureLabel(code);
  return (
    <span className={styles.signatureIndicator} title={details ? signatureDescription(details) : label}>
      <Icon name={code === "G" ? "success" : code === "B" ? "error" : "warning"} size={14} label={label} />
    </span>
  );
}

function CommitMessageText({ text, goTo }: { text: string; goTo: (rev: string) => void }) {
  return text.split(/\b([a-fA-F0-9]{7,64})\b/g).map((part, i) =>
    i % 2 ? (
      // oxlint-disable-next-line react/no-array-index-key -- hashes can repeat; position is the identity
      <button type="button" className={styles.linkButton} key={i} onClick={() => goTo(part)}>
        {part}
      </button>
    ) : (
      // oxlint-disable-next-line react/no-array-index-key -- text parts can repeat; position is the identity
      <IssueText key={i} text={part} />
    ),
  );
}
