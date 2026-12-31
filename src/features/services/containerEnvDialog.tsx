/** Edit a container's environment, preview the effect, and rebuild it safely. */
import { Channel } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DockerContainer, RunConfig } from "@/platform/ipc";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { tx, useTx, useTxTemplate } from "@/platform/i18n";
import { Button, Dialog, IconButton, Input, Spinner, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import {
  displayEnvValue,
  entriesFromPairs,
  environmentChanges,
  isSensitiveEnvKey,
  mergeRunConfigEnvironment,
  validateEnvironment,
  wireEnvironment,
  type EnvEntry,
} from "./containerEnv";
import { openServicesDialog } from "./dialogStack";
import { isDevContainer, treeKey } from "./model";
import { showDetail } from "./ops";
import { startedContainer } from "./runTypes";
import { connectionState, endpointOf, errorMessage, loadSettings, refresh } from "./store";
import { useServicesTree } from "./tree";
import styles from "./Services.module.css";

interface InspectSummary {
  env: EnvEntry[];
  image: string;
  command: string;
  running: boolean;
  composeService: string | null;
}

interface EditableEnvEntry extends EnvEntry {
  id: number;
}

function withRowIds(entries: readonly EnvEntry[], allocate: () => number): EditableEnvEntry[] {
  return entries.map((entry) => ({ ...entry, id: allocate() }));
}

function summarizeInspect(raw: string, container: DockerContainer): InspectSummary {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const obj = (Array.isArray(parsed) ? parsed[0] : parsed) as Record<string, unknown>;
    const config = (obj?.Config as Record<string, unknown> | undefined) ?? {};
    const state = (obj?.State as Record<string, unknown> | undefined) ?? {};
    const labels = (config.Labels as Record<string, unknown> | undefined) ?? {};
    const env = Array.isArray(config.Env)
      ? entriesFromPairs(
          config.Env.filter((item): item is string => typeof item === "string").map((item) => {
            const eq = item.indexOf("=");
            return eq >= 0 ? [item.slice(0, eq), item.slice(eq + 1)] : [item, ""];
          }),
        )
      : [];
    const entrypoint = Array.isArray(config.Entrypoint)
      ? config.Entrypoint.filter((item): item is string => typeof item === "string")
      : [];
    const cmd = Array.isArray(config.Cmd) ? config.Cmd.filter((item): item is string => typeof item === "string") : [];
    return {
      env,
      image: typeof config.Image === "string" ? config.Image : container.image,
      command: [...entrypoint, ...cmd].join(" "),
      running: state.Running === true && state.Restarting !== true,
      composeService:
        container.composeService ??
        (typeof labels["com.docker.compose.service"] === "string"
          ? (labels["com.docker.compose.service"] as string)
          : null),
    };
  } catch {
    return { env: [], image: container.image, command: container.command, running: false, composeService: null };
  }
}

function selectRebuiltContainer(conn: string, container: DockerContainer): void {
  const key = treeKey(conn, { kind: "container", key: `container:${container.id}`, container });
  const parent = container.composeProject
    ? treeKey(conn, {
        kind: "compose",
        key: `compose:${container.composeProject}`,
        project: container.composeProject,
        containers: [container],
      })
    : isDevContainer(container)
      ? `docker:${conn}:group:devContainers`
      : `docker:${conn}:group:containers`;
  useServicesTree.setState((s) => ({
    selectedKey: key,
    selectedKeys: new Set([key]),
    expanded: new Set([...s.expanded, `docker:${conn}`, parent]),
  }));
}

export function openContainerEnvEditor(
  conn: string,
  container: DockerContainer,
  options: { runConfigEnv?: string } = {},
): void {
  openServicesDialog((close) => (
    <ContainerEnvDialog conn={conn} container={container} runConfigEnv={options.runConfigEnv} onDone={close} />
  ));
}

/** Applies a Dockerfile / Docker Image configuration's environment to its existing container. */
export async function applyRunConfigEnvironment(config: RunConfig): Promise<void> {
  const started = startedContainer(config);
  if (!started) {
    notifications().notify({
      group: "run",
      level: "warning",
      title: tx("Container not found"),
      body: tx("This configuration does not start a detached container."),
    });
    return;
  }
  await loadSettings();
  await refresh(started.conn).catch(() => undefined);
  const container = connectionState(started.conn).snapshot?.containers.find((c) => c.name === started.name);
  if (!container) {
    notifications().notify({
      group: "run",
      level: "warning",
      title: tx("Container not found"),
      body: tx("Run the configuration once to create the container, then apply its environment."),
    });
    return;
  }
  openContainerEnvEditor(started.conn, container, { runConfigEnv: config.params?.containerEnv });
}

function ContainerEnvDialog({
  conn,
  container,
  runConfigEnv,
  onDone,
}: {
  conn: string;
  container: DockerContainer;
  runConfigEnv?: string;
  onDone: () => void;
}) {
  const tx = useTx();
  const txTemplate = useTxTemplate();
  const [step, setStep] = useState<"edit" | "preview">("edit");
  const [original, setOriginal] = useState<EnvEntry[]>([]);
  const [rows, setRows] = useState<EditableEnvEntry[]>([]);
  const [summary, setSummary] = useState<InspectSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState("");
  const alive = useRef(true);
  const nextRowId = useRef(0);

  useEffect(() => {
    alive.current = true;
    call(commands.dockerInspect(endpointOf(conn), "container", container.id))
      .then((raw) => {
        if (!alive.current) return;
        const next = summarizeInspect(raw, container);
        const base = next.env;
        const edited = runConfigEnv === undefined ? base : mergeRunConfigEnvironment(base, runConfigEnv);
        setSummary(next);
        setOriginal(base);
        setRows(withRowIds(edited, () => ++nextRowId.current));
      })
      .catch((e) => {
        if (alive.current) setError(errorMessage(e));
      })
      .finally(() => {
        if (alive.current) setLoading(false);
      });
    return () => {
      alive.current = false;
    };
  }, [conn, container, runConfigEnv]);

  const validationError = useMemo(() => validateEnvironment(rows), [rows]);
  const changes = useMemo(() => environmentChanges(original, rows), [original, rows]);
  const canPreview = !loading && !validationError && changes.length > 0;

  const close = () => {
    if (!busy) onDone();
  };

  const rebuild = async () => {
    if (busy || changes.length === 0 || validationError) return;
    setBusy(true);
    setError(null);
    setProgress("");
    const request = nextRequestId();
    const out = new Channel<string>();
    out.onmessage = (line) => alive.current && setProgress(line);
    try {
      const newId = await call(
        commands.dockerRecreateContainer(request, endpointOf(conn), container.id, wireEnvironment(rows), out),
      );
      await refresh(conn).catch(() => undefined);
      const rebuilt = connectionState(conn).snapshot?.containers.find((c) => c.id === newId);
      if (rebuilt) {
        selectRebuiltContainer(conn, rebuilt);
        showDetail("dashboard");
      }
      if (alive.current) onDone();
    } catch (e) {
      if (alive.current) {
        setError(errorMessage(e));
        setProgress("");
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const editRows = (next: EditableEnvEntry[]) => {
    setRows(next);
    setError(null);
  };

  const buttons =
    step === "edit"
      ? [
          {
            label: "Preview Changes",
            role: "default" as const,
            disabled: !canPreview,
            onClick: () => canPreview && setStep("preview"),
          },
          { label: "Cancel", role: "cancel" as const, disabled: busy },
        ]
      : [
          {
            label: "Rebuild Container",
            role: "default" as const,
            disabled: busy || !!validationError || changes.length === 0,
            onClick: () => void rebuild(),
          },
          { label: "Back", role: "extra" as const, disabled: busy, onClick: () => setStep("edit") },
          { label: "Cancel", role: "cancel" as const, disabled: busy },
        ];

  return (
    <Dialog
      open
      title={step === "edit" ? "Edit Environment Variables" : "Rebuild Container"}
      onClose={close}
      width={640}
      buttons={buttons}
      primaryEnter={step === "edit"}
    >
      <div className={styles.envDialog}>
        {loading ? (
          <div className={styles.loading}>
            <Spinner size={14} /> <T>Loading…</T>
          </div>
        ) : step === "edit" ? (
          <>
            <div className={styles.envNotice}>
              <T>Sensitive values are hidden by default. Changes take effect only after you confirm the rebuild.</T>
            </div>
            <div className={styles.envGrid} role="table" aria-label={tx("Environment Variables")}>
              <div className={clsxEnv("envGridRow", "envGridHeader")} role="row">
                <span role="columnheader">
                  <T>Name</T>
                </span>
                <span role="columnheader">
                  <T>Value</T>
                </span>
                <span />
              </div>
              {rows.map((row, index) => (
                <div className={styles.envGridRow} role="row" key={row.id}>
                  <span role="cell">
                    <Input
                      mono
                      aria-label={txTemplate(`Variable name ${index + 1}`)}
                      placeholder="NAME"
                      value={row.key}
                      invalid={!row.key.trim() || /[=\r\n\0]/.test(row.key)}
                      onChange={(e) => {
                        const next = [...rows];
                        next[index] = { ...row, key: e.target.value };
                        editRows(next);
                      }}
                    />
                  </span>
                  <span role="cell">
                    <Input
                      mono
                      type={isSensitiveEnvKey(row.key) ? "password" : "text"}
                      aria-label={txTemplate(`Variable value ${index + 1}`)}
                      placeholder="Value"
                      value={row.value}
                      onChange={(e) => {
                        const next = [...rows];
                        next[index] = { ...row, value: e.target.value };
                        editRows(next);
                      }}
                    />
                  </span>
                  <IconButton
                    icon="trash"
                    size="small"
                    tone="danger"
                    title={txTemplate(`Remove variable ${row.key || "—"}`)}
                    disabled={busy}
                    onClick={() => editRows(rows.filter((_, i) => i !== index))}
                  />
                </div>
              ))}
            </div>
            <div className={styles.envToolbar}>
              <Button
                size="small"
                icon="plus"
                disabled={busy}
                onClick={() => editRows([...rows, { id: ++nextRowId.current, key: "", value: "" }])}
              >
                Add Variable
              </Button>
            </div>
            {validationError && (
              <div className={styles.stderr} role="alert">
                {tx(validationError)}
              </div>
            )}
          </>
        ) : (
          <>
            <div className={styles.envWarning}>
              {summary?.running ? (
                <T>
                  Rebuilding this container temporarily interrupts it. The replacement starts before the old container
                  is removed; if startup fails, the old container is kept or restored.
                </T>
              ) : (
                <T>
                  The rebuilt container will be started. Its mounts, ports, networks, restart policy, resources, and
                  labels will be preserved.
                </T>
              )}
            </div>
            {summary?.composeService && (
              <div className={styles.envNotice}>
                {txTemplate(
                  `Only the '${summary.composeService}' Compose service will be recreated using a temporary override file. Your Compose files will not be modified.`,
                )}
              </div>
            )}
            <dl className={styles.envSummary}>
              <dt>
                <T>Image</T>
              </dt>
              <dd className={styles.mono}>{summary?.image || container.image}</dd>
              <dt>
                <T>Command</T>
              </dt>
              <dd className={styles.mono}>{summary?.command || container.command || "—"}</dd>
              <dt>
                <T>Preserved configuration</T>
              </dt>
              <dd>
                <T>Mounts, ports, networks, restart policy, resources, and labels</T>
              </dd>
            </dl>
            <div className={styles.envChanges} role="table" aria-label={tx("Environment changes")}>
              <div className={clsxEnv("envChangeRow", "envGridHeader")} role="row">
                <span role="columnheader">
                  <T>Change</T>
                </span>
                <span role="columnheader">
                  <T>Name</T>
                </span>
                <span role="columnheader">
                  <T>Old value</T>
                </span>
                <span role="columnheader">
                  <T>New value</T>
                </span>
              </div>
              {changes.map((change) => (
                <div className={styles.envChangeRow} role="row" key={change.key}>
                  <span className={styles.badgeMuted} role="cell">
                    <T>{change.kind === "added" ? "Added" : change.kind === "removed" ? "Removed" : "Changed"}</T>
                  </span>
                  <span className={clsxEnv("mono", "envKeyCell")} role="cell" title={change.key}>
                    {change.key}
                  </span>
                  <span className={styles.mono} role="cell">
                    {change.oldValue === undefined ? "—" : displayEnvValue(change.key, change.oldValue)}
                  </span>
                  <span className={styles.mono} role="cell">
                    {change.newValue === undefined ? "—" : displayEnvValue(change.key, change.newValue)}
                  </span>
                </div>
              ))}
            </div>
          </>
        )}
        {progress && (
          <div className={styles.envProgress} aria-live="polite">
            {progress}
          </div>
        )}
        {error && (
          <div className={styles.envError} role="alert">
            {error}
          </div>
        )}
      </div>
    </Dialog>
  );
}

function clsxEnv(...names: string[]): string {
  return names
    .map((name) => styles[name])
    .filter(Boolean)
    .join(" ");
}
