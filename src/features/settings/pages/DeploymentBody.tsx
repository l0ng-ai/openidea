/**
 * Build, Execution, Deployment › Deployment: SFTP, FTP and local servers (connection, path
 * mappings, excluded remote paths) and the transfer options. Consumed by the
 * deployment feature and `ide-remote` (automatic upload, remote delete).
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import clsx from "clsx";
import { call, commands, IpcError, isTauri, type FsConnection, type RemoteEntry } from "@/platform/ipc";
import { useTx, tx, txTemplate } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import {
  connectionSecretKey,
  deploymentConnectable,
  deploymentConnection,
  deploymentSecretKey,
  type DeploymentGroupValid,
  type DeploymentServerValid,
  type FtpConnectionValid,
} from "@/platform/remoteSettings";
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  Icon,
  IconButton,
  Input,
  Select,
  showContextMenu,
  Spinner,
  T,
  Tabs,
  type MenuItem,
} from "@/ui";
import { GlobListEditor, Row } from "../components/Form";
import { SshConfigSelect, useSshConfigs } from "../components/SshConfigSelect";
import { usePageContext, useSetting } from "../components/context";
import { deepEqual } from "../model/schema";
import {
  inheritedDeploymentDefault,
  setPageScope,
  useSettingsDialog,
  type Scope,
  type SettingsDialogState,
} from "../model/staging";
import { useSavedPassword } from "../components/savedPassword";
import {
  addMapping,
  fixDefaultServer,
  folderWithin,
  formatExcludes,
  newGroup,
  newServer,
  parseExcludes,
  pruneGroups,
  projectServers,
  sameServer,
  remoteParent,
  removeMapping,
  toggleGroupServer,
  updateMapping,
} from "./deploymentModel";
import { choosePath } from "@/platform/choosePath";
import { parseSshPort, sshTestRemedy } from "./sshConnection";
import { PageLink } from "./workflowControls";
import workflow from "./Workflow.module.css";
import styles from "./Deployment.module.css";

const errorText = (e: unknown) => txTemplate(e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------
// Connection problems: trust an unknown host key or enter the password.

function ConnectionProblem({ ssh, error, onRetry }: { ssh: string; error: unknown; onRetry: () => void }) {
  const auth = useSshConfigs().find((c) => c.id === ssh)?.auth ?? "openSsh";
  const message = errorText(error);
  const remedy = sshTestRemedy(error instanceof IpcError ? error.kind : undefined, message, auth);
  const [secret, setSecret] = useState("");
  const [save, setSave] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const run = async (step: () => Promise<unknown>) => {
    setBusy(true);
    setFailure(null);
    try {
      await step();
      onRetry();
    } catch (e) {
      setFailure(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={styles.problem}>
      <span className={styles.error}>{message}</span>
      {remedy === "trustHostKey" && (
        <span>
          <Button size="small" disabled={busy} onClick={() => void run(() => call(commands.sshTrustHost(ssh)))}>
            <T>Trust Host Key and Retry</T>
          </Button>
        </span>
      )}
      {remedy === "secret" && (
        <form
          className={styles.secretRow}
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => commands.sshSetSecret(ssh, secret, save));
          }}
        >
          <Input
            type="password"
            autoFocus
            className={workflow.medium}
            value={secret}
            aria-label="Password or passphrase"
            placeholder="Password or passphrase"
            onChange={(e) => setSecret(e.target.value)}
          />
          <Checkbox checked={save} onChange={setSave} label="Save" />
          <Button size="small" type="submit" disabled={busy || !secret}>
            <T>Connect</T>
          </Button>
        </form>
      )}
      {failure && <span className={styles.error}>{failure}</span>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Remote folder chooser (Root path › Browse…)

function RemoteFolderDialog({
  connection,
  initial,
  onChoose,
  onClose,
}: {
  connection: FsConnection;
  initial: string;
  onChoose: (path: string) => void;
  onClose: () => void;
}) {
  const [path, setPath] = useState(initial.trim() || "~");
  const [draft, setDraft] = useState(path);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; folders?: RemoteEntry[]; error?: unknown } | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const connectionKey = JSON.stringify(connection);
  const key = `${path}\n${attempt}`;
  const current = result?.key === key ? result : null;
  const folders = current ? (current.folders ?? []) : null;
  const error = current?.error ?? null;

  useEffect(() => {
    let live = true;
    call(commands.remoteList(JSON.parse(connectionKey) as FsConnection, path)).then(
      (entries) => {
        if (!live) return;
        // `~` lists the login folder: name it by the absolute path the entries report.
        const first = entries[0];
        if ((path === "~" || path === "") && first) {
          const abs = remoteParent(first.path);
          setPath(abs);
          setDraft(abs);
        }
        const dirs = entries.filter((e) => e.isDir).sort((a, b) => a.name.localeCompare(b.name));
        setResult({ key, folders: dirs });
      },
      (e: unknown) => live && setResult({ key, error: e ?? "error" }),
    );
    return () => {
      live = false;
    };
  }, [connectionKey, path, key]);

  const go = (next: string) => {
    setDraft(next);
    setPath(next);
    setSelected(null);
  };
  const reload = () => {
    setAttempt((n) => n + 1);
    setSelected(null);
  };
  const onListKey = (e: KeyboardEvent<HTMLUListElement>) => {
    if (!folders?.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const d = e.key === "ArrowDown" ? 1 : -1;
      setSelected((s) => (s === null ? 0 : Math.max(0, Math.min(folders.length - 1, s + d))));
    } else if (e.key === "Enter" && selected !== null) {
      e.preventDefault();
      go(folders[selected]!.path);
    } else if (e.key === "Backspace") {
      e.preventDefault();
      go(remoteParent(path));
    }
  };
  const chosen = selected !== null && folders?.[selected] ? folders[selected]!.path : path;

  return (
    <Dialog
      open
      title={connection.kind === "local" ? "Choose Folder" : "Choose Remote Folder"}
      onClose={onClose}
      width={520}
      buttons={[
        { label: "Cancel", role: "cancel" },
        { label: "OK", role: "default", disabled: !!error || chosen === "~", onClick: () => onChoose(chosen) },
      ]}
    >
      <div className={styles.chooser}>
        <form
          className={styles.chooserPath}
          onSubmit={(e) => {
            e.preventDefault();
            go(draft.trim() || "~");
          }}
        >
          <IconButton
            icon="arrow-up"
            size="small"
            title="Parent Folder"
            disabled={path === "/" || path === "~"}
            onClick={() => go(remoteParent(path))}
          />
          <Input mono value={draft} aria-label="Remote path" onChange={(e) => setDraft(e.target.value)} />
          <IconButton icon="refresh" size="small" title="Refresh" onClick={reload} />
        </form>
        {error ? (
          <ConnectionProblem ssh={connectionSecretKey(connection)} error={error} onRetry={reload} />
        ) : (
          <ul
            className={styles.folderList}
            role="listbox"
            aria-label={tx("Remote folders")}
            tabIndex={0}
            onKeyDown={onListKey}
          >
            {!current && (
              <li className={styles.center}>
                <Spinner /> <T>Loading…</T>
              </li>
            )}
            {folders?.length === 0 && (
              <li className={styles.center}>
                <T>No subfolders</T>
              </li>
            )}
            {folders?.map((f, i) => (
              <li
                key={f.path}
                role="option"
                aria-selected={selected === i}
                className={clsx(styles.folderRow, selected === i && styles.folderSelected)}
                onMouseDown={() => setSelected(i)}
                onDoubleClick={() => go(f.path)}
              >
                <Icon name="folder" />
                <span>{f.name}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Server editor

function TextField({
  label,
  value,
  onChange,
  placeholder,
  mono,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  mono?: boolean;
}) {
  const id = useId();
  return (
    <Row label={label} htmlFor={id}>
      <Input
        id={id}
        mono={mono}
        className={styles.wide}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </Row>
  );
}

function FtpRows({
  ftp,
  secret,
  update,
}: {
  ftp: FtpConnectionValid;
  secret: ReturnType<typeof useSavedPassword>;
  update: (patch: Partial<FtpConnectionValid>) => void;
}) {
  const hostId = useId();
  const portId = useId();
  const userId = useId();
  const passwordId = useId();
  const tx = useTx();
  // What is typed (e.g. an invalid port); the editor is keyed by server.
  const [portText, setPortText] = useState(ftp.port?.toString() ?? "");
  return (
    <>
      <Row label="Host" htmlFor={hostId}>
        <span className={styles.field}>
          <Input
            id={hostId}
            className={styles.wide}
            value={ftp.host}
            placeholder="example.com"
            onChange={(e) => update({ host: e.target.value })}
          />
          <label htmlFor={portId}>
            <T>Port:</T>
          </label>
          <Input
            id={portId}
            className={styles.port}
            inputMode="numeric"
            value={portText}
            placeholder="21"
            invalid={!!portText.trim() && parseSshPort(portText) === null}
            onChange={(e) => {
              setPortText(e.target.value);
              update({ port: parseSshPort(e.target.value) });
            }}
          />
        </span>
      </Row>
      <Row label="User name" htmlFor={userId}>
        <Input
          id={userId}
          className={styles.wide}
          value={ftp.user}
          placeholder={tx("Anonymous")}
          onChange={(e) => update({ user: e.target.value })}
        />
      </Row>
      <Row label="Password" htmlFor={passwordId}>
        <Input
          id={passwordId}
          type="password"
          autoComplete="off"
          className={styles.wide}
          value={secret.value.password}
          placeholder={secret.saved && !secret.value.password ? tx("Password already stored") : undefined}
          onChange={(e) => secret.set({ ...secret.value, password: e.target.value })}
        />
      </Row>
      <div className={styles.option}>
        <Checkbox
          checked={secret.value.save}
          onChange={(save) => secret.set({ ...secret.value, save })}
          label="Save password"
        />
      </div>
      <div className={styles.option}>
        <Checkbox checked={ftp.passive} onChange={(passive) => update({ passive })} label="Passive mode" />
      </div>
    </>
  );
}

type TestState =
  | { ssh: string; kind: "busy" }
  | { ssh: string; kind: "ok"; count: number }
  | { ssh: string; kind: "error"; error: unknown };

function ConnectionTab({
  server,
  update,
  servers,
  groups,
  updateGroupById,
  scope,
  move,
  moveWarning,
}: {
  scope: Scope;
  move?: () => void;
  moveWarning?: string[];
  server: DeploymentServerValid;
  update: (patch: Partial<DeploymentServerValid>) => void;
  servers: readonly DeploymentServerValid[];
  groups: readonly DeploymentGroupValid[];
  updateGroupById: (id: string, group: DeploymentGroupValid) => void;
}) {
  const tx = useTx();
  const [browsing, setBrowsing] = useState(false);
  const [result, setTest] = useState<TestState | null>(null);
  const connection = deploymentConnection(server);
  const ftp = server.kind === "ftp" || server.kind === "ftps";
  const secret = useSavedPassword("ftpPassword", deploymentSecretKey(server), ftp);
  // A password typed but not applied yet is what Test Connection logs in with.
  const typedPassword = (ftp && secret.value.password) || null;
  const testKey = JSON.stringify([server.kind, server.sshConfig, server.ftp, server.rootPath, typedPassword]);
  const test = result?.ssh === testKey ? result : null;
  const rootId = useId();

  const runTest = async () => {
    const ssh = testKey;
    setTest({ ssh, kind: "busy" });
    try {
      await call(commands.deployTestConnection(connection, server.rootPath.trim() || "~", typedPassword));
      setTest({ ssh, kind: "ok", count: 0 });
    } catch (e) {
      setTest({ ssh, kind: "error", error: e });
    }
  };

  return (
    <div className={styles.panel}>
      <TextField label="Name" value={server.name} onChange={(name) => update({ name })} />
      {move && (
        <>
          <div className={styles.option}>
            <Checkbox checked={scope === "project"} onChange={move} label="Visible only for this project" />
          </div>
          {moveWarning?.map((note) => (
            <div key={note} className={styles.note}>
              {note}
            </div>
          ))}
        </>
      )}
      <Row label="Type">
        <Select
          aria-label="Type"
          value={server.kind}
          options={[
            { value: "sftp", label: "SFTP" },
            { value: "ftp", label: "FTP" },
            { value: "ftps", label: "FTPS" },
            { value: "local", label: "Local or mounted folder" },
          ]}
          onChange={(kind) => update({ kind })}
        />
      </Row>
      {server.kind === "sftp" && (
        <Row label="SSH configuration">
          <SshConfigSelect value={server.sshConfig} onChange={(sshConfig) => update({ sshConfig })} />
          <PageLink page="tools.sshConfigurations">
            <T>Configure…</T>
          </PageLink>
        </Row>
      )}
      {ftp && (
        <FtpRows ftp={server.ftp} secret={secret} update={(patch) => update({ ftp: { ...server.ftp, ...patch } })} />
      )}
      <Row label="Root path" htmlFor={rootId} hint="Mappings' deployment paths are relative to this folder.">
        <span className={styles.field}>
          <Input
            id={rootId}
            mono
            className={styles.wide}
            value={server.rootPath}
            placeholder={server.kind === "local" ? tx("Folder path") : tx("Login folder")}
            onChange={(e) => update({ rootPath: e.target.value })}
          />
          <Button size="small" disabled={!deploymentConnectable(server)} onClick={() => setBrowsing(true)}>
            <T>Browse…</T>
          </Button>
        </span>
      </Row>
      <TextField
        label="Web server URL"
        value={server.webUrl}
        onChange={(webUrl) => update({ webUrl })}
        placeholder="http://example.com"
      />
      <div className={styles.testRow}>
        <Button
          size="small"
          disabled={
            (server.kind === "local" ? !server.rootPath.trim() : !deploymentConnectable(server)) ||
            test?.kind === "busy"
          }
          onClick={() => void runTest()}
        >
          <T>Test Connection</T>
        </Button>
        {test?.kind === "busy" && <Spinner />}
        {test?.kind === "ok" && (
          <span className={styles.ok}>
            <T>Connected successfully</T>
          </span>
        )}
      </div>
      {test?.kind === "error" &&
        (server.kind !== "local" ? (
          <ConnectionProblem ssh={deploymentSecretKey(server)} error={test.error} onRetry={() => void runTest()} />
        ) : (
          <span className={styles.error}>{errorText(test.error)}</span>
        ))}
      <div className={styles.groupMembers} role="group" aria-label={tx("Server groups")}>
        <div className={styles.groupTitle}>
          <T>Server groups</T>
        </div>
        {groups.length === 0 && (
          <div className={styles.note}>
            <T>No server groups. Use Add › Server Group to create one.</T>
          </div>
        )}
        {groups.map((g) => (
          <Checkbox
            key={g.id}
            checked={g.servers.includes(server.id)}
            onChange={() => updateGroupById(g.id, toggleGroupServer(g, server.id, servers))}
            label={<span className={styles.groupLabel}>{g.name || g.id}</span>}
          />
        ))}
      </div>
      {browsing && (
        <RemoteFolderDialog
          connection={connection}
          initial={server.rootPath}
          onClose={() => setBrowsing(false)}
          onChoose={(rootPath) => {
            update({ rootPath });
            setBrowsing(false);
          }}
        />
      )}
    </div>
  );
}

const isAbsolute = (p: string) => p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);

const MAPPING_COLUMNS = [
  { key: "local", title: "Local path", placeholder: "Project root" },
  { key: "deployment", title: "Deployment path", placeholder: "Root path" },
  { key: "web", title: "Web path", placeholder: "/" },
] as const;

function MappingsTab({
  server,
  update,
}: {
  server: DeploymentServerValid;
  update: (patch: Partial<DeploymentServerValid>) => void;
}) {
  const tx = useTx();
  const [selected, setSelected] = useState<number | null>(null);
  const [browsing, setBrowsing] = useState<number | null>(null);
  const projectRoot = useProject((s) => s.project?.root ?? null);
  const mappings = server.mappings;
  const remoteRoot = server.rootPath.trim().replace(/\/+$/, "");
  // Deployment paths are relative to the root path, so the remote chooser needs an absolute one.
  const canBrowseRemote = isAbsolute(remoteRoot) && deploymentConnectable(server);
  const set = (i: number, patch: Partial<(typeof mappings)[number]>) =>
    update({ mappings: updateMapping(mappings, i, patch) });
  const chooseLocal = async (i: number) => {
    if (!projectRoot) return;
    const current = mappings[i]?.local.trim() ?? "";
    const start = isAbsolute(current) ? current : current ? `${projectRoot}/${current}` : projectRoot;
    const picked = await choosePath({ directory: true, title: "Choose Folder", defaultPath: start });
    const rel = picked === null ? null : folderWithin(projectRoot, picked);
    if (rel !== null) set(i, { local: rel });
  };
  return (
    <div className={styles.panel}>
      <div className={workflow.tableBox}>
        <div className={workflow.toolbar} role="toolbar" aria-label={tx("Mappings actions")}>
          <IconButton
            icon="plus"
            title="Add"
            size="small"
            onClick={() => {
              update({ mappings: addMapping(mappings) });
              setSelected(mappings.length);
            }}
          />
          <IconButton
            icon="minus"
            title="Remove"
            size="small"
            disabled={selected === null}
            onClick={() => {
              if (selected === null) return;
              update({ mappings: removeMapping(mappings, selected) });
              setSelected(null);
            }}
          />
        </div>
        <table className={styles.mappingTable} aria-label={tx("Mappings")}>
          <thead>
            <tr>
              {MAPPING_COLUMNS.map((c) => (
                <th key={c.key}>{tx(c.title)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {mappings.length === 0 && (
              <tr>
                <td colSpan={3} className={workflow.empty}>
                  <T>No mappings: nothing is deployed</T>
                </td>
              </tr>
            )}
            {mappings.map((m, i) => (
              <tr
                // oxlint-disable-next-line react/no-array-index-key -- mapping fields are edited in place; position is the identity
                key={i}
                aria-selected={selected === i}
                className={clsx(selected === i && styles.selectedRow)}
                onFocus={() => setSelected(i)}
                onMouseDown={() => setSelected(i)}
              >
                {MAPPING_COLUMNS.map((c) => (
                  <td key={c.key}>
                    <span className={styles.cellField}>
                      <Input
                        mono
                        variant="bare"
                        className={styles.cellInput}
                        value={m[c.key]}
                        placeholder={tx(c.placeholder)}
                        aria-label={`${tx(c.title)} ${i + 1}`}
                        onChange={(e) => set(i, { [c.key]: e.target.value })}
                      />
                      {c.key === "local" && (
                        <IconButton
                          icon="folder-open"
                          size="small"
                          title="Browse…"
                          disabled={!projectRoot}
                          onClick={() => void chooseLocal(i)}
                        />
                      )}
                      {c.key === "deployment" && (
                        <IconButton
                          icon="folder-open"
                          size="small"
                          title={canBrowseRemote ? "Browse…" : "Set an absolute root path on the Connection tab first"}
                          disabled={!canBrowseRemote}
                          onClick={() => setBrowsing(i)}
                        />
                      )}
                    </span>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className={styles.note}>
        <T>
          {
            "Local paths are relative to the project root or absolute inside it (empty: the whole project); deployment paths are relative to the server's root path."
          }
        </T>
      </div>
      {browsing !== null && (
        <RemoteFolderDialog
          connection={deploymentConnection(server)}
          initial={[remoteRoot, mappings[browsing]?.deployment.trim().replace(/^\/+/, "")].filter(Boolean).join("/")}
          onClose={() => setBrowsing(null)}
          onChoose={(path) => {
            const rel = folderWithin(remoteRoot, path);
            if (rel !== null) set(browsing, { deployment: rel });
            setBrowsing(null);
          }}
        />
      )}
    </div>
  );
}

function ExcludedPathsTab({
  server,
  update,
}: {
  server: DeploymentServerValid;
  update: (patch: Partial<DeploymentServerValid>) => void;
}) {
  return (
    <div className={styles.panel}>
      <GlobListEditor
        value={server.excludedPaths}
        onChange={(excludedPaths) => update({ excludedPaths })}
        placeholder="/var/www/app/cache"
        emptyText="No excluded paths"
        itemLabel="Remote path"
        aria-label="Excluded remote paths"
      />
      <div className={styles.note}>
        <T>Remote paths that are never uploaded to, downloaded from or deleted.</T>
      </div>
    </div>
  );
}

type ServerTab = "connection" | "mappings" | "excluded";

function GroupPanel({
  group,
  servers,
  active,
  update,
}: {
  group: DeploymentGroupValid;
  servers: readonly DeploymentServerValid[];
  active: readonly DeploymentServerValid[];
  update: (patch: Partial<DeploymentGroupValid>) => void;
}) {
  const tx = useTx();
  return (
    <div className={styles.panel}>
      <TextField label="Name" value={group.name} onChange={(name) => update({ name })} />
      <div className={styles.groupMembers} role="group" aria-label={tx("Servers in group")}>
        <div className={styles.groupTitle}>
          <T>Servers in group</T>
        </div>
        {servers.length === 0 && (
          <div className={styles.note}>
            <T>No servers. Click + to add one.</T>
          </div>
        )}
        {servers.map((s) => (
          <Checkbox
            key={s.id}
            checked={group.servers.includes(s.id)}
            disabled={!active.includes(s)}
            onChange={() => update(toggleGroupServer(group, s.id, servers))}
            label={<span>{s.name || s.id}</span>}
          />
        ))}
      </div>
      <div className={styles.note}>
        <T>Upload to… on this group uploads the files to each of its servers in turn.</T>
      </div>
    </div>
  );
}

type Selection = { kind: "server" | "group"; id: string } | null;

function useDeploymentScope(scope: Scope, inheritedDefault?: string) {
  const [servers, setServers] = useSetting<DeploymentServerValid[]>("deployment.servers", scope);
  const [groups, setGroups] = useSetting<DeploymentGroupValid[]>("deployment.groups", scope);
  const [ownDefault, setDefaultServer] = useSetting<string>("deployment.defaultServer", scope);
  const defaultServer = inheritedDefault ?? ownDefault;
  const [defaultScope, setDefaultScope] = useSetting<Scope | null>("deployment.defaultScope", scope);
  const dropReferences = (id: string, rest?: DeploymentServerValid[]) => {
    if (defaultServer === id && inheritedDefault === undefined) {
      setDefaultServer("");
      if (scope === "project") setDefaultScope(null);
    }
    if (groups.some((g) => g.servers.includes(id))) {
      // Older projects can have groups but inherit their entire server list.
      setGroups(
        rest ? pruneGroups(groups, rest) : groups.map((g) => ({ ...g, servers: g.servers.filter((s) => s !== id) })),
      );
    }
  };
  const remove = (id: string) => {
    const rest = servers.filter((s) => s.id !== id);
    setServers(rest);
    dropReferences(id, rest);
  };
  return {
    scope,
    servers,
    setServers,
    groups,
    setGroups,
    defaultServer,
    setDefaultServer,
    defaultScope,
    setDefaultScope,
    remove,
    dropReferences,
  };
}

export function DeploymentServersEditor() {
  const tx = useTx();
  const { scope, pageId } = usePageContext();
  const hasProject = useProject((s) => !!s.project);
  // Older remote hosts only support the original, single-list editor.
  const legacy = useProject((s) => !!s.project && isTauri() && !("project" in (s.settings?.deployment ?? {})));
  const newProjects = useSettingsDialog((s) => s.newProjects);
  const globalLoad = useSettingsDialog((s) => s.globalLoad);
  const savedGlobal = useSettingsDialog((s) => s.globalBase.deployment);
  const savedProject = useSettingsDialog((s) => s.base.deployment);
  const global = useDeploymentScope("global");
  const inheritedDefault = useSettingsDialog(inheritedDeploymentDefault);
  const project = useDeploymentScope("project", inheritedDefault);
  const [autoUpload] = useSetting<string>("deployment.autoUpload", "project");
  const page = scope === "project" ? project : global;
  const combined = scope === "project" && !legacy;
  const list = combined ? projectServers(project.servers, global.servers, savedGlobal.servers) : page.servers;
  const groupList = combined
    ? [...project.groups, ...global.groups.filter((g) => !project.groups.some((p) => p.id === g.id))]
    : page.groups;
  const groupOwner = (group: DeploymentGroupValid) => (page.groups.includes(group) ? page : global);
  // A project group made by the old editor can use the inherited global list.
  const inherited = combined && !project.servers.length && project.defaultScope !== "project";
  const groupServers = (group: DeploymentGroupValid) =>
    inherited && groupOwner(group) === project ? list : groupOwner(group).servers;
  const [selected, setSelected] = useState<Selection>(null);
  type Draft = SettingsDialogState["staged"];
  const lastMove = useRef<{ id: string; before: Draft; after: Draft } | null>(null);
  const [tab, setTab] = useState<ServerTab>("connection");
  const currentGroup =
    (selected?.kind === "group" && groupList.find((g) => g.id === selected.id)) ||
    (!list.length ? groupList[0] : undefined);
  const current = currentGroup ? undefined : (list.find((s) => s.id === selected?.id) ?? list[0]);
  if (globalLoad === "pending") return <Spinner />;
  if (globalLoad === "failed" && !legacy) return <T>Could not load global servers. Reopen Settings to try again.</T>;
  const owner = (s: DeploymentServerValid) => (scope === "project" && project.servers.includes(s) ? project : global);
  const source = current && owner(current);
  const active = combined ? projectServers(project.servers, global.servers) : list;
  const effectiveDefault = fixDefaultServer(active, page.defaultServer, groupList);
  const setDefaultServer = (id: string) => {
    page.setDefaultServer(id);
    if (combined)
      project.setDefaultScope(
        !id || (!project.servers.length && project.groups.some((g) => g.id === id))
          ? null
          : project.servers.some((s) => s.id === id) || project.groups.some((g) => g.id === id)
            ? "project"
            : "global",
      );
  };
  const keepDefault = (moving?: string, target?: Scope) => {
    if (legacy) return;
    if (inheritedDefault !== undefined) project.setDefaultServer(inheritedDefault);
    if (!project.defaultServer) return;
    if (moving === project.defaultServer && target) {
      project.setDefaultServer(moving);
      project.setDefaultScope(target);
    } else if (
      !project.servers.length &&
      !project.defaultScope &&
      !project.groups.some((g) => g.id === project.defaultServer)
    ) {
      project.setDefaultScope("global");
    }
  };
  const selectedIsDefault = !!effectiveDefault && (current ?? currentGroup)?.id === effectiveDefault;
  const update = (patch: Partial<DeploymentServerValid>) => {
    if (source) source.setServers(source.servers.map((s) => (s === current ? { ...s, ...patch } : s)));
  };
  const move = () => {
    if (!current || !source) return;
    // Toggling back before any further edit also restores the order, default and groups.
    const before = useSettingsDialog.getState().staged;
    if (lastMove.current?.id === current.id && lastMove.current.after === before) {
      useSettingsDialog.setState({ staged: lastMove.current.before, error: null });
      lastMove.current = null;
      return;
    }
    const target = source === project ? global : project;
    // The old editor copied unchanged global entries into the project. Drop just that copy.
    const copy = target.servers.find((s) => s.id === current.id);
    const existing = copy ?? target.servers.find((s) => sameServer(s, current));
    if (existing && !deepEqual(existing, current)) {
      useSettingsDialog.setState({
        error: copy
          ? tx(
              "These servers have the same ID but different settings. Use Copy to create a new server, then move the copy.",
            )
          : target === global
            ? tx("Global settings already have a server with this name. Rename one first.")
            : tx("This project already has a server with this name. Rename one first."),
      });
      return;
    }
    if (!existing) {
      // A stale member id in the destination must not gain a new upload target.
      if (target === global || target.servers.length) target.dropReferences(current.id);
      target.setServers([...target.servers, current]);
    }
    source.remove(current.id);
    keepDefault(current.id, target.scope);
    lastMove.current = { id: current.id, before, after: useSettingsDialog.getState().staged };
    setSelected({ kind: "server", id: current.id });
    if (scope === "global") setPageScope(pageId, "project");
  };
  const updateGroup = (patch: Partial<DeploymentGroupValid>) => {
    if (!currentGroup) return;
    const layer = groupOwner(currentGroup);
    layer.setGroups(layer.groups.map((g) => (g === currentGroup ? { ...g, ...patch } : g)));
  };
  const add = (base?: DeploymentServerValid, groupId?: string) => {
    const server = newServer(list, base);
    const next = [...page.servers, server];
    page.setServers(next);
    if (combined) keepDefault();
    // Only the first server becomes the default by itself.
    if (!list.length && !effectiveDefault) {
      page.setDefaultServer(server.id);
      if (combined) project.setDefaultScope("project");
    }
    if (groupId) {
      page.setGroups(page.groups.map((g) => (g.id === groupId ? toggleGroupServer(g, server.id, next) : g)));
    }
    setSelected({ kind: "server", id: server.id });
    setTab("connection");
  };
  const updateGroupById = (id: string, group: DeploymentGroupValid) =>
    source?.setGroups(source.groups.map((g) => (g.id === id ? group : g)));
  const addGroup = () => {
    const group = newGroup(groupList);
    if (combined) keepDefault();
    page.setGroups([...page.groups, group]);
    setSelected({ kind: "group", id: group.id });
  };
  const removeTarget = (target: Selection) => {
    if (!target) return;
    if (target.kind === "group") {
      const group = groupList.find((g) => g.id === target.id);
      if (!group) return;
      const index = groupList.indexOf(group);
      const rest = groupList.filter((g) => g.id !== group.id);
      const layer = groupOwner(group);
      layer.setGroups(layer.groups.filter((g) => g !== group));
      if (layer.defaultServer === group.id) layer.setDefaultServer("");
      if (combined && inheritedDefault === undefined && project.defaultServer === group.id) setDefaultServer("");
      const next = rest[Math.min(index, rest.length - 1)] ?? null;
      setSelected(next ? { kind: "group", id: next.id } : list[0] ? { kind: "server", id: list[0].id } : null);
      return;
    }
    const server = list.find((s) => s.id === target.id);
    if (!server) return;
    const index = list.indexOf(server);
    const rest = list.filter((s) => s.id !== server.id);
    const layer = owner(server);
    layer.remove(server.id);
    if (layer === global && !legacy && !project.servers.some((s) => s.id === server.id))
      project.dropReferences(server.id);
    const next = rest[Math.min(index, rest.length - 1)] ?? null;
    setSelected(next ? { kind: "server", id: next.id } : null);
  };
  const selection: Selection = current
    ? { kind: "server", id: current.id }
    : currentGroup
      ? { kind: "group", id: currentGroup.id }
      : null;
  const isSelected = (kind: "server" | "group", id: string) => selection?.kind === kind && selection.id === id;
  const addItemsFor = (groupId?: string): MenuItem[] => [
    { label: "Server", icon: "web", run: () => add(undefined, groupId) },
    { label: "Server Group", icon: "folder", run: addGroup },
  ];
  const addItems = addItemsFor();
  // Right-click on a row works on that row (it is selected first); on the empty list it only adds.
  const rowMenu = (e: ReactMouseEvent, target: Selection) => {
    e.preventDefault();
    e.stopPropagation();
    setSelected(target);
    const server = target?.kind === "server" ? list.find((s) => s.id === target.id) : undefined;
    const defaultItem = (id: string): MenuItem =>
      id === effectiveDefault
        ? { label: "Stop Using as Default", run: () => setDefaultServer("") }
        : { label: "Use as Default", icon: "check", run: () => setDefaultServer(id) };
    showContextMenu(e, [
      {
        label: "Add",
        icon: "plus",
        submenu:
          target?.kind === "group" && page.groups.some((g) => g.id === target.id) ? addItemsFor(target.id) : addItems,
      },
      ...(server
        ? [{ label: "Duplicate", icon: "copy", run: () => add(server) } as MenuItem, defaultItem(server.id)]
        : []),
      ...(target?.kind === "group" ? [defaultItem(target.id)] : []),
      { kind: "separator" },
      { label: "Remove", icon: "minus", run: () => removeTarget(target) },
    ]);
  };

  const original = savedProject.servers.some((s) => s.id === current?.id) ? savedProject : savedGlobal;
  const grouped =
    current && [original, source].some((layer) => layer?.groups.some((group) => group.servers.includes(current.id)));
  const groupChanges =
    combined &&
    project.defaultScope !== "project" &&
    !!savedProject.servers.length !== !!project.servers.length &&
    project.groups.some(
      (g) => g.id === project.defaultServer && g.servers.some((id) => global.servers.some((s) => s.id === id)),
    );
  const groupWarning =
    groupChanges &&
    (inherited
      ? tx("The last project server is gone. The default group will upload to its global servers again.")
      : tx("This project now has its own server, so its default group no longer uploads to global servers."));
  const moveWarning = [
    grouped && tx("Moving this server removes it from its current server groups."),
    groupWarning,
    combined &&
      page.defaultServer &&
      !effectiveDefault &&
      (autoUpload === "never"
        ? tx("The project server hides the global default.")
        : tx("The project server hides the global default. Automatic upload will stop.")),
    original === savedProject &&
      source === global &&
      !project.servers.some((s) => s.id === current?.id) &&
      tx(
        "Making this server global removes it from the project file. Teammates who share that file through Git will lose this server.",
      ),
    current &&
      original === savedGlobal &&
      savedGlobal.defaultServer === current.id &&
      tx("Making this server project-only removes it as the global default for other projects."),
  ].filter((note): note is string => !!note);

  return (
    <div className={styles.layout}>
      <div className={workflow.tableBox}>
        <div className={workflow.toolbar} role="toolbar" aria-label={tx("Deployment servers actions")}>
          <IconButton
            icon="plus"
            title="Add"
            size="small"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              showContextMenu({ x: r.left, y: r.bottom }, addItems);
            }}
          />
          <IconButton
            icon="minus"
            title="Remove"
            size="small"
            disabled={!current && !currentGroup}
            onClick={() => removeTarget(selection)}
          />
          <IconButton
            icon="copy"
            title="Copy"
            size="small"
            disabled={!current}
            onClick={() => current && add(current)}
          />
          <IconButton
            icon="check"
            title={selectedIsDefault ? "Stop Using as Default" : "Use as Default"}
            size="small"
            disabled={!current && !currentGroup}
            onClick={() => {
              const id = (current ?? currentGroup)?.id;
              if (id) setDefaultServer(selectedIsDefault ? "" : id);
            }}
          />
        </div>
        <div
          className={styles.serverList}
          role="listbox"
          aria-label={tx("Deployment servers")}
          onContextMenu={(e) => {
            e.preventDefault();
            showContextMenu(e, [{ label: "Add", icon: "plus", submenu: addItems }]);
          }}
        >
          {list.length === 0 && groupList.length === 0 && (
            <div className={styles.empty}>
              <T>No servers. Click + to add one.</T>
            </div>
          )}
          {groupList.map((g) => (
            <div
              key={g.id}
              role="option"
              aria-selected={isSelected("group", g.id)}
              className={clsx(styles.serverRow, isSelected("group", g.id) && styles.serverSelected)}
              onMouseDown={() => setSelected({ kind: "group", id: g.id })}
              onContextMenu={(e) => rowMenu(e, { kind: "group", id: g.id })}
            >
              <Icon name="folder" />
              <span className={clsx(styles.serverName, g.id === effectiveDefault && styles.default)}>
                {g.name || g.id}
              </span>
              {combined && groupOwner(g) === project && <Badge>{tx("Project")}</Badge>}
              <Badge>{groupServers(g).filter((s) => g.servers.includes(s.id) && active.includes(s)).length}</Badge>
              {g.id === effectiveDefault && <Badge tone="accent">{tx("default")}</Badge>}
            </div>
          ))}
          {list.map((s) => (
            <div
              key={s.id}
              role="option"
              aria-selected={isSelected("server", s.id)}
              className={clsx(styles.serverRow, isSelected("server", s.id) && styles.serverSelected)}
              onMouseDown={() => setSelected({ kind: "server", id: s.id })}
              onContextMenu={(e) => rowMenu(e, { kind: "server", id: s.id })}
            >
              <Icon name="web" />
              <span
                title={s.name || s.id}
                className={clsx(styles.serverName, s.id === effectiveDefault && styles.default)}
              >
                {s.name || s.id}
              </span>
              {!legacy && owner(s) === project && <Badge>{tx("Project")}</Badge>}
              {s.id === effectiveDefault && <Badge tone="accent">{tx("default")}</Badge>}
            </div>
          ))}
        </div>
      </div>
      {currentGroup ? (
        <div className={styles.detail}>
          <GroupPanel
            key={currentGroup.id}
            group={currentGroup}
            servers={groupServers(currentGroup)}
            active={active}
            update={updateGroup}
          />
          {groupWarning && <div className={styles.note}>{groupWarning}</div>}
        </div>
      ) : current ? (
        <div className={styles.detail}>
          <Tabs
            variant="compact"
            aria-label="Server settings"
            activeId={tab}
            onSelect={(id) => setTab(id as ServerTab)}
            items={[
              { id: "connection", label: tx("Connection") },
              { id: "mappings", label: tx("Mappings") },
              { id: "excluded", label: tx("Excluded Paths") },
            ]}
          />
          {tab === "connection" && (
            <ConnectionTab
              key={current.id}
              server={current}
              scope={owner(current).scope}
              move={!legacy && (scope === "project" || (hasProject && !newProjects)) ? move : undefined}
              moveWarning={moveWarning}
              update={update}
              servers={source!.servers}
              groups={source!.groups}
              updateGroupById={updateGroupById}
            />
          )}
          {tab === "mappings" && <MappingsTab key={current.id} server={current} update={update} />}
          {tab === "excluded" && <ExcludedPathsTab server={current} update={update} />}
        </div>
      ) : (
        <div className={styles.note}>
          <T>Add an SFTP server to upload, download and synchronize project files.</T>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Options

export function ExcludeNamesRow() {
  const [names, setNames] = useSetting<string[]>("deployment.exclude");
  const [draft, setDraft] = useState<string | null>(null);
  const id = useId();
  return (
    <Row
      label="Exclude items by name"
      htmlFor={id}
      hint="Names or wildcards separated by “;”, e.g. .git;*.pyc. Matching files and folders are never transferred."
    >
      <Input
        id={id}
        mono
        className={workflow.wide}
        value={draft ?? formatExcludes(names ?? [])}
        onChange={(e) => {
          setDraft(e.target.value);
          setNames(parseExcludes(e.target.value));
        }}
        onBlur={() => setDraft(null)}
      />
    </Row>
  );
}
