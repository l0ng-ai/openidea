/**
 * Tools › SSH Configurations: the app-wide SSH hosts used by data source tunnels,
 * deployment servers, run targets and Tools › Start SSH Session.
 */
import { useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import { call, commands, IpcError, isTauri } from "@/platform/ipc";
import { useTx } from "@/platform/i18n";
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
import { Button, Checkbox, Dialog, IconButton, Input, type SelectOption, T } from "@/ui";
import { Row, Section, Select } from "../components/Form";
import { useSetting } from "../components/context";
import { useSavedPassword } from "../components/savedPassword";
import { SshFolderDialog } from "../components/SshFolderDialog";
import { stageSshSecret, useSettingsDialog } from "../model/staging";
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
  const [browsing, setBrowsing] = useState(false);
  const applied = useSettingsDialog((s) => {
    const saved = s.globalBase.ssh.configs.find((c) => c.id === config.id);
    return (
      !!saved &&
      sameConnection(saved, config) &&
      saved.saveSecret === config.saveSecret &&
      s.stagedSecrets[config.id] === undefined &&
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
  const [state, setState] = useState<TestState>({ status: "idle" });

  const run = async () => {
    setState({ status: "running" });
    try {
      const text = await call(
        commands.sshTest(config, config.auth === "openSsh" ? null : (secret ?? null), proxyPassword),
      );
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
      await call(commands.sshTrustHost(config.id));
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
  const secret = useSettingsDialog((s) => s.stagedSecrets[config.id]);
  const [stored, setStored] = useState(false);
  const storedPasswordConfig = useSettingsDialog((s) =>
    s.globalBase.ssh.configs.some((c) => c.id === config.id && c.auth === "password"),
  );
  const hasSecret = secret !== undefined;
  const { proxy } = config;
  const proxyPassword = useSavedPassword("sshProxyPassword", sshProxySecretKey(config.id), proxy.kind !== "none", () =>
    useSettingsDialog.getState().globalBase.ssh.configs.some((c) => c.id === config.id),
  );
  // A password typed but not applied yet is what Test Connection logs in with.
  const typedProxyPassword = (proxy.kind !== "none" && proxy.login.trim() && proxyPassword.value.password) || null;
  useEffect(() => {
    let live = true;
    if (!hasSecret && config.auth === "password" && storedPasswordConfig && isTauri()) {
      void call(commands.sshNeedsSecret(config.id)).then(
        (needsSecret) => live && setStored(!needsSecret),
        () => {},
      );
    }
    return () => {
      live = false;
    };
  }, [config.id, config.auth, storedPasswordConfig, hasSecret]);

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
            onChange={(e) => stageSshSecret(config.id, e.target.value)}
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

export function SshConfigsEditor() {
  const tx = useTx();
  const [stored, setConfigs] = useSetting<SshConfigValid[] | undefined>("ssh.configs", "global");
  const configs = stored ?? [];
  const [selected, setSelected] = useState<string | null>(configs[0]?.id ?? null);
  const [importOpen, setImportOpen] = useState(false);
  const [importLoading, setImportLoading] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importHosts, setImportHosts] = useState<SshConfigHost[]>([]);
  const [importSelected, setImportSelected] = useState<Set<string>>(new Set());
  const current = configs.find((c) => c.id === selected) ?? null;
  const index = current ? configs.indexOf(current) : -1;

  const update = (patch: Partial<SshConfigValid>) => {
    if (!current) return;
    if (patch.auth && patch.auth !== current.auth) stageSshSecret(current.id, "");
    setConfigs(configs.map((c) => (c.id === current.id ? { ...c, ...patch } : c)));
  };
  const add = (base?: SshConfigValid) => {
    const config: SshConfigValid = base
      ? { ...base, id: newRemoteId("ssh"), name: `${base.name || sshLabel(base)} (copy)` }
      : { ...DEFAULT_SSH_CONFIG, id: newRemoteId("ssh"), name: `SSH ${configs.length + 1}` };
    setConfigs([...configs, config]);
    setSelected(config.id);
  };
  const remove = () => {
    if (!current) return;
    stageSshSecret(current.id, "");
    const rest = configs.filter((c) => c.id !== current.id);
    setConfigs(rest);
    setSelected(rest[Math.min(index, rest.length - 1)]?.id ?? null);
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
    if (select) setSelected(select);
    setImportOpen(false);
  };

  return (
    <div className={styles.toolsLayout}>
      <div className={styles.tableBox}>
        <div className={styles.toolbar} role="toolbar" aria-label={tx("SSH configurations actions")}>
          <IconButton icon="plus" title="Add" size="small" onClick={() => add()} />
          <IconButton icon="minus" title="Remove" size="small" disabled={!current} onClick={remove} />
          <IconButton
            icon="copy"
            title="Copy"
            size="small"
            disabled={!current}
            onClick={() => current && add(current)}
          />
          <IconButton
            icon="download"
            title="Import from ~/.ssh/config"
            size="small"
            onClick={() => void startImport()}
          />
        </div>
        <div className={styles.toolList} role="listbox" aria-label={tx("SSH configurations")}>
          {configs.length === 0 && (
            <div className={clsx(styles.toolRow, styles.empty)}>
              <T>No SSH configurations. Click + to add one.</T>
            </div>
          )}
          {configs.map((c) => (
            <div
              key={c.id}
              role="option"
              aria-selected={c.id === selected}
              className={clsx(styles.toolRow, c.id === selected && styles.toolRowSelected)}
              onMouseDown={() => setSelected(c.id)}
            >
              <span className={styles.toolName} title={c.name.trim() || sshLabel(c) || c.id}>
                {c.name.trim() || sshLabel(c) || c.id}
              </span>
              <span className={styles.toolGroup} title={sshLabel(c)}>
                {sshLabel(c)}
              </span>
            </div>
          ))}
        </div>
      </div>
      {current && <SshConfigForm key={`${current.id}:${current.auth}`} config={current} update={update} />}
      <Dialog
        open={importOpen}
        title={tx("Import SSH hosts")}
        onClose={() => setImportOpen(false)}
        width={560}
        buttons={[
          {
            label: "Import selected",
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
        <T>
          {
            "SSH configurations are shared by all projects: data source tunnels, deployment servers, run targets and Tools › Start SSH Session connect with them."
          }
        </T>
      </div>
    </div>
  );
}
