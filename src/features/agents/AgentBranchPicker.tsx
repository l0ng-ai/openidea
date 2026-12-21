/**
 * Searchable Git branch selector shared by the New Task page (Local checkout switching and
 * Worktree base-branch selection) and active session status bars (Local & Worktree sessions).
 */
import clsx from "clsx";
import { useMemo, useState } from "react";
import type { Branch, CheckoutOutcome } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { Icon, Select, showContextMenu, type SelectOption } from "@/ui";
import { notifications } from "@/workbench/contributions";
import styles from "./AgentBranchPicker.module.css";

const CREATE_PREFIX = "__create__:";

/** Rejects whitespace and Git ref-name meta characters before offering inline branch creation. */
function isValidNewBranchName(name: string): boolean {
  if (!name || name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  if (name.includes("..") || name.includes("//") || name.includes("@{") || name.endsWith(".lock")) return false;
  return !/[\s~^:?*[\\]/.test(name);
}

export interface AgentBranchPickerProps {
  /** `"checkout"` switches or creates branches in place; `"base"` picks the base ref for a new worktree. */
  mode: "checkout" | "base";
  branches: readonly Branch[];
  value: string | null;
  /** Repository root for local checkouts (`null` = primary repository). */
  repo?: string | null;
  /** Active task id when switching inside an existing agent session. */
  taskId?: string;
  disabled?: boolean;
  title?: string;
  "aria-label"?: string;
  className?: string;
  onOpen?: () => void;
  onSelectBase?: (branch: string) => void;
  onCheckedOut?: (branch: string) => void;
}

export function AgentBranchPicker({
  mode,
  branches,
  value,
  repo = null,
  taskId,
  disabled = false,
  title,
  "aria-label": ariaLabel,
  className,
  onOpen,
  onSelectBase,
  onCheckedOut,
}: AgentBranchPickerProps) {
  const tx = useTx();
  const [switching, setSwitching] = useState(false);

  const options = useMemo<SelectOption[]>(() => {
    const local = branches.filter((b) => !b.remote);
    const remote = branches.filter((b) => b.remote && !b.name.endsWith("/HEAD"));
    const toOption = (b: Branch): SelectOption => ({
      value: b.name,
      label: b.name,
      verbatim: true,
      icon: "branch",
    });
    const out: SelectOption[] = [];
    if (local.length > 0 && remote.length > 0) {
      out.push({ value: "__local__", label: "Local", section: true }, ...local.map(toOption));
      out.push({ value: "__remote__", label: "Remote", section: true }, ...remote.map(toOption));
    } else {
      out.push(...local.map(toOption), ...remote.map(toOption));
    }
    return out;
  }, [branches]);

  const reportOutcome = (target: string, outcome: CheckoutOutcome) => {
    switch (outcome.kind) {
      case "done":
        onCheckedOut?.(target);
        return;
      case "conflicts":
        onCheckedOut?.(target);
        notifications().notify({
          level: "warning",
          title: tx("Switched branch with conflicts"),
          body: outcome.files.join(", "),
        });
        return;
      case "restoreFailed":
        onCheckedOut?.(target);
        notifications().notify({
          level: "warning",
          title: tx("Switched branch, but local changes could not be restored"),
          body: outcome.message,
        });
        return;
      case "checkedOutInWorktree":
        notifications().notify({
          level: "warning",
          title: tx("Branch is already checked out in another worktree"),
          body: outcome.path,
        });
        return;
      case "localChanges":
      case "untrackedFiles":
        notifications().notify({
          level: "warning",
          title: tx("Local changes prevented switching branches"),
          body: outcome.files.join(", "),
        });
        return;
      case "localBranchAhead":
        notifications().notify({
          level: "warning",
          title: tx("Local branch has commits not on the remote branch"),
          body: `${outcome.local} → ${outcome.remote}`,
        });
        return;
    }
  };

  const handleChange = (selected: string) => {
    if (mode === "base") {
      onSelectBase?.(selected);
      return;
    }
    const create = selected.startsWith(CREATE_PREFIX);
    const target = create ? selected.slice(CREATE_PREFIX.length) : selected;
    if (!target || (!create && target === value) || switching) return;

    const isRemote = !create && branches.some((b) => b.remote && b.name === target);
    const localTarget = isRemote && target.includes("/") ? target.slice(target.indexOf("/") + 1) : target;

    setSwitching(true);
    const run = taskId
      ? call(commands.agentCheckoutBranch(taskId, target, create))
      : call(commands.vcsCheckout(repo, target, create, { mode: "smart", diverged: null }, null));
    void run
      .then((outcome) => reportOutcome(localTarget, outcome))
      .catch((e: unknown) =>
        notifications().notify({
          level: "error",
          title: tx("Couldn't switch branch"),
          body: String(e),
        }),
      )
      .finally(() => setSwitching(false));
  };

  const customOption =
    mode === "checkout"
      ? (query: string): SelectOption => {
          const trimmed = query.trim();
          const valid = isValidNewBranchName(trimmed);
          return {
            value: `${CREATE_PREFIX}${trimmed}`,
            label: tx`Create branch "${trimmed}"`,
            verbatim: true,
            icon: "plus",
            disabled: !valid,
          };
        }
      : undefined;

  const displayLabel = value ?? tx("Branch");
  const triggerTitle = title ?? (mode === "base" ? tx`Base branch: ${displayLabel}` : tx`Branch: ${displayLabel}`);

  return (
    <span
      className={clsx(styles.picker, className)}
      onContextMenu={(e) => {
        if (mode !== "checkout" || !value) return;
        e.preventDefault();
        e.stopPropagation();
        showContextMenu(e, [
          {
            id: "copy-branch",
            label: "Copy Branch Name",
            icon: "copy",
            run: () => void navigator.clipboard?.writeText(value),
          },
          ...(!taskId
            ? [
                {
                  id: "all-branches",
                  label: "All Branches…",
                  icon: "branch",
                  run: () => void executeAction("vcs.branches"),
                },
              ]
            : []),
        ]);
      }}
    >
      <Select
        variant="ghost"
        className={styles.trigger}
        aria-label={ariaLabel ?? (mode === "base" ? tx("Base branch") : tx("Branch"))}
        title={triggerTitle}
        disabled={disabled || switching}
        searchable
        value={value}
        options={options}
        customOption={customOption}
        onOpen={onOpen}
        onChange={handleChange}
        renderValue={(current) => (
          <span className={styles.branchTrigger}>
            <Icon name="branch" size={13} />
            {mode === "base" && <span className={styles.branchPrefix}>{tx("from")}</span>}
            <span className={styles.branchName}>{current?.label ?? displayLabel}</span>
          </span>
        )}
      />
    </span>
  );
}
