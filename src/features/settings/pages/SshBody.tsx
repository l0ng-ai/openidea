/**
 * Tools › SSH Configurations: the app-wide SSH hosts used by data source tunnels,
 * deployment servers, run targets and Tools › Start SSH Session. A remote window lists this
 * computer's and the host's, each saved, tested and given its passwords on its own machine.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { IpcError, isTauri } from "@/platform/ipc";
import { useTx } from "@/platform/i18n";
import { useRemote } from "@/platform/remote";
import {
  DEFAULT_SSH_CONFIG,
  newRemoteId,
  sshLabel,
  sshProxySecretKey,
  type SshAuthValid,
  type SshConfigValid,
  type SshProxyKindValid,
  type SshProxyValid,
} from "@/platform/remoteSettings";
import { PROXY_DEFAULT_PORT } from "@/platform/proxySettings";
import { Button, Checkbox, Dialog, IconButton, Input, type SelectOption, showContextMenu, T } from "@/ui";
import { Row, Section, Select } from "../components/Form";
import { useSetting } from "../components/context";
import { useSavedPassword } from "../components/savedPassword";
import { SshFolderDialog } from "../components/SshFolderDialog";
import {
  DESKTOP_MACHINE,
  PROJECT_MACHINE,
  SshMachineContext,
  useSshMachine,
  type SshMachine,
} from "../model/sshMachine";
import { baseFor, stageKey, stageSshSecret, useSettingsDialog } from "../model/staging";
import { parseSshPort, sshTestRemedy, type SshTestRemedy } from "./sshConnection";
import {
  existingSshConfig,
  loadSshConfigHosts,
  sshConfigFromHost,
  sshConfigHostDetail,
  updatedSshConfig,
  type SshConfigHost,
} from "@/platform/sshConfigHosts";
import styles from "./Workflow.module.css";

const AUTH: Array<SelectOption<SshAuthValid>> = [
  { value: "password", label: "Password" },
  { value: "keyPair", label: "Key pair (OpenSSH or PuTTY)" },
  { value: "openSsh", label: "OpenSSH config and authentication agent" },
];

const PROXY_KINDS: Array<SelectOption<SshProxyKindValid>> = [
  { value: "none", label: "No proxy" },
  { value: "http", label: "HTTP" },
  { value: "socks", label: "SOCKS5" },
];

type TestState =
  | { status: "idle" }
  | { status: "running" }
  | { status: "ok"; text: string }
  | { status: "failed"; text: string; remedy: SshTestRemedy };

function Field({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  const id = useId();
  const tx = useTx();
  return (
    <Row label={label} htmlFor={id} className={styles.alignedRow}>
      <Input
        id={id}
        className={styles.wide}
        value={value}
        placeholder={placeholder && tx(placeholder)}
        onChange={(e) => onChange(e.target.value)}
      />
    </Row>
  );
}

function HostRow({
  label,
  placeholder,
  defaultPort,
  value,
  update,
}: {
  label: string;
  placeholder: string;
  defaultPort: string;
  value: { host: string; port: number | null };
  update: (p: { host: string } | { port: number | null }) => void;
}) {
  const hostId = useId();
  const portId = useId();
  const tx = useTx();
  // What is typed (e.g. an invalid port); the form is keyed by configuration.
  const [portText, setPortText] = useState(value.port?.toString() ?? "");
  return (
    <Row label={label} htmlFor={hostId} className={styles.alignedRow}>
      <span className={styles.inlineRow}>
        <Input
          id={hostId}
          className={styles.medium}
          value={value.host}
          placeholder={tx(placeholder)}
          onChange={(e) => update({ host: e.target.value })}
        />
        <label htmlFor={portId}>
          <T>Port:</T>
        </label>
        <Input
          id={portId}
          className={styles.small}
          inputMode="numeric"
          value={portText}
          placeholder={defaultPort}
          invalid={!!portText.trim() && parseSshPort(portText) === null}
          onChange={(e) => {
            setPortText(e.target.value);
            update({ port: parseSshPort(e.target.value) });
          }}
        />
      </span>
    </Row>
  );
}

function KeyFileRow({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const id = useId();
  const tx = useTx();
  const browse = async () => {
    const { open } = await import("@/platform/dialog");
    const picked = await open({ multiple: false, title: tx("Private Key File") });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (path) onChange(path);
  };
  return (
    <Row label="Private key file" htmlFor={id} className={styles.alignedRow}>
      <span className={styles.inlineRow}>
        <Input
          id={id}
          mono
          className={styles.wide}
          value={value}
          placeholder="~/.ssh/id_ed25519"
          onChange={(e) => onChange(e.target.value)}
        />
        <IconButton
          icon="folder-open"
          size="small"
          title="Browse…"
          aria-label="Browse"
          disabled={!isTauri()}
          onClick={() => void browse()}
        />
      </span>
    </Row>
  );
}

/** Whether `a` and `b` connect the same way: the fields `SshManager::set_configs` compares. */
function sameConnection(a: SshConfigValid, b: SshConfigValid) {
  return (
    a.host === b.host &&
    a.port === b.port &&
    a.user === b.user &&
    a.auth === b.auth &&
    a.keyFile === b.keyFile &&
    a.proxy.kind === b.proxy.kind &&
    a.proxy.host === b.proxy.host &&
    a.proxy.port === b.proxy.port &&
    a.proxy.login === b.proxy.login
  );
}

/** The proxy the connection is made through. */
function ProxyRows({
  proxy,
  password,
  update,
}: {
  proxy: SshProxyValid;
  password: ReturnType<typeof useSavedPassword>;
  update: (patch: Partial<SshProxyValid>) => void;
}) {
  const passwordId = useId();
  const tx = useTx();
  return (
    <>
      <Row label="Proxy" className={styles.alignedRow}>
        <Select value={proxy.kind} options={PROXY_KINDS} onChange={(kind) => update({ kind })} aria-label="Proxy" />
      </Row>
      {proxy.kind !== "none" && (
        <>
          <HostRow
            label="Proxy host"
            placeholder="proxy.example.com"
            defaultPort={String(PROXY_DEFAULT_PORT[proxy.kind])}
            value={proxy}
            update={update}
          />
          <Field
            label="Proxy login"
            value={proxy.login}
            placeholder="No authentication"
            onChange={(login) => update({ login })}
          />
          {proxy.login.trim() && (
            <>
              <Row label="Proxy password" htmlFor={passwordId} className={styles.alignedRow}>
                <Input
                  id={passwordId}
                  type="password"
                  autoComplete="off"
                  className={styles.wide}
                  value={password.value.password}
                  placeholder={password.saved && !password.value.password ? tx("Password already stored") : undefined}
                  onChange={(e) => password.set({ ...password.value, password: e.target.value })}
                />
              </Row>
              <Checkbox
                checked={password.value.save}
                onChange={(save) => password.set({ ...password.value, save })}
                label="Save proxy password"
              />
            </>
          )}
        </>
      )}
    </>
  );
}

function SshStartDirectoryRow({
  config,
  proxyPassword,
  onChange,
}: {
  config: SshConfigValid;
  proxyPassword: string | null;
  onChange: (v: string) => void;
}) {
  const id = useId();
  const tx = useTx();
  const { layer } = useSshMachine();
  const [browsing, setBrowsing] = useState(false);
  const applied = useSettingsDialog((s) => {
    const saved = baseFor(s, layer)?.ssh.configs.find((c) => c.id === config.id);
    return (
      !!saved &&
      sameConnection(saved, config) &&
      saved.saveSecret === config.saveSecret &&
      s.stagedSecrets[stageKey(layer, config.id)] === undefined &&
      !proxyPassword
    );
  });
  return (
    <Row label="Start directory" htmlFor={id} className={styles.alignedRow}>
      <span className={styles.inlineRow}>
        <Input
          id={id}
          mono
          className={styles.wide}
          value={config.startDirectory}
          placeholder={tx("Home directory")}
          onChange={(e) => onChange(e.target.value)}
        />
        <IconButton
          icon="folder-open"
          size="small"
          title={applied ? "Browse…" : "Apply the changes first."}
          aria-label="Browse"
          disabled={!isTauri() || !config.host.trim() || !applied}
          onClick={() => setBrowsing(true)}
        />
      </span>
      {browsing && (
        <SshFolderDialog
          title="Choose Remote Folder"
          sshConfig={config.id}
          saveSecret={config.saveSecret}
          initial={config.startDirectory.trim()}
          onClose={() => setBrowsing(false)}
          onChoose={(path) => {
            setBrowsing(false);
            onChange(path);
          }}
        />
      )}
    </Row>
  );
}

/** Test with the staged credential, offering host key trust and authentication retries. */
function TestConnection({
  config,
  secret,
  proxyPassword,
  focusSecret,
}: {
  config: SshConfigValid;
  secret: string | undefined;
  proxyPassword: string | null;
  focusSecret: () => void;
}) {
  const tx = useTx();
  const machine = useSshMachine();
  const [state, setState] = useState<TestState>({ status: "idle" });

  const run = async () => {
    setState({ status: "running" });
    try {
      const text = await machine.test(config, config.auth === "openSsh" ? null : (secret ?? null), proxyPassword);
      setState({ status: "ok", text });
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      const remedy = e instanceof IpcError ? sshTestRemedy(e.kind, e.message, config.auth) : null;
      setState({ status: "failed", text, remedy });
      if (remedy === "secret") focusSecret();
    }
  };
  const trust = async () => {
    setState({ status: "running" });
    try {
      await machine.trustHost(config.id);
    } catch (e) {
      setState({ status: "failed", text: e instanceof Error ? e.message : String(e), remedy: null });
      return;
    }
    await run();
  };

  const running = state.status === "running";
  return (
    <div className={styles.toolsLayout}>
      <span className={styles.inlineRow}>
        <Button size="small" disabled={running || !config.host.trim()} onClick={() => void run()}>
          <T>Test Connection</T>
        </Button>
        <span
          role="status"
          className={clsx(state.status === "ok" && styles.ok, state.status === "failed" && styles.error)}
        >
          {running ? tx("Connecting…") : state.status === "idle" ? "" : state.text}
        </span>
      </span>
      {state.status === "failed" && state.remedy === "trustHostKey" && (
        <span className={styles.inlineRow}>
          <span className={styles.note}>
            <T>The authenticity of the host cannot be established. Trust it and add the key to ~/.ssh/known_hosts?</T>
          </span>
          <Button size="small" onClick={() => void trust()}>
            <T>Trust Host and Retry</T>
          </Button>
        </span>
      )}
      {state.status === "failed" && state.remedy === "secret" && config.auth !== "openSsh" && (
        <Button size="small" onClick={() => void run()}>
          <T>Connect</T>
        </Button>
      )}
    </div>
  );
}

function SshConfigForm({
  config,
  update,
}: {
  config: SshConfigValid;
  update: (patch: Partial<SshConfigValid>) => void;
}) {
  const tx = useTx();
  const secretId = useId();
  const secretInput = useRef<HTMLInputElement>(null);
  const machine = useSshMachine();
  const { layer } = machine;
  const secret = useSettingsDialog((s) => s.stagedSecrets[stageKey(layer, config.id)]);
  const [stored, setStored] = useState(false);
  const storedPasswordConfig = useSettingsDialog((s) =>
    baseFor(s, layer)?.ssh.configs.some((c) => c.id === config.id && c.auth === "password"),
  );
  const hasSecret = secret !== undefined;
  const { proxy } = config;
  const proxyPassword = useSavedPassword(
    stageKey(layer, "sshProxyPassword"),
    sshProxySecretKey(config.id),
    proxy.kind !== "none",
    () => !!baseFor(useSettingsDialog.getState(), layer)?.ssh.configs.some((c) => c.id === config.id),
  );
  // A password typed but not applied yet is what Test Connection logs in with.
  const typedProxyPassword = (proxy.kind !== "none" && proxy.login.trim() && proxyPassword.value.password) || null;
  useEffect(() => {
    let live = true;
    if (!hasSecret && config.auth === "password" && storedPasswordConfig && isTauri()) {
      void machine.needsSecret(config.id).then(
        (needsSecret) => live && setStored(!needsSecret),
        () => {},
      );
    }
    return () => {
      live = false;
    };
  }, [machine, config.id, config.auth, storedPasswordConfig, hasSecret]);

  return (
    <Section title="Connection">
      <Field label="Name" value={config.name} onChange={(name) => update({ name })} />
      <HostRow
        label="Host"
        placeholder={config.auth === "openSsh" ? "host or ~/.ssh/config alias" : "example.com"}
        defaultPort="22"
        value={config}
        update={update}
      />
      <Field
        label="User name"
        value={config.user}
        onChange={(user) => update({ user })}
        placeholder={config.auth === "openSsh" ? "from ~/.ssh/config" : undefined}
      />
      <Row label="Authentication type" className={styles.alignedRow}>
        <Select
          value={config.auth}
          options={AUTH}
          onChange={(auth) => update({ auth })}
          aria-label="Authentication type"
        />
      </Row>
      {config.auth === "keyPair" && <KeyFileRow value={config.keyFile} onChange={(keyFile) => update({ keyFile })} />}
      {config.auth !== "openSsh" && (
        <Row
          label={config.auth === "password" ? "Password" : "Passphrase"}
          htmlFor={secretId}
          className={styles.alignedRow}
        >
          <Input
            ref={secretInput}
            id={secretId}
            type="password"
            className={styles.wide}
            value={secret ?? ""}
            placeholder={stored && secret === undefined ? tx("Password already stored") : undefined}
            onChange={(e) => stageSshSecret(config.id, e.target.value, layer)}
          />
        </Row>
      )}
      {config.auth === "openSsh" ? (
        <div className={styles.note}>
          <T>
            {"Uses HostName, User, Port, IdentityFile and ProxyJump from ~/.ssh/config, and keys of the SSH agent."}
          </T>
        </div>
      ) : (
        <Checkbox
          checked={config.saveSecret}
          onChange={(saveSecret) => update({ saveSecret })}
          label={config.auth === "password" ? "Save password" : "Save passphrase"}
        />
      )}
      <ProxyRows proxy={proxy} password={proxyPassword} update={(patch) => update({ proxy: { ...proxy, ...patch } })} />
      <SshStartDirectoryRow
        config={config}
        proxyPassword={typedProxyPassword}
        onChange={(startDirectory) => update({ startDirectory })}
      />
      <TestConnection
        config={config}
        secret={secret}
        proxyPassword={typedProxyPassword}
        focusSecret={() => secretInput.current?.focus()}
      />
    </Section>
  );
}

/** The configurations of one machine, under its name. */
function SshGroup({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <div role="group" className={styles.listGroup} aria-labelledby={id}>
      <div id={id} className={styles.listHeader} title={title}>
        {title}
      </div>
      {children}
    </div>
  );
}

function SshRows({
  list: { machine, configs, load },
  selected,
  select,
  failed,
}: {
  list: SshList;
  selected: SshConfigValid | null;
  select: (choice: { machine: SshMachine; id: string }) => void;
  failed?: string;
}) {
  if (!configs.length)
    return (
      <div className={clsx(styles.toolRow, styles.empty)}>
        {load === "pending" ? (
          <T>Loading…</T>
        ) : load === "failed" ? (
          failed
        ) : (
          <T>No SSH configurations. Click + to add one.</T>
        )}
      </div>
    );
  return configs.map((c) => (
    <div
      key={c.id}
      role="option"
      aria-selected={c === selected}
      className={clsx(styles.toolRow, c === selected && styles.toolRowSelected)}
      onMouseDown={() => select({ machine, id: c.id })}
    >
      <span className={styles.toolName} title={c.name.trim() || sshLabel(c) || c.id}>
        {c.name.trim() || sshLabel(c) || c.id}
      </span>
      <span className={styles.toolGroup} title={sshLabel(c)}>
        {sshLabel(c)}
      </span>
    </div>
  ));
}

interface SshList {
  machine: SshMachine;
  configs: SshConfigValid[];
  setConfigs: (configs: SshConfigValid[]) => void;
  /** Without its list there is nothing to edit: an unread one is never saved as an empty one. */
  load?: "pending" | "failed";
}

function useSshList(machine: SshMachine, load: SshList["load"]): SshList {
  const [stored, setConfigs] = useSetting<SshConfigValid[] | undefined>("ssh.configs", machine.layer);
  return { machine, configs: load ? [] : (stored ?? []), setConfigs, load };
}

export function SshConfigsEditor() {
  const tx = useTx();
  const host = useRemote((s) => s.session?.host);
  const hostLoad = useSettingsDialog((s) => s.globalLoad);
  const desktopRead = useSettingsDialog((s) => s.desktopBase !== undefined);
  const desktopList = useSshList(DESKTOP_MACHINE, desktopRead ? undefined : "pending");
  const projectList = useSshList(PROJECT_MACHINE, host === undefined ? undefined : hostLoad);
  const lists = host === undefined ? [projectList] : [desktopList, projectList];
  const [picked, setSelected] = useState<{ machine: SshMachine; id: string } | null>();
  // The first one until something is picked: the lists may arrive after the page.
  const first = lists.find((l) => l.configs.length);
  const selected = picked === undefined && first ? { machine: first.machine, id: first.configs[0]!.id } : picked;
  const [importOpen, setImportOpen] = useState(false);
  const [importLoading, setImportLoading] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importHosts, setImportHosts] = useState<SshConfigHost[]>([]);
  const [importSelected, setImportSelected] = useState<Set<string>>(new Set());
  const list = lists.find((l) => l.machine === selected?.machine);
  const current = list?.configs.find((c) => c.id === selected?.id) ?? null;
  const index = current && list ? list.configs.indexOf(current) : -1;
  // `~/.ssh/config` is this computer's, and so are the hosts imported from it.
  const { configs, setConfigs, machine: importMachine, load: importLoad } = lists[0]!;

  const update = (patch: Partial<SshConfigValid>) => {
    if (!current || !list) return;
    if (patch.auth && patch.auth !== current.auth) stageSshSecret(current.id, "", list.machine.layer);
    list.setConfigs(list.configs.map((c) => (c.id === current.id ? { ...c, ...patch } : c)));
  };
  const add = (to: SshList, base?: SshConfigValid) => {
    const config: SshConfigValid = base
      ? { ...base, id: newRemoteId("ssh"), name: `${base.name || sshLabel(base)} (copy)` }
      : { ...DEFAULT_SSH_CONFIG, id: newRemoteId("ssh"), name: `SSH ${to.configs.length + 1}` };
    to.setConfigs([...to.configs, config]);
    setSelected({ machine: to.machine, id: config.id });
  };
  const remove = () => {
    if (!current || !list) return;
    stageSshSecret(current.id, "", list.machine.layer);
    const rest = list.configs.filter((c) => c.id !== current.id);
    list.setConfigs(rest);
    const next = rest[Math.min(index, rest.length - 1)];
    setSelected(next ? { machine: list.machine, id: next.id } : null);
  };
  const startImport = async () => {
    setImportOpen(true);
    setImportLoading(true);
    setImportError(null);
    setImportHosts([]);
    setImportSelected(new Set());
    try {
      const hosts = await loadSshConfigHosts();
      setImportHosts(hosts);
      setImportSelected(
        new Set(hosts.filter((host) => !existingSshConfig(configs, host.alias)).map((host) => host.alias)),
      );
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error));
    } finally {
      setImportLoading(false);
    }
  };
  const toggleImport = (alias: string) => {
    const next = new Set(importSelected);
    if (next.has(alias)) next.delete(alias);
    else next.add(alias);
    setImportSelected(next);
  };
  const applyImport = () => {
    const chosen = importHosts.filter((host) => importSelected.has(host.alias));
    if (!chosen.length) return;
    let next = [...configs];
    let select: string | null = null;
    for (const host of chosen) {
      const existing = next.find((config) => existingSshConfig([config], host.alias));
      if (existing) {
        next = next.map((config) => (config.id === existing.id ? updatedSshConfig(existing, host) : config));
        select ??= existing.id;
      } else {
        const config = sshConfigFromHost(host);
        next = [...next, config];
        select ??= config.id;
      }
    }
    setConfigs(next);
    if (select) setSelected({ machine: importMachine, id: select });
    setImportOpen(false);
  };

  return (
    <div className={styles.toolsLayout}>
      <div className={styles.tableBox}>
        <div className={styles.toolbar} role="toolbar" aria-label={tx("SSH configurations actions")}>
          <IconButton
            icon="plus"
            title="Add"
            size="small"
            onClick={(e) => {
              if (host === undefined) return add(projectList);
              const r = e.currentTarget.getBoundingClientRect();
              showContextMenu({ x: r.left, y: r.bottom }, [
                { label: "This Computer", disabled: !!desktopList.load, run: () => add(desktopList) },
                { label: host, verbatim: true, disabled: !!projectList.load, run: () => add(projectList) },
              ]);
            }}
          />
          <IconButton icon="minus" title="Remove" size="small" disabled={!current} onClick={remove} />
          <IconButton
            icon="copy"
            title="Copy"
            size="small"
            disabled={!current}
            onClick={() => current && list && add(list, current)}
          />
          <IconButton
            icon="download"
            title="Import from ~/.ssh/config"
            size="small"
            disabled={!!importLoad}
            onClick={() => void startImport()}
          />
        </div>
        <div className={styles.toolList} role="listbox" aria-label={tx("SSH configurations")}>
          {host === undefined ? (
            <SshRows list={projectList} selected={current} select={setSelected} />
          ) : (
            <>
              <SshGroup title={tx("This Computer")}>
                <SshRows list={desktopList} selected={list === desktopList ? current : null} select={setSelected} />
              </SshGroup>
              <SshGroup title={host}>
                <SshRows
                  list={projectList}
                  selected={list === projectList ? current : null}
                  select={setSelected}
                  failed={tx`Could not load the SSH configurations on ${host}. Reopen Settings to try again.`}
                />
              </SshGroup>
            </>
          )}
        </div>
      </div>
      {current && list && (
        <SshMachineContext.Provider value={list.machine}>
          <SshConfigForm key={`${list.machine.layer}:${current.id}:${current.auth}`} config={current} update={update} />
        </SshMachineContext.Provider>
      )}
      <Dialog
        open={importOpen}
        title={tx("Import SSH Hosts")}
        onClose={() => setImportOpen(false)}
        width={560}
        buttons={[
          {
            label: "Import",
            role: "default",
            disabled: !importSelected.size || importLoading,
            onClick: applyImport,
          },
          { label: "Cancel", role: "cancel" },
        ]}
      >
        <div className={styles.importBody}>
          {importLoading ? (
            <p className={styles.note}>
              <T>Loading…</T>
            </p>
          ) : importError ? (
            <div className={styles.importError} role="alert">
              <T>Couldn't read ~/.ssh/config.</T>
              <span>{importError}</span>
            </div>
          ) : importHosts.length === 0 ? (
            <p className={styles.note}>
              <T>No hosts found in ~/.ssh/config.</T>
            </p>
          ) : (
            <div className={styles.importList} role="group" aria-label={tx("Hosts in ~/.ssh/config")}>
              {importHosts.map((host) => {
                const existing = existingSshConfig(configs, host.alias);
                return (
                  <div key={host.alias} className={styles.importRow}>
                    <Checkbox
                      checked={importSelected.has(host.alias)}
                      onChange={() => toggleImport(host.alias)}
                      label={
                        <span>
                          <strong>{host.alias}</strong>
                          {existing && <span className={styles.note}> · {tx("Already imported")}</span>}
                        </span>
                      }
                    />
                    <span className={styles.importDetail} title={sshConfigHostDetail(host)}>
                      {sshConfigHostDetail(host)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Dialog>
      <div className={styles.note}>
        {host === undefined ? (
          <T>
            {
              "SSH configurations are shared by all projects: data source tunnels, deployment servers, run targets and Tools › Start SSH Session connect with them."
            }
          </T>
        ) : (
          tx`Remote Development and Tools › Start SSH Session connect from this computer. Data source tunnels, deployment servers and run targets of this project connect from ${host}, with its own SSH configurations.`
        )}
      </div>
    </div>
  );
}
