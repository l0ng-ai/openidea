/** The merge editor's toolbar and the buttons along its bottom, after IntelliJ's merge dialog. */
import clsx from "clsx";
import { tx } from "@/platform/i18n";
import { Button, Icon, IconButton, T } from "@/ui";
import type { MergeCommand } from "./mergeActions";
import type { MergeSummary } from "./mergeModel";
import styles from "./MergeEditor.module.css";

export interface ToolbarProps {
  summary: MergeSummary;
  collapsed: boolean;
  /** Moves between the unresolved changes of this merge editor. */
  step: (dir: 1 | -1) => void;
  /** Runs a command on this merge editor, whether or not it has focus. */
  run: (command: MergeCommand) => void;
  /** Conflict cleared or replaced outside this merge editor. */
  stale?: "resolved" | "changed";
}

/** Runs the button's command on its own editor; the action only supplies title and shortcut. */
const direct = (run: () => void) => (e: React.MouseEvent) => {
  e.preventDefault();
  run();
};

function statusText({ pending, conflicts }: MergeSummary, stale?: "resolved" | "changed") {
  if (stale === "resolved") return tx("No merge conflicts");
  if (stale === "changed") return tx("Conflicts changed");
  if (!pending) return tx("All conflicts resolved");
  const changes = pending - conflicts;
  const ordinary = !changes ? tx("No changes") : changes === 1 ? tx`${changes} change` : tx`${changes} changes`;
  const conflicting = !conflicts
    ? tx("No conflicts")
    : conflicts === 1
      ? tx`${conflicts} conflict`
      : tx`${conflicts} conflicts`;
  return tx`${ordinary}, ${conflicting}`;
}

export function MergeToolbar({ summary, collapsed, step, run, stale }: ToolbarProps) {
  const done = !summary.pending && !stale;
  return (
    <div className={styles.toolbar} role="toolbar" aria-label={tx("Merge")}>
      <IconButton
        icon="arrow-up"
        title="Previous Change"
        action="diff.prevDifference"
        size="small"
        disabled={!summary.pending}
        onClick={direct(() => step(-1))}
      />
      <IconButton
        icon="arrow-down"
        title="Next Change"
        action="diff.nextDifference"
        size="small"
        disabled={!summary.pending}
        onClick={direct(() => step(1))}
      />
      <span className={styles.sep} />
      <IconButton
        icon="diff"
        title="Compare Contents"
        size="small"
        action="merge.compare"
        onClick={direct(() => run("compare"))}
        data-merge-menu="compare"
      />
      <IconButton
        icon="collapse-all"
        title="Collapse Unchanged Fragments"
        action="merge.collapse"
        pressed={collapsed}
        size="small"
        onClick={direct(() => run("collapse"))}
      />
      <span className={styles.sep} />
      <div className={styles.applyGroup} role="group" aria-label={tx("Apply non-conflicting changes")}>
        <span className={styles.applyTitle}>
          <T>Apply non-conflicting changes:</T>
        </span>
        {(
          [
            [
              "applyLeft",
              "diff-apply-left",
              tx("Left"),
              tx("Apply Non-Conflicting Changes from the Left Side"),
              summary.left,
            ],
            ["applyAll", "diff-apply-all", tx("All"), tx("Apply All Non-Conflicting Changes"), summary.all],
            [
              "applyRight",
              "diff-apply-right",
              tx("Right"),
              tx("Apply Non-Conflicting Changes from the Right Side"),
              summary.right,
            ],
          ] as const
        ).map(([id, icon, label, title, enabled]) => (
          <Button
            key={id}
            variant="ghost"
            size="small"
            className={styles.applyButton}
            aria-label={title}
            data-tooltip={title}
            disabled={!enabled}
            onClick={direct(() => run(id))}
          >
            <Icon name={icon} size={16} />
            <span>{label}</span>
          </Button>
        ))}
      </div>
      <span className={styles.sep} />
      <IconButton
        icon="diff-magic-toolbar"
        title="Resolve Simple Conflicts"
        size="small"
        disabled={!summary.simple}
        action="merge.resolveSimple"
        onClick={direct(() => run("resolveSimple"))}
      />
      <IconButton
        icon="diff-revert"
        iconSize={14}
        title="Revert Conflict Resolution"
        size="small"
        disabled={!summary.revert}
        action="merge.revert"
        onClick={direct(() => run("revert"))}
      />
      <span
        className={clsx(
          styles.status,
          (done || stale === "resolved") && styles.statusDone,
          stale === "changed" && styles.statusWarning,
        )}
        role="status"
      >
        {done && <Icon name="green-checkmark" size={16} />}
        {statusText(summary, stale)}
      </span>
      {stale && (
        <IconButton
          icon="refresh"
          title="Reload from Disk"
          size="small"
          disabled={stale === "resolved"}
          action="merge.reload"
          onClick={direct(() => run("reload"))}
        />
      )}
      <IconButton
        icon="settings"
        title="Settings"
        size="small"
        action="merge.settings"
        onClick={direct(() => run("settings"))}
        data-merge-menu="settings"
      />
    </div>
  );
}

export function MergeFooter({ run, disabled = false }: Pick<ToolbarProps, "run"> & { disabled?: boolean }) {
  return (
    <div className={styles.footer}>
      <div className={styles.footerGroup}>
        <Button disabled={disabled} onClick={() => run("acceptYours")}>
          <T>Accept Yours</T>
        </Button>
        <Button disabled={disabled} onClick={() => run("acceptTheirs")}>
          <T>Accept Theirs</T>
        </Button>
      </div>
      <div className={styles.footerGroup}>
        <Button onClick={() => run("cancel")}>
          <T>Cancel</T>
        </Button>
        <Button variant="primary" disabled={disabled} onClick={() => run("apply")}>
          <T>Apply</T>
        </Button>
      </div>
    </div>
  );
}
