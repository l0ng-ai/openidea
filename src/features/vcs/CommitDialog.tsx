/**
 * Commit dialog of the modal commit interface (Settings › Version Control › Commit ›
 * "Use non-modal commit interface" off): the changes of one changelist with inclusion
 * checkboxes and the counts of what is included, the Commit Options beside them, the
 * message below, as IDEA's Commit Changes dialog. Commits through the same pipeline as
 * the Commit tool window.
 */
import { useEffect, useState } from "react";
import clsx from "clsx";
import { tx } from "@/platform/i18n";
import { formatBinding, hostBinding } from "@/platform/keymap";
import { Dialog, Icon, Select, SplitGroup, SplitHandle, SplitPanel, T } from "@/ui";
import { activeList, useChangelists } from "./changelists";
import { CommitOptionsBody } from "./CommitOptions";
import { setDialogDiffPreview, useCommit } from "./commitStore";
import {
  ChangesTree,
  CommitMessageField,
  DialogDiffPreview,
  commitAndPushLabel,
  commitLabel,
  useCommitRunner,
  useIncludedFiles,
} from "./CommitView";
import { commitLegend } from "./commitLegend";
import { openDialog } from "./dialogs";
import { useCommitTargetsGit } from "./commitSelection";
import viewStyles from "./CommitView.module.css";
import styles from "./CommitDialog.module.css";

let open = false;

const SIZE_KEY = "openidea.vcs.commitDialogSize";

/** The Commit dialog's last size, as IDEA remembers a dialog's bounds; null until it is resized. */
function loadCommitDialogSize(): { w: number; h: number } | null {
  try {
    const v = JSON.parse(localStorage.getItem(SIZE_KEY) ?? "null") as { w?: unknown; h?: unknown } | null;
    return typeof v?.w === "number" && typeof v.h === "number" ? { w: v.w, h: v.h } : null;
  } catch {
    return null;
  }
}

function saveCommitDialogSize(size: { w: number; h: number }) {
  try {
    localStorage.setItem(SIZE_KEY, JSON.stringify(size));
  } catch {
    // Private mode etc.: the size just isn't remembered.
  }
}

/** Opens the Commit dialog (or focuses the message of the one open). */
export function showCommitDialog(preferredList: string | null = null) {
  if (open) {
    useCommit.setState((s) => ({ focusTick: s.focusTick + 1 }));
    return;
  }
  // The Changelist chooser starts at the list of the files Commit was invoked on (#8540),
  // or else at the active list.
  useCommit.setState({ tab: "changes", dialogList: preferredList ?? activeList(useChangelists.getState().state).id });
  open = true;
  let closed = false;
  openDialog((close) => (
    <CommitDialog
      onClose={() => {
        // A commit still running at Cancel closes again when it ends, maybe under a newer dialog.
        if (closed) return;
        closed = true;
        open = false;
        useCommit.setState({ dialogList: null });
        close();
      }}
    />
  ));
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
  const git = useCommitTargetsGit();
  const runner = useCommitRunner(included, onClose);
  const diff = useCommit((s) => s.dialogDiffPreview);
  const [initialSize] = useState(loadCommitDialogSize);
  // Not cleared in the store: Local Changes shares it, and its Commit… starts from it.
  const list = useCommit((s) => s.dialogList);
  const [left, setLeft] = useState({ list, selection: null as readonly string[] | null });
  if (left.list !== list) setLeft({ list, selection: useCommit.getState().selection });
  return (
    <Dialog
      open
      title="Commit Changes"
      onClose={onClose}
      width={diff ? 1040 : 880}
      // Resizable to the whole window (e.g. to review the diff), and reopened at the last size.
      resizable="both"
      minWidth={640}
      minHeight={420}
      initialSize={initialSize}
      onResized={saveCommitDialogSize}
      buttons={[
        {
          label: commitLabel(amend, blocked),
          role: "default",
          disabled: !runner.canCommit,
          title: formatBinding(hostBinding("Meta+Enter")),
          onClick: () => void runner.run(false),
        },
        // A Subversion commit already is on the server: there is nothing to push.
        ...(git
          ? [
              {
                label: commitAndPushLabel(amend),
                role: "extra" as const,
                disabled: !runner.canPush,
                title: formatBinding(hostBinding("Alt+Meta+Enter")),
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
            {/* IDEA's CommitChangeListDialog: the changes over the message (a splitter, half and half),
                the commit options in a column of their own width (150–400px) beside both. */}
            <div className={styles.main}>
              <SplitGroup
                orientation="vertical"
                className={styles.split}
                storageKey="openidea.vcs.commitDialogMessageSplit"
              >
                <SplitPanel id="changes" defaultSize="50%" minSize="25%" className={styles.changesPanel}>
                  <div className={styles.changes}>
                    <ChangelistChooser />
                    <div className={styles.tree}>
                      <ChangesTree mode="dialog" runner={runner} />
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
                <SplitPanel id="message" defaultSize="50%" minSize="120px">
                  <div className={viewStyles.commit}>
                    <CommitMessageField runner={runner} onOpenToolWindow={onClose} selectOnOpen />
                  </div>
                </SplitPanel>
              </SplitGroup>
              <div className={styles.options} role="group" aria-label={tx("Commit Options")}>
                <CommitOptionsBody />
              </div>
            </div>
            <button
              type="button"
              className={styles.diffToggle}
              aria-expanded={diff}
              onClick={() => setDialogDiffPreview(!diff)}
            >
              <Icon name={diff ? "chevron-down" : "chevron-right"} size={12} />
              {tx("Diff")}
            </button>
          </SplitPanel>
          {diff && (
            <>
              <SplitHandle />
              <SplitPanel id="diff" defaultSize="40%" minSize="120px">
                <div className={styles.diff} role="region" aria-label={tx("Diff")}>
                  <DialogDiffPreview left={left.selection} />
                </div>
              </SplitPanel>
            </>
          )}
        </SplitGroup>
      </div>
    </Dialog>
  );
}
