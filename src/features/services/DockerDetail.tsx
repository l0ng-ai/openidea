/** What the Services view shows for the selected Docker item. */
import { writeClipboardText } from "@/platform/clipboard";
import { copySelectionOnKeyDown } from "@/ui/selectableText";
import { useEffect, useState } from "react";
import clsx from "clsx";
import { Channel } from "@tauri-apps/api/core";
import type { DockerAvailability, DockerContainer, DockerLogLine, DockerObject, DockerRegistry } from "@/platform/ipc";
import { tx, useTx, useTxTemplate } from "@/platform/i18n";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { Button, EmptyState, IconButton, Spinner, Tabs, T } from "@/ui";
import { LogPane } from "@/ui/LogPane";
import { type ServiceTreeItem } from "@/workbench/contributions";
import { openRegistryDialog } from "./dialogs";
import { isRunning, parseTreeKey, registryKey } from "./model";
import {
  ComposeProjectDashboard,
  ContainerDashboard,
  ContainerProcessesView,
  ImageDashboard,
  ImageLayersView,
  NetworkDashboard,
  VolumeDashboard,
} from "./dashboard";
import type { DockerEndpoint } from "@/platform/ipc";
import { sshLabel } from "@/platform/remoteSettings";
import { workflowSettings } from "@/platform/workflowSettings";
import { connectionOf, resolveTarget, testLogin } from "./docker";
import { openContainerLogInEditor } from "./logEditor";
import {
  connectConnection,
  connectionState,
  endpointOf,
  errorMessage,
  machineOff,
  podmanOf,
  refresh,
  startMachine,
  useServices,
  type DetailTab,
} from "./store";
import styles from "./Services.module.css";

function endpointText(ep: DockerEndpoint): string {
  switch (ep.kind) {
    case "default":
      return "Docker CLI default";
    case "socket":
      return ep.path;
    case "tcp":
      return ep.tlsCertDir ? `${ep.host} (TLS)` : ep.host;
    case "context":
      return `context ${ep.name}`;
    case "ssh": {
      const config = workflowSettings().ssh.configs.find((c) => c.id === ep.config);
      return `SSH ${config ? sshLabel(config) : ep.config}`;
    }
  }
}

/** Status instead of the tree when docker cannot be used. */
function Unavailable({ availability, conn }: { availability: DockerAvailability; conn: string }) {
  const txTemplate = useTxTemplate();
  const machine = availability.kind === "unusable" ? machineOff(availability.message) : undefined;
  if (machine) {
    const podman = podmanOf(conn);
    return (
      <EmptyState
        title={machine.text}
        actions={
          !machine.starting &&
          podman && (
            <Button onClick={() => startMachine(podman, machine.name)}>
              <T>Start</T>
            </Button>
          )
        }
      />
    );
  }
  if (availability.kind === "notInstalled")
    return (
      <EmptyState title="Docker or Podman not found">
        <T>Install Docker or Podman and make sure its command is on PATH.</T>
      </EmptyState>
    );
  if (availability.kind === "unusable")
    return (
      <EmptyState
        title="The container engine cannot be used"
        actions={<IconButton icon="refresh" title="Retry" onClick={() => void refresh(conn)} />}
      >
        {txTemplate(availability.message)}
      </EmptyState>
    );
  if (availability.kind === "daemonDown")
    return (
      <EmptyState
        title="Docker is not running"
        actions={<IconButton icon="refresh" title="Retry" onClick={() => void refresh(conn)} />}
      >
        <div>{availability.message}</div>
        <div className={styles.hint}>
          {availability.context
            ? tx`Start Docker (context '${availability.context}'); this view connects automatically.`
            : tx`Start Docker; this view connects automatically.`}
        </div>
      </EmptyState>
    );
  return null;
}

/** Follows a container's log while shown. */
function LogView({ conn, container, running }: { conn: string; container: DockerContainer; running: boolean }) {
  const tx = useTx();
  const id = container.id;
  return (
    <div className={styles.detailBody}>
      <LogPane
        sourceKey={`${conn}:${id}:${running}`}
        live={running}
        searchable
        toggles={[{ id: "timestamps", label: "Timestamps" }]}
        actions={
          <IconButton
            icon="edit-source"
            size="small"
            title="Open Log in Editor"
            onClick={() => openContainerLogInEditor(conn, container)}
          />
        }
        ariaLabel={tx("Container log")}
        start={(onLine, onError, on) => {
          const request = nextRequestId();
          const channel = new Channel<DockerLogLine[]>();
          channel.onmessage = (lines) => lines.forEach(onLine);
          call(commands.dockerLogs(request, endpointOf(conn), id, 1000, running, on.has("timestamps"), channel)).catch(
            (e) => {
              if (!isCancelled(e)) onError(errorMessage(e));
            },
          );
          return () => void commands.cancelRequest(request);
        }}
      />
    </div>
  );
}

function useObjectInspect(conn: string, object: DockerObject | null, id: string | null) {
  const [state, setState] = useState<{ key: string; text: string | null; error: string | null }>({
    key: "",
    text: null,
    error: null,
  });
  const currentKey = object && id ? `${conn}:${object}:${id}` : "";
  useEffect(() => {
    if (!object || !id) return;
    const reqKey = `${conn}:${object}:${id}`;
    let alive = true;
    call(commands.dockerInspect(endpointOf(conn), object, id))
      .then((t) => alive && setState({ key: reqKey, text: t, error: null }))
      .catch((e) => alive && setState({ key: reqKey, text: null, error: errorMessage(e) }));
    return () => {
      alive = false;
    };
  }, [conn, object, id]);
  return state.key === currentKey ? { text: state.text, error: state.error } : { text: null, error: null };
}

function InspectView({ text, error }: { text: string | null; error: string | null }) {
  const tx = useTx();
  return (
    <div className={styles.detailBody}>
      <div className={styles.subToolbar}>
        <span className={styles.subToolbarTitle}>
          <T>Inspect JSON</T>
        </span>
        <IconButton
          icon="copy"
          size="small"
          title="Copy"
          disabled={!text}
          onClick={() => text && void writeClipboardText(text)}
        />
      </div>
      <pre
        tabIndex={0}
        onKeyDown={copySelectionOnKeyDown}
        className={clsx(styles.log, styles.json)}
        aria-label={tx("Inspect")}
      >
        {error ?? text ?? tx("Loading…")}
      </pre>
    </div>
  );
}

function RegistryDetail({ registry }: { registry: DockerRegistry }) {
  return (
    <div className={styles.detailPane}>
      <dl className={styles.facts}>
        <dt>
          <T>Name</T>
        </dt>
        <dd>{registry.name}</dd>
        <dt>
          <T>Address</T>
        </dt>
        <dd>{registry.address}</dd>
        <dt>
          <T>Username</T>
        </dt>
        <dd>{registry.username || "—"}</dd>
      </dl>
      <div className={styles.detailActions}>
        <Button onClick={() => openRegistryDialog(registry)}>Edit…</Button>
        <Button onClick={() => void testLogin(registry)}>Test Login</Button>
      </div>
    </div>
  );
}

export function DockerDetail({ item }: { item: ServiceTreeItem }) {
  const txTemplate = useTxTemplate();
  const tab = useServices((s) => s.detailTab);
  const settings = useServices((s) => s.settings);
  const parsed = parseTreeKey(item.key);
  const state = useServices((s) => (parsed ? connectionState(parsed.conn, s) : null));
  const target = resolveTarget(item.key);
  const registry = settings?.registries.find((r) => registryKey(r.id) === item.key);
  const node = target?.node ?? null;
  const object: DockerObject | null =
    node && (node.kind === "container" || node.kind === "image" || node.kind === "volume" || node.kind === "network")
      ? node.kind
      : null;
  const objectId =
    node?.kind === "container"
      ? node.container.id
      : node?.kind === "image"
        ? node.image.id
        : node?.kind === "volume"
          ? node.volume.name
          : node?.kind === "network"
            ? node.network.id
            : null;
  const inspect = useObjectInspect(parsed?.conn ?? "default", object, objectId);

  if (registry) return <RegistryDetail registry={registry} />;
  if (!target || !parsed || !state || !node) return <EmptyState title="Select service to view details" />;
  const conn = connectionOf(parsed.conn);
  const snapshot = state.snapshot;
  if (state.disconnected)
    return (
      <EmptyState
        title="Disconnected"
        actions={<Button onClick={() => void connectConnection(parsed.conn)}>Connect</Button>}
      />
    );
  if (!snapshot)
    return (
      <div className={styles.loading}>
        {state.error ?? (
          <>
            <Spinner size={14} /> <T>Connecting to Docker…</T>
          </>
        )}
      </div>
    );
  if (snapshot.availability.kind !== "ready")
    return <Unavailable availability={snapshot.availability} conn={parsed.conn} />;
  if (node.kind === "compose") {
    return (
      <div className={styles.detailPane}>
        <ComposeProjectDashboard
          conn={parsed.conn}
          project={node.project}
          containers={node.containers}
          snapshot={snapshot}
        />
      </div>
    );
  }
  if (node.kind === "docker" || node.kind === "group") {
    const a = snapshot.availability;
    return (
      <div className={styles.detailPane}>
        {snapshot.errors.length > 0 && (
          <div className={clsx(styles.banner, styles.warning)}>
            <span className={styles.bannerText}>{snapshot.errors.join("; ")}</span>
          </div>
        )}
        <EmptyState title={conn?.name ?? "Docker"}>
          <div>
            {a.clientVersion
              ? txTemplate(`Engine ${a.serverVersion} · CLI ${a.clientVersion}`)
              : txTemplate(`Engine ${a.serverVersion}`)}
            {a.context ? txTemplate(` · context ${a.context}`) : ""}
          </div>
          {conn && <div className={styles.hint}>{endpointText(conn.endpoint)}</div>}
          <div className={styles.hint}>
            <T>Select a container, image, volume or network.</T>
          </div>
        </EmptyState>
      </div>
    );
  }

  const tabItems: Array<{ id: DetailTab; label: string }> =
    node.kind === "container"
      ? [
          { id: "dashboard", label: "Dashboard" },
          { id: "log", label: "Log" },
          { id: "processes", label: "Processes" },
          { id: "inspect", label: "Inspect" },
        ]
      : node.kind === "image"
        ? [
            { id: "dashboard", label: "Dashboard" },
            { id: "layers", label: "Layers" },
            { id: "inspect", label: "Inspect" },
          ]
        : [
            { id: "dashboard", label: "Dashboard" },
            { id: "inspect", label: "Inspect" },
          ];

  const activeId: DetailTab = tabItems.some((t) => t.id === tab) ? tab : "dashboard";
  const id = objectId!;

  return (
    <div className={styles.detailPane}>
      <Tabs
        variant="compact"
        activeId={activeId}
        onSelect={(t) => useServices.setState({ detailTab: t as DetailTab })}
        aria-label="Details"
        items={tabItems}
      />
      {activeId === "log" && node.kind === "container" ? (
        <LogView key={id} conn={parsed.conn} container={node.container} running={isRunning(node.container)} />
      ) : activeId === "processes" && node.kind === "container" ? (
        <ContainerProcessesView key={id} conn={parsed.conn} id={id} running={isRunning(node.container)} />
      ) : activeId === "layers" && node.kind === "image" ? (
        <ImageLayersView key={id} conn={parsed.conn} id={id} />
      ) : activeId === "inspect" ? (
        <InspectView key={id} text={inspect.text} error={inspect.error} />
      ) : node.kind === "container" ? (
        <ContainerDashboard
          key={id}
          conn={parsed.conn}
          container={node.container}
          snapshot={snapshot}
          inspectText={inspect.text}
        />
      ) : node.kind === "image" ? (
        <ImageDashboard key={id} conn={parsed.conn} image={node.image} snapshot={snapshot} inspectText={inspect.text} />
      ) : node.kind === "volume" ? (
        <VolumeDashboard key={id} conn={parsed.conn} volume={node.volume} snapshot={snapshot} />
      ) : (
        <NetworkDashboard
          key={id}
          conn={parsed.conn}
          network={node.network}
          snapshot={snapshot}
          inspectText={inspect.text}
        />
      )}
    </div>
  );
}
