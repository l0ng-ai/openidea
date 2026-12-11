/**
 * Dialog and imperative host for changing a running dev container's CPU and memory limits
 * live (`docker update`), persisted per project and machine without modifying `devcontainer.json`
 * or Docker Compose files.
 */
import { useMemo, useState } from "react";
import clsx from "clsx";
import { create } from "zustand";
import { t, tx } from "@/platform/i18n";
import type { DevContainerResourceStatus } from "@/platform/ipc";
import { Button, Dialog, Input, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import {
  formatCpuInputValue,
  formatCpuLimit,
  formatMemoryInputValue,
  formatMemoryLimit,
  formatPendingLimitRemoval,
  limitSourceLabel,
  parseUsageMemoryBytes,
  resolveDevContainerLimits,
  validateLimitsDraft,
} from "@/workbench/devcontainerResources";
import styles from "./ChangeLimitsDialog.module.css";

export interface ChangeLimitsRequest {
  /** Human-readable container name shown in the dialog subtitle. */
  containerName?: string | null;
  /** Current dev container resource status (limits, configured defaults, local override, VM bounds, live usage). */
  status: DevContainerResourceStatus;
  /** Optional more-recent memory usage in bytes (e.g. from live `docker stats` or `host_metrics`). */
  currentMemoryUsageBytes?: number | null;
  /** Applies `(cpus, memoryBytes)` via backend `docker update`; `(null, null)` removes local overrides. */
  onApply: (cpus: number | null, memoryBytes: number | null) => Promise<DevContainerResourceStatus | void>;
}

interface DialogEntry {
  id: number;
  request: ChangeLimitsRequest;
  resolve: (updated: DevContainerResourceStatus | null) => void;
}

const useLimitsDialog = create<{ entry: DialogEntry | null }>(() => ({ entry: null }));
let nextId = 0;

/** Opens the Change Dev Container Limits dialog and resolves with the updated status, or `null` if cancelled. */
export function openChangeLimitsDialog(request: ChangeLimitsRequest): Promise<DevContainerResourceStatus | null> {
  return new Promise((resolve) => {
    const prev = useLimitsDialog.getState().entry;
    if (prev) prev.resolve(null);
    useLimitsDialog.setState({ entry: { id: ++nextId, request, resolve } });
  });
}

export function closeChangeLimitsDialog(): void {
  const prev = useLimitsDialog.getState().entry;
  if (prev) prev.resolve(null);
  useLimitsDialog.setState({ entry: null });
}

export function DevContainerLimitsDialogHost() {
  const entry = useLimitsDialog((s) => s.entry);
  if (!entry) return null;
  return (
    <ChangeLimitsDialog
      key={entry.id}
      {...entry.request}
      onClose={(updated) => {
        useLimitsDialog.setState((s) => (s.entry?.id === entry.id ? { entry: null } : s));
        entry.resolve(updated);
      }}
    />
  );
}

function summarizeConfiguredLimits(cpus: number | null, memoryBytes: number | null): string {
  const parts = [formatCpuLimit(cpus), formatMemoryLimit(memoryBytes)].filter(Boolean);
  return parts.join(" · ");
}

export interface ChangeLimitsDialogProps extends ChangeLimitsRequest {
  onClose: (updated: DevContainerResourceStatus | null) => void;
}

export function ChangeLimitsDialog({
  containerName,
  status,
  currentMemoryUsageBytes,
  onApply,
  onClose,
}: ChangeLimitsDialogProps) {
  const resolved = useMemo(() => resolveDevContainerLimits(status), [status]);
  const [cpuInput, setCpuInput] = useState(() =>
    formatCpuInputValue(status.pendingLimitRemoval?.cpus ? null : resolved?.cpus),
  );
  const [memoryInput, setMemoryInput] = useState(() =>
    formatMemoryInputValue(status.pendingLimitRemoval?.memory ? null : resolved?.memoryBytes),
  );
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const liveMemBytes = currentMemoryUsageBytes ?? parseUsageMemoryBytes(status.usage?.memUsage) ?? null;

  const validation = useMemo(
    () =>
      validateLimitsDraft({
        cpuInput,
        memoryInput,
        dockerVmCpus: resolved?.dockerVmCpus ?? null,
        dockerVmMemoryBytes: resolved?.dockerVmMemoryBytes ?? null,
        currentMemoryUsageBytes: liveMemBytes,
      }),
    [cpuInput, memoryInput, resolved?.dockerVmCpus, resolved?.dockerVmMemoryBytes, liveMemBytes],
  );

  const hasLocalOverride = resolved?.hasLocalOverride ?? false;
  const configSource = resolved ? limitSourceLabel(resolved.configuredSource, resolved.configPath) : null;
  const configSummary = summarizeConfiguredLimits(
    resolved?.configuredCpus ?? null,
    resolved?.configuredMemoryBytes ?? null,
  );
  const hasConfigured = Boolean(configSource && configSummary);

  const canRevertToConfig =
    (resolved?.configuredCpus != null && resolved.cpus !== resolved.configuredCpus) ||
    (resolved?.configuredMemoryBytes != null && resolved.memoryBytes !== resolved.configuredMemoryBytes);
  const canRemove = hasLocalOverride || canRevertToConfig;

  const pendingRemovalText = formatPendingLimitRemoval(resolved?.pendingLimitRemoval);

  const draftClearsAppliedWithoutConfig =
    validation.valid &&
    ((status.limits.cpus != null && validation.cpus == null && resolved?.configuredCpus == null) ||
      (status.limits.memoryBytes != null && validation.memoryBytes == null && resolved?.configuredMemoryBytes == null));

  const removeNeedsRebuild =
    (status.limits.cpus != null && resolved?.configuredCpus == null) ||
    (status.limits.memoryBytes != null && resolved?.configuredMemoryBytes == null);

  const vmCpuText = formatCpuLimit(resolved?.dockerVmCpus);
  const vmMemText = formatMemoryLimit(resolved?.dockerVmMemoryBytes);
  const usedMemText = formatMemoryLimit(liveMemBytes);

  const apply = async (cpus: number | null, memoryBytes: number | null) => {
    setBusy(true);
    setSubmitError(null);
    try {
      const updated = await onApply(cpus, memoryBytes);
      const pendingNote = updated ? formatPendingLimitRemoval(updated.pendingLimitRemoval) : null;
      if (pendingNote && (cpus === null || memoryBytes === null)) {
        notifications().notify({
          group: "docker",
          level: "info",
          title: tx("Limit removal saved"),
          body: pendingNote,
        });
      }
      onClose(updated ?? null);
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  const handleApply = () => {
    if (busy || !validation.valid) return;
    void apply(validation.cpus, validation.memoryBytes);
  };

  const handleRemove = () => {
    if (busy || !canRemove) return;
    void apply(null, null);
  };

  const title = containerName ? tx`Change Limits — ${containerName}` : tx("Change Dev Container Limits");

  const removeTooltip = !canRemove
    ? pendingRemovalText
      ? pendingRemovalText
      : hasConfigured
        ? tx`Already using the defaults from ${configSource!}.`
        : tx("No container limits are currently set.")
    : removeNeedsRebuild
      ? tx(
          "Remove the local override. Docker cannot remove an active limit from a running container, so clearing it takes effect on the next Rebuild Container.",
        )
      : tx`Remove the local override and revert to ${configSource!} (${configSummary}).`;

  return (
    <Dialog
      open
      blockWorkbenchShortcuts
      title={title}
      width={460}
      onClose={() => {
        if (!busy) onClose(null);
      }}
      footerStart={
        <Button size="small" disabled={busy || !canRemove} title={removeTooltip} onClick={handleRemove}>
          <T>Remove Limits</T>
        </Button>
      }
      buttons={[
        {
          label: busy ? tx("Applying…") : tx("Apply"),
          role: "default",
          disabled: busy || !validation.valid,
          onClick: handleApply,
        },
        { label: t("common.cancel"), role: "cancel", disabled: busy },
      ]}
    >
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          handleApply();
        }}
      >
        <div className={clsx(styles.sourceBanner, hasLocalOverride && styles.sourceBannerOverride)}>
          <div className={styles.sourceHeader}>
            {hasLocalOverride ? (
              <>
                <span className={styles.overrideBadge}>
                  <T>Local override</T>
                </span>
                <span>
                  <T>Custom limits active on this machine</T>
                </span>
              </>
            ) : hasConfigured ? (
              <span>{tx`Defaults from ${configSource!}: ${configSummary}`}</span>
            ) : (
              <span>
                <T>No container limits configured</T>
              </span>
            )}
          </div>
          <span>
            {hasLocalOverride && hasConfigured
              ? tx`Configuration default (${configSource!}): ${configSummary}. Local limits apply on this machine and are re-applied on start or rebuild without editing the file.`
              : hasLocalOverride
                ? tx(
                    "Local limits apply on this machine and are re-applied on start or rebuild without editing devcontainer.json.",
                  )
                : hasConfigured
                  ? tx`Changes apply immediately on this machine and never rewrite ${configSource!}.`
                  : tx(
                      "Changes apply immediately on this machine and never rewrite devcontainer.json or Compose files.",
                    )}
          </span>
        </div>

        {(pendingRemovalText || draftClearsAppliedWithoutConfig) && (
          <div className={styles.pendingBanner} role="status">
            {pendingRemovalText ??
              tx(
                "Docker cannot remove an active limit from a running container. Leaving a field empty saves the removal and takes effect on the next Rebuild Container.",
              )}
          </div>
        )}

        <div className={styles.fields}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="devcontainer-limit-cpus">
              <T>CPUs</T>
            </label>
            <Input
              id="devcontainer-limit-cpus"
              data-autofocus
              mono
              disabled={busy}
              aria-label={tx("CPUs")}
              aria-invalid={validation.cpuError !== null}
              placeholder={vmCpuText ? tx`Up to ${vmCpuText}` : tx("Unlimited")}
              value={cpuInput}
              onChange={(e) => {
                setCpuInput(e.target.value);
                setSubmitError(null);
              }}
            />
            {validation.cpuError ? (
              <span className={styles.fieldError} role="alert">
                {validation.cpuError}
              </span>
            ) : (
              <span className={styles.hint}>
                {vmCpuText ? tx`Docker VM: ${vmCpuText} max` : tx("Leave empty to use the configuration default.")}
              </span>
            )}
          </div>

          <div className={styles.field}>
            <label className={styles.label} htmlFor="devcontainer-limit-memory">
              <T>Memory</T>
            </label>
            <Input
              id="devcontainer-limit-memory"
              mono
              disabled={busy}
              aria-label={tx("Memory")}
              aria-invalid={validation.memoryError !== null}
              placeholder={vmMemText ? tx`Up to ${vmMemText}` : tx("e.g. 4 GB")}
              value={memoryInput}
              onChange={(e) => {
                setMemoryInput(e.target.value);
                setSubmitError(null);
              }}
            />
            {validation.memoryError ? (
              <span className={styles.fieldError} role="alert">
                {validation.memoryError}
              </span>
            ) : (
              <span className={styles.hint}>
                {vmMemText && usedMemText
                  ? tx`Docker VM: ${vmMemText} max · Using ${usedMemText}`
                  : vmMemText
                    ? tx`Docker VM: ${vmMemText} max`
                    : usedMemText
                      ? tx`Currently using ${usedMemText}`
                      : tx("Examples: 512 MB, 4 GB, 8 GB")}
              </span>
            )}
          </div>
        </div>

        {submitError && (
          <div className={styles.submitError} role="alert">
            {submitError}
          </div>
        )}
      </form>
    </Dialog>
  );
}
