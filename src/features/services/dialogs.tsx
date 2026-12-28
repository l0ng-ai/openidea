/** Imperative prompt dialogs of the Services view, rendered by one overlay. */
import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { SshConfigSelect } from "@/features/settings/components/SshConfigSelect";
import { executeAction } from "@/platform/actions";
import { parseArgs } from "@/platform/commandLine";
import { useTx, useTxTemplate } from "@/platform/i18n";
import {
  commands,
  nextRequestId,
  type DockerConnection,
  type DockerEndpoint,
  type DockerRegistry,
  type RequestId,
} from "@/platform/ipc";
import type { SshConfigValid } from "@/platform/remoteSettings";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import { Button, Dialog, EditableCombo, Input, Select, T } from "@/ui";
import { execHistory } from "./execHistory";
import { errorMessage, newId, saveConnection, saveRegistry, testRegistryLogin } from "./store";
import styles from "./Services.module.css";
import { openServicesDialog as open, useDialogs } from "./dialogStack";

const DialogActiveContext = createContext(true);

export function ServicesDialogHost() {
  const stack = useDialogs((s) => s.stack);
  return (
    <>
      {stack.map((e, index) => (
        <Fragment key={e.id}>
          <DialogActiveContext.Provider value={index === stack.length - 1}>{e.node}</DialogActiveContext.Provider>
        </Fragment>
      ))}
    </>
  );
}

export function promptText(
  title: string,
  label: string,
  placeholder: string,
  value = "",
  valid?: (value: string) => boolean,
): Promise<string | null> {
  return new Promise((resolve) =>
    open((close) => (
      <PromptDialog
        title={title}
        label={label}
        placeholder={placeholder}
        value={value}
        valid={valid}
        onDone={(v) => {
          close();
          resolve(v);
        }}
      />
    )),
  );
}

function PromptDialog(props: {
  title: string;
  label: string;
  placeholder: string;
  value?: string;
  valid?: (value: string) => boolean;
  onDone: (v: string | null) => void;
}) {
  const [value, setValue] = useState(props.value ?? "");
  const ok = value.trim().length > 0 && (props.valid?.(value.trim()) ?? true);
  return (
    <Dialog
      open
      title={props.title}
      onClose={() => props.onDone(null)}
      width={420}
      buttons={[
        { label: "OK", role: "default", disabled: !ok, onClick: () => props.onDone(value.trim()) },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) props.onDone(value.trim());
        }}
      >
        <label className={styles.fieldLabel}>
          <T>{props.label}</T>
        </label>
        <Input
          data-autofocus
          mono
          aria-label={props.label}
          placeholder={props.placeholder}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </form>
    </Dialog>
  );
}

/** Exec…: the command to run in `container`, typed or taken from the ones run before. */
export function promptExec(container: string): Promise<string | null> {
  return new Promise((resolve) =>
    open((close) => (
      <ExecDialog
        container={container}
        onDone={(v) => {
          close();
          resolve(v);
        }}
      />
    )),
  );
}

function ExecDialog({ container, onDone }: { container: string; onDone: (v: string | null) => void }) {
  const tx = useTx();
  const [value, setValue] = useState("");
  const [recent] = useState(() => execHistory().map((c) => ({ value: c, label: c, verbatim: true })));
  const ok = !!parseArgs(value)[0];
  const submit = () => {
    if (ok) onDone(value);
  };
  return (
    <Dialog
      open
      title="Run Command in Container"
      onClose={() => onDone(null)}
      width={420}
      buttons={[
        { label: "Run", role: "default", disabled: !ok, onClick: submit },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <label className={styles.fieldLabel} htmlFor="docker-exec-command">
          {tx`Command to run in '${container}':`}
        </label>
        <EditableCombo
          id="docker-exec-command"
          autoFocus
          liveEdit
          value={value}
          options={recent}
          placeholder="e.g. ls -la /tmp"
          onChange={setValue}
          onEnter={submit}
        />
      </div>
    </Dialog>
  );
}

async function pickDirectory(title: string): Promise<string | null> {
  const { open: openDialog } = await import("@/platform/dialog");
  const dir = await openDialog({ multiple: false, directory: true, title });
  return typeof dir === "string" ? dir : null;
}

/** The dialog's kinds: an SSH configuration endpoint is picked under TCP / SSH host. */
type EndpointKind = Exclude<DockerEndpoint["kind"], "ssh">;

const ENDPOINT_KINDS: Array<{ value: EndpointKind; label: string }> = [
  { value: "default", label: "Docker CLI default (DOCKER_HOST / current context)" },
  { value: "socket", label: "Unix socket" },
  { value: "tcp", label: "TCP / SSH host" },
  { value: "context", label: "Docker context" },
];

/** The endpoint described by the dialog's fields, or null while incomplete. */
export function endpointFrom(
  kind: EndpointKind,
  fields: { path: string; host: string; tls: string; context: string },
): DockerEndpoint | null {
  switch (kind) {
    case "default":
      return { kind };
    case "socket":
      return fields.path.trim() ? { kind, path: fields.path.trim() } : null;
    case "tcp":
      return fields.host.trim() ? { kind, host: fields.host.trim(), tlsCertDir: fields.tls.trim() || null } : null;
    case "context": {
      const name = fields.context.trim();
      return name && !name.startsWith("-") ? { kind, name } : null;
    }
  }
}

/** "Add Service › Docker Connection…" (or edit `existing`). */
export function openConnectionDialog(existing?: DockerConnection) {
  open((close) => <ConnectionDialog existing={existing} onDone={close} />);
}

/** `ssh://[user@]host[:port]` of an SSH configuration whose authentication is the OpenSSH
 * config: the alias stays in the URL so the system `ssh` that docker runs applies the
 * entry's user, key and jump hosts. */
export function sshConfigUrl(c: Pick<SshConfigValid, "user" | "host" | "port">): string {
  return `ssh://${c.user ? `${c.user}@` : ""}${c.host}${c.port ? `:${c.port}` : ""}`;
}

/**
 * The id of the SSH configuration an Engine API URL was filled from, to show the selection:
 * an exact `ssh://[user@]host[:port]` URL matching an OpenSSH-config configuration's user,
 * host and port. Anything else (a `tcp://` URL, a different user or port) is manual.
 */
export function sshConfigForUrl(url: string, configs: readonly SshConfigValid[]): string {
  const m = /^ssh:\/\/(?:([^@/\s]+)@)?([A-Za-z0-9._-]+)(?::(\d+))?$/i.exec(url.trim());
  if (!m) return "";
  const config = configs.find(
    (c) =>
      c.auth === "openSsh" &&
      c.host.trim().toLowerCase() === (m[2] ?? "").toLowerCase() &&
      (!m[1] || c.user === m[1]) &&
      (!m[3] || c.port === Number(m[3])),
  );
  return config?.id ?? "";
}

/** Settings › Tools › SSH Configurations, where the TCP/SSH kind's picker is edited. */
const SSH_SETTINGS_PAGE = "tools.sshConfigurations";

function ConnectionDialog({ existing, onDone }: { existing?: DockerConnection; onDone: () => void }) {
  const ep = existing?.endpoint;
  const sshConfigs = useWorkflowSettings((w) => w.ssh.configs);
  const [name, setName] = useState(existing?.name ?? "Docker");
  // An SSH configuration endpoint is edited as the TCP/SSH kind with that configuration picked.
  const [kind, setKind] = useState<EndpointKind>(ep?.kind === "ssh" ? "tcp" : (ep?.kind ?? "socket"));
  const [path, setPath] = useState(ep?.kind === "socket" ? ep.path : "/var/run/docker.sock");
  const [host, setHost] = useState(ep?.kind === "tcp" ? ep.host : "");
  const [tls, setTls] = useState(ep?.kind === "tcp" ? (ep.tlsCertDir ?? "") : "");
  const [context, setContext] = useState(ep?.kind === "context" ? ep.name : "");
  const [picked, setPicked] = useState(() =>
    ep?.kind === "ssh" ? ep.config : ep?.kind === "tcp" ? sshConfigForUrl(ep.host, sshConfigs) : "",
  );
  const fromUrl = sshConfigForUrl(host, sshConfigs);
  // A configuration with its own credentials connects through the IDE's SSH client, without a URL.
  const viaSsh = !fromUrl && sshConfigs.some((c) => c.id === picked && c.auth !== "openSsh");
  const shown = fromUrl || picked;
  const pickSsh = (id: string) => {
    setPicked(id);
    const config = sshConfigs.find((c) => c.id === id);
    if (config?.auth === "openSsh" && config.host.trim()) setHost(sshConfigUrl(config));
    else if (config && fromUrl) setHost("");
  };
  const endpoint: DockerEndpoint | null =
    kind === "tcp" && viaSsh ? { kind: "ssh", config: picked } : endpointFrom(kind, { path, host, tls, context });
  const ok = !!endpoint && name.trim().length > 0;
  const submit = async () => {
    if (!endpoint || !ok) return;
    if (await saveConnection({ id: existing?.id ?? newId("c"), name: name.trim(), endpoint })) onDone();
  };
  return (
    <Dialog
      open
      title={existing ? "Edit Docker Connection" : "New Docker Connection"}
      onClose={onDone}
      width={480}
      buttons={[
        { label: "OK", role: "default", disabled: !ok, onClick: () => void submit() },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className={styles.fieldLabel} htmlFor="docker-conn-name">
          <T>Name:</T>
        </label>
        <Input id="docker-conn-name" data-autofocus value={name} onChange={(e) => setName(e.target.value)} />
        <span className={styles.fieldLabel}>
          <T>Connect to Docker daemon with:</T>
        </span>
        <Select<EndpointKind> aria-label="Connection type" value={kind} options={ENDPOINT_KINDS} onChange={setKind} />
        {kind === "socket" && (
          <>
            <label className={styles.fieldLabel} htmlFor="docker-conn-socket">
              <T>Socket path or Engine API URL:</T>
            </label>
            <Input
              id="docker-conn-socket"
              mono
              value={path}
              placeholder="/var/run/docker.sock"
              onChange={(e) => setPath(e.target.value)}
            />
          </>
        )}
        {kind === "tcp" && (
          <>
            <span className={styles.fieldLabel}>
              <T>SSH configuration:</T>
            </span>
            <div className={styles.fieldRow}>
              <SshConfigSelect
                value={shown}
                onChange={pickSsh}
                configs={sshConfigs}
                none="None — type the Engine API URL below"
                aria-label="SSH configuration"
              />
              <Button
                title="Settings › Tools › SSH Configurations"
                aria-label="Edit SSH Configurations"
                onClick={() => void executeAction("file.settings", SSH_SETTINGS_PAGE)}
              >
                …
              </Button>
            </div>
            {viaSsh && (
              <span className={styles.hint}>
                <T>Connects with this SSH configuration and runs docker on its host.</T>
              </span>
            )}
            {!viaSsh && (
              <>
                <label className={styles.fieldLabel} htmlFor="docker-conn-host">
                  <T>Engine API URL:</T>
                </label>
                <Input
                  id="docker-conn-host"
                  mono
                  value={host}
                  placeholder="tcp://build-host:2376 or ssh://me@build-host"
                  onChange={(e) => setHost(e.target.value)}
                />
                <label className={styles.fieldLabel} htmlFor="docker-conn-tls">
                  <T>Certificates folder (TLS, optional):</T>
                </label>
                <div className={styles.fieldRow}>
                  <Input
                    id="docker-conn-tls"
                    mono
                    value={tls}
                    placeholder="contains ca.pem, cert.pem and key.pem"
                    onChange={(e) => setTls(e.target.value)}
                  />
                  <Button onClick={() => void pickDirectory("Certificates Folder").then((d) => d && setTls(d))}>
                    Browse…
                  </Button>
                </div>
              </>
            )}
          </>
        )}
        {kind === "context" && (
          <>
            <label className={styles.fieldLabel} htmlFor="docker-conn-context">
              <T>Context name:</T>
            </label>
            <Input
              id="docker-conn-context"
              mono
              value={context}
              placeholder="e.g. desktop-linux, orbstack, colima"
              onChange={(e) => setContext(e.target.value)}
            />
          </>
        )}
      </form>
    </Dialog>
  );
}

/** "Add Service › Docker Registry…" (or edit `existing`). */
export function openRegistryDialog(existing?: DockerRegistry) {
  open((close) => <RegistryDialog existing={existing} onDone={close} />);
}

function RegistryDialog({ existing, onDone }: { existing?: DockerRegistry; onDone: () => void }) {
  const [name, setName] = useState(existing?.name ?? "Docker Registry");
  const [address, setAddress] = useState(existing?.address ?? "docker.io");
  const [username, setUsername] = useState(existing?.username ?? "");
  // Left empty when editing: the saved password stays.
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [id] = useState(() => existing?.id ?? newId("r"));
  const text = useTxTemplate();
  const request = useRef<RequestId | null>(null);
  const active = useContext(DialogActiveContext);
  const activeRef = useRef(active);
  const [wasActive, setWasActive] = useState(active);
  if (wasActive !== active) {
    setWasActive(active);
    if (!active) {
      setTesting(false);
      setStatus(null);
    }
  }
  const invalidate = () => {
    const pending = request.current;
    request.current = null;
    if (pending !== null) void commands.cancelRequest(pending);
    setTesting(false);
    setStatus(null);
  };
  useEffect(
    () => () => {
      const pending = request.current;
      request.current = null;
      if (pending !== null) void commands.cancelRequest(pending);
    },
    [],
  );
  useLayoutEffect(() => {
    activeRef.current = active;
    if (active) return;
    const pending = request.current;
    request.current = null;
    if (pending !== null) void commands.cancelRequest(pending);
  }, [active]);
  const ok = name.trim().length > 0 && address.trim().length > 0;
  const registry = (): DockerRegistry => ({
    id,
    name: name.trim(),
    address: address.trim(),
    username: username.trim(),
  });
  const submit = async () => {
    if (!ok) return;
    const r = registry();
    const secret = r.username ? (password ? password : existing ? undefined : null) : existing ? undefined : null;
    if (await saveRegistry(r, secret)) onDone();
  };
  const test = async () => {
    if (request.current !== null) void commands.cancelRequest(request.current);
    const pending = nextRequestId();
    request.current = pending;
    setTesting(true);
    setStatus(null);
    try {
      const r = registry();
      // A blank username tests anonymously first, then with the Docker CLI's credentials for this registry.
      const answer = await testRegistryLogin(r, r.username ? password || null : null, pending);
      if (activeRef.current && request.current === pending) setStatus({ ok: true, text: answer });
    } catch (e) {
      if (activeRef.current && request.current === pending) setStatus({ ok: false, text: errorMessage(e) });
    } finally {
      if (activeRef.current && request.current === pending) {
        request.current = null;
        setTesting(false);
      }
    }
  };
  return (
    <Dialog
      open
      title={existing ? "Edit Docker Registry" : "New Docker Registry"}
      onClose={onDone}
      width={480}
      footerStart={status && <span className={status.ok ? styles.okText : styles.stderr}>{text(status.text)}</span>}
      buttons={[
        {
          label: "Test Connection",
          role: "extra",
          disabled: !ok || testing,
          onClick: () => void test(),
        },
        { label: "OK", role: "default", disabled: !ok, onClick: () => void submit() },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className={styles.fieldLabel} htmlFor="docker-reg-name">
          <T>Name:</T>
        </label>
        <Input
          id="docker-reg-name"
          data-autofocus
          value={name}
          onChange={(e) => {
            invalidate();
            setName(e.target.value);
          }}
        />
        <label className={styles.fieldLabel} htmlFor="docker-reg-address">
          <T>Address:</T>
        </label>
        <Input
          id="docker-reg-address"
          mono
          value={address}
          placeholder="docker.io, ghcr.io, registry.example.com:5000"
          onChange={(e) => {
            invalidate();
            setAddress(e.target.value);
          }}
        />
        <label className={styles.fieldLabel} htmlFor="docker-reg-user">
          <T>Username:</T>
        </label>
        <Input
          id="docker-reg-user"
          value={username}
          onChange={(e) => {
            invalidate();
            setUsername(e.target.value);
          }}
        />
        <label className={styles.fieldLabel} htmlFor="docker-reg-password">
          <T>Password:</T>
        </label>
        <Input
          id="docker-reg-password"
          type="password"
          value={password}
          disabled={!username.trim()}
          placeholder={existing ? "Unchanged" : "Password or access token"}
          onChange={(e) => {
            invalidate();
            setPassword(e.target.value);
          }}
        />
        <span className={styles.hint}>
          <T>
            Leave username empty to try anonymous access first, then credentials already configured in the Docker CLI
            for this registry.
          </T>
        </span>
        <span className={styles.hint}>
          <T>
            Images from this registry are pulled with these credentials when set; otherwise the Docker CLI configuration
            is used.
          </T>
        </span>
      </form>
    </Dialog>
  );
}
