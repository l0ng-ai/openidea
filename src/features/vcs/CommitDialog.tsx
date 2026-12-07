/**
 * Commit dialog of the modal commit interface (Settings › Version Control › Commit ›
 * "Use non-modal commit interface" off): the changes of one changelist with inclusion
 * checkboxes and the counts of what is included, the Commit Options beside them, the
 * message below, as IDEA's Commit Changes dialog. Commits through the same pipeline as
 * the Commit tool window.
 */
import { useEffect } from "react";
import clsx from "clsx";
import type { FileStatus } from "@/bindings";
import { tx } from "@/platform/i18n";
import { Dialog, Select, SplitGroup, SplitHandle, SplitPanel, T } from "@/ui";
import { activeList, useChangelists } from "./changelists";
import { CommitOptionsBody } from "./CommitOptions";
import { useCommit } from "./commitStore";
import {
  ChangesTree,
  CommitMessageField,
  DialogDiffPreview,
  commitAndPushLabel,
  commitLabel,
  useCommitRunner,
  useIncludedFiles,
} from "./CommitView";
import { effectiveKind } from "./model";
import { openDialog } from "./dialogs";
import { useVcs } from "./store";
import { useCommitTargetsGit } from "./commitSelection";
import viewStyles from "./CommitView.module.css";
import styles from "./CommitDialog.module.css";

let open = false;

/** Opens the Commit dialog (or focuses the message of the one open). */
export function showCommitDialog() {
  if (open) {
    useCommit.setState((s) => ({ focusTick: s.focusTick + 1 }));
    return;
  }
  // The Changelist chooser starts at the active list.
  useCommit.setState({ tab: "changes", dialogList: activeList(useChangelists.getState().state).id });
  open = true;
  openDialog((close) => (
    <CommitDialog
      onClose={() => {
        open = false;
        useCommit.setState({ dialogList: null });
        close();
      }}
    />
  ));
}

/**
 * The included changes by kind, as IDEA's CommitLegendComponent counts them: added (new
 * files + unversioned ones, "1+2" when both), modified, deleted; only those there are.
 */
export function commitLegend(
  included: readonly FileStatus[],
): { kind: "added" | "modified" | "deleted"; text: string }[] {
  let created = 0;
  let unversioned = 0;
  let modified = 0;
  let deleted = 0;
  for (const f of included) {
    const kind = effectiveKind(f);
    if (kind === "untracked") unversioned++;
    else if (kind === "added") created++;
    else if (kind === "deleted") deleted++;
    else modified++;
  }
  const added = created && unversioned ? `${created}+${unversioned}` : Math.max(created, unversioned);
  return [
    ...(added ? [{ kind: "added" as const, text: tx`${added} added` }] : []),
    ...(modified ? [{ kind: "modified" as const, text: tx`${modified} modified` }] : []),
    ...(deleted ? [{ kind: "deleted" as const, text: tx`${deleted} deleted` }] : []),
  ];
}

/** Changelist: the list the dialog shows and commits, as IDEA's chooser above its changes. */
function ChangelistChooser() {
  const lists = useChangelists((s) => s.state);
  const chosen = useCommit((s) => s.dialogList);
  // A list deleted while the dialog is open: back to the active one.
  useEffect(() => {
    if (chosen && !lists.lists.some((l) => l.id === chosen)) useCommit.setState({ dialogList: lists.active });
  }, [chosen, lists]);
  return (
    <div className={styles.chooser}>
      <label htmlFor="commit-dialog-changelist">
        <T>Changelist:</T>
      </label>
      <Select
        id="commit-dialog-changelist"
        aria-label={tx("Changelist")}
        value={chosen}
        options={lists.lists.map((l) => ({ value: l.id, label: l.name, verbatim: true }))}
        onChange={(id) => useCommit.setState({ dialogList: id })}
        className={styles.chooserSelect}
      />
    </div>
  );
}

function CommitDialog({ onClose }: { onClose: () => void }) {
  const includedFiles = useIncludedFiles();
  const included = includedFiles.length;
  const legend = commitLegend(includedFiles);
  const amend = useCommit((s) => s.amend);
  const blocked = useCommit((s) => !!s.checkResult?.blocked && !s.checkResult.stale);
  const remoteBusy = useVcs((s) => s.remoteBusy);
  const git = useCommitTargetsGit();
  const runner = useCommitRunner(included, onClose);
  const diff = useCommit((s) => s.dialogDiffPreview);
  return (
    <Dialog
      open
      title="Commit Changes"
      onClose={onClose}
      width={diff ? 1040 : 880}
      buttons={[
        {
          label: commitLabel(amend, blocked),
          role: "default",
          disabled: !runner.canCommit,
          title: "⌘↩",
          onClick: () => void runner.run(false),
        },
        // A Subversion commit already is on the server: there is nothing to push.
        ...(git
          ? [
              {
                label: commitAndPushLabel(amend),
                role: "extra" as const,
                disabled: !runner.canCommit || !!remoteBusy,
                title: "⌥⌘↩",
                onClick: () => void runner.run(true),
              },
            ]
          : []),
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={clsx(styles.body, diff && styles.withDiff)}>
        <SplitGroup
          orientation="vertical"
          className={styles.split}
          storageKey={diff ? "openidea.vcs.commitDialogDiffSplit" : undefined}
        >
          <SplitPanel id="main" defaultSize={diff ? "60%" : "100%"} minSize="45%">
            <SplitGroup orientation="vertical" className={styles.split} storageKey="openidea.vcs.commitDialogSplit">
              <SplitPanel id="top" defaultSize="58%" minSize="25%">
                <SplitGroup
                  orientation="horizontal"
                  className={styles.split}
                  storageKey="openidea.vcs.commitDialogOptionsSplit"
                >
                  <SplitPanel id="changes" defaultSize="64%" minSize="35%">
                    <div className={styles.changes}>
                      <ChangelistChooser />
                      <div className={styles.tree}>
                        <ChangesTree mode="dialog" />
                      </div>
                      {legend.length > 0 && (
                        <div className={styles.legend} role="status" aria-label={tx("Included changes")}>
                          {legend.map(({ kind, text }) => (
                            <span key={kind} className={styles[kind]}>
                              {text}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </SplitPanel>
                  <SplitHandle />
                  <SplitPanel id="options" defaultSize="36%" minSize="200px">
                    <div className={styles.options} role="group" aria-label={tx("Commit Options")}>
                      <CommitOptionsBody />
                    </div>
                  </SplitPanel>
                </SplitGroup>
              </SplitPanel>
              <SplitHandle />
              <SplitPanel id="message" defaultSize="42%" minSize="120px">
                <div className={viewStyles.commit}>
                  <CommitMessageField runner={runner} onOpenToolWindow={onClose} />
                </div>
              </SplitPanel>
            </SplitGroup>
          </SplitPanel>
          {diff && (
            <>
              <SplitHandle />
              <SplitPanel id="diff" defaultSize="40%" minSize="120px">
                <div className={styles.diff} role="region" aria-label={tx("Diff")}>
                  <DialogDiffPreview />
                </div>
              </SplitPanel>
            </>
          )}
        </SplitGroup>
      </div>
    </Dialog>
  );
}
