/**
 * Host Management & Host Picker dialogs backed by OpenIDEA's native `ssh.configs`,
 * credential store (`sshSetSecret`), SFTP upload (`remoteUploadInto`), SSH terminal
 * (`ssh.startSession`), one-off command execution (`sshExec`), and diagnostics (`sshDiagnose`).
 */
import { useEffect, useId, useMemo, useState } from "react";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import {
  call,
  commands,
  IpcError,
  isTauri,
  nextRequestId,
  type SshDiagnosticResult,
  type SshExecResult,
} from "@/platform/ipc";
import { isRemoteWindow } from "@/platform/remote";
import {
  DEFAULT_SSH_CONFIG,
  newRemoteId,
  sshLabel,
  type SshAuthValid,
  type SshConfigValid,
} from "@/platform/remoteSettings";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import { Button, Checkbox, Dialog, IconButton, Input, SearchField, Select, type SelectOption, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import { hostDisplayName } from "./model";
import { ensureDeployHostsReady } from "./preflight";
import { openHostsManager, saveSshConfigs } from "./store";
import styles from "./DeployToHost.module.css";

const AUTH_OPTIONS: Array<SelectOption<SshAuthValid>> = [
  { value: "password", label: "Password" },
  { value: "keyPair", label: "Key pair (OpenSSH or PuTTY)" },
  { value: "openSsh", label: "OpenSSH config and authentication agent" },
];

function parsePort(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function matchesHost(h: SshConfigValid, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    h.name.toLowerCase().includes(q) ||
    h.host.toLowerCase().includes(q) ||
    h.user.toLowerCase().includes(q) ||
    h.tag.toLowerCase().includes(q) ||
    sshLabel(h).toLowerCase().includes(q)
  );
}

function HostEditorDialog({
  initial,
  onSave,
  onClose,
}: {
  initial: SshConfigValid | null;
  onSave: (config: SshConfigValid, secret: string | undefined) => void;
  onClose: () => void;
}) {
  const nameId = useId();
  const tagId = useId();
  const hostId = useId();
  const portId = useId();
  const userId = useId();
  const keyId = useId();
  const secretId = useId();
  const proxyId = useId();

  const [draft, setDraft] = useState<SshConfigValid>(() =>
    initial ? { ...initial } : { ...DEFAULT_SSH_CONFIG, id: newRemoteId("ssh"), auth: "password" },
  );
  const [portText, setPortText] = useState(() => initial?.port?.toString() ?? "");
  const [secret, setSecret] = useState<string | undefined>(undefined);
  const [storedSecret, setStoredSecret] = useState(false);
  const [testStatus, setTestStatus] = useState<{
    kind: "idle" | "running" | "ok" | "error";
    text: string;
    trustHost?: boolean;
  }>({
    kind: "idle",
    text: "",
  });

  useEffect(() => {
    let live = true;
    if (initial && draft.auth === "password" && isTauri()) {
      void call(commands.sshNeedsSecret(initial.id)).then(
        (needs) => live && setStoredSecret(!needs),
        () => {},
      );
    }
    return () => {
      live = false;
    };
  }, [initial, draft.auth]);

  const update = (patch: Partial<SshConfigValid>) => setDraft((d) => ({ ...d, ...patch }));

  const browseKey = async () => {
    if (!isTauri() || isRemoteWindow()) return;
    const { open } = await import("@/platform/dialog");
    const picked = await open({ multiple: false, title: tx("Private Key File") });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (path) update({ keyFile: path });
  };

  const runTest = async () => {
    setTestStatus({ kind: "running", text: tx("Connecting…") });
    try {
      const text = await call(commands.sshTest(draft, draft.auth === "openSsh" ? null : (secret ?? null)));
      setTestStatus({ kind: "ok", text });
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      const trustHost = e instanceof IpcError && /^Unknown SSH host key/.test(text);
      setTestStatus({ kind: "error", text, trustHost });
    }
  };

  const trustAndRetry = async () => {
    setTestStatus({ kind: "running", text: tx("Connecting…") });
    try {
      await call(commands.sshTrustHost(draft.id));
    } catch (e) {
      setTestStatus({ kind: "error", text: e instanceof Error ? e.message : String(e) });
      return;
    }
    await runTest();
  };

  const portInvalid = !!portText.trim() && parsePort(portText) === null;
  const valid = !!draft.host.trim() && !portInvalid;

  return (
    <Dialog
      open
      width={520}
      title={initial ? "Edit Host" : "Add Host"}
      onClose={onClose}
      buttons={[
        {
          label: "Save",
          role: "default",
          disabled: !valid,
          onClick: () => {
            const finalName = draft.name.trim() || sshLabel(draft) || draft.host.trim();
            onSave({ ...draft, name: finalName }, secret);
          },
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.formGrid}>
        <label htmlFor={nameId} className={styles.fieldLabel}>
          <T>Name</T>
        </label>
        <Input
          id={nameId}
          autoFocus
          value={draft.name}
          placeholder="e.g. Production Web 1"
          onChange={(e) => update({ name: e.target.value })}
        />

        <label htmlFor={tagId} className={styles.fieldLabel}>
          <T>Tag</T>
        </label>
        <Input
          id={tagId}
          value={draft.tag}
          placeholder="e.g. prod, staging"
          onChange={(e) => update({ tag: e.target.value })}
        />

        <label htmlFor={hostId} className={styles.fieldLabel}>
          <T>Host</T>
        </label>
        <div className={styles.inlineRow}>
          <Input
            id={hostId}
            className={styles.grow}
            value={draft.host}
            placeholder={draft.auth === "openSsh" ? "host or ~/.ssh/config alias" : "10.0.0.1"}
            onChange={(e) => update({ host: e.target.value })}
          />
          <label htmlFor={portId} className={styles.fieldLabel}>
            <T>Port</T>
          </label>
          <Input
            id={portId}
            inputMode="numeric"
            style={{ width: 72 }}
            value={portText}
            placeholder="22"
            invalid={portInvalid}
            onChange={(e) => {
              setPortText(e.target.value);
              update({ port: parsePort(e.target.value) });
            }}
          />
        </div>

        <label htmlFor={userId} className={styles.fieldLabel}>
          <T>Username</T>
        </label>
        <Input
          id={userId}
          value={draft.user}
          placeholder={draft.auth === "openSsh" ? "from ~/.ssh/config" : "deploy"}
          onChange={(e) => update({ user: e.target.value })}
        />

        <span className={styles.fieldLabel}>
          <T>Authentication</T>
        </span>
        <Select
          value={draft.auth}
          options={AUTH_OPTIONS}
          aria-label="Authentication"
          onChange={(auth) => {
            setSecret(undefined);
            update({ auth });
          }}
        />

        {draft.auth === "keyPair" && (
          <>
            <label htmlFor={keyId} className={styles.fieldLabel}>
              <T>Private key file</T>
            </label>
            <div className={styles.inlineRow}>
              <Input
                id={keyId}
                mono
                className={styles.grow}
                value={draft.keyFile}
                placeholder="~/.ssh/id_ed25519"
                onChange={(e) => update({ keyFile: e.target.value })}
              />
              <IconButton
                icon="folder-open"
                size="small"
                title="Browse…"
                aria-label="Browse private key file"
                disabled={!isTauri() || isRemoteWindow()}
                onClick={() => void browseKey()}
              />
            </div>
          </>
        )}

        {draft.auth !== "openSsh" && (
          <>
            <label htmlFor={secretId} className={styles.fieldLabel}>
              {draft.auth === "password" ? <T>Password</T> : <T>Passphrase</T>}
            </label>
            <div className={styles.fieldControl}>
              <Input
                id={secretId}
                type="password"
                value={secret ?? ""}
                placeholder={storedSecret && secret === undefined ? "Password already stored" : undefined}
                onChange={(e) => setSecret(e.target.value)}
              />
              <Checkbox
                checked={draft.saveSecret}
                onChange={(saveSecret) => update({ saveSecret })}
                label={draft.auth === "password" ? "Save password" : "Save passphrase"}
              />
            </div>
          </>
        )}

        <label htmlFor={proxyId} className={styles.fieldLabel}>
          <T>SSH proxy (ProxyJump)</T>
        </label>
        <Input
          id={proxyId}
          mono
          value={draft.proxyJump}
          placeholder="user@bastion:22"
          onChange={(e) => update({ proxyJump: e.target.value })}
        />

        <span className={styles.fieldLabel} />
        <div className={styles.fieldControl}>
          <div className={styles.inlineRow}>
            <Button
              size="small"
              disabled={!valid || testStatus.kind === "running" || !isTauri()}
              onClick={() => void runTest()}
            >
              <T>Test Connection</T>
            </Button>
            {testStatus.trustHost && (
              <Button size="small" onClick={() => void trustAndRetry()}>
                <T>Trust Host and Retry</T>
              </Button>
            )}
          </div>
          {testStatus.kind !== "idle" && (
            <span
              role="status"
              className={
                testStatus.kind === "ok"
                  ? styles.okText
                  : testStatus.kind === "error"
                    ? styles.errorText
                    : styles.hintText
              }
            >
              {testStatus.text}
            </span>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function HostCommandDialog({ host, onClose }: { host: SshConfigValid; onClose: () => void }) {
  const cmdId = useId();
  const [command, setCommand] = useState("");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<SshExecResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    if (!command.trim() || running) return;
    setRunning(true);
    setError(null);
    try {
      const ready = await ensureDeployHostsReady([host.id]);
      if (!ready) return;
      const res = await call(commands.sshExec(host.id, command, nextRequestId()));
      setResult(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  };

  const title = tx`Run Command on ${hostDisplayName(host)}`;
  const exitCode = result ? (result.code === null ? "-" : String(result.code)) : "";

  return (
    <Dialog
      open
      width={560}
      title={<>{title}</>}
      onClose={onClose}
      buttons={[
        { label: "Run", role: "default", disabled: running || !command.trim(), onClick: () => void run() },
        { label: "Close", role: "cancel" },
      ]}
    >
      <div className={styles.dialogBody}>
        <label htmlFor={cmdId} className={styles.fieldLabel}>
          <T>Command</T>
        </label>
        <textarea
          id={cmdId}
          className={styles.textarea}
          rows={3}
          autoFocus
          value={command}
          placeholder={tx("uname -a")}
          onChange={(e) => setCommand(e.target.value)}
        />
        {error && <div className={styles.errorText}>{error}</div>}
        {result && (
          <>
            <div className={styles.hintText}>{tx`Exit code: ${exitCode}`}</div>
            <pre className={styles.preBox}>
              {[result.stdout, result.stderr].filter(Boolean).join("\n") || tx("(no output)")}
            </pre>
          </>
        )}
      </div>
    </Dialog>
  );
}

function HostUploadDialog({ host, onClose }: { host: SshConfigValid; onClose: () => void }) {
  const localId = useId();
  const remoteId = useId();
  const [localPath, setLocalPath] = useState("");
  const [remoteDir, setRemoteDir] = useState("/tmp");
  const [replace, setReplace] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [status, setStatus] = useState<{ kind: "idle" | "ok" | "error"; text: string }>({ kind: "idle", text: "" });

  const browse = async () => {
    if (!isTauri() || isRemoteWindow()) return;
    const { open } = await import("@/platform/dialog");
    const picked = await open({ multiple: false, title: tx("Select File to Upload") });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (path) setLocalPath(path);
  };

  const upload = async () => {
    if (!localPath.trim() || !remoteDir.trim() || uploading) return;
    setUploading(true);
    setStatus({ kind: "idle", text: "" });
    try {
      const ready = await ensureDeployHostsReady([host.id]);
      if (!ready) return;
      const report = await call(
        commands.remoteUploadInto(
          { kind: "sftp", ssh: host.id },
          [localPath.trim()],
          remoteDir.trim(),
          replace,
          nextRequestId(),
        ),
      );
      if (report.errors.length > 0) {
        setStatus({ kind: "error", text: report.errors.map((e) => e.message).join("; ") });
      } else {
        setStatus({ kind: "ok", text: tx`Uploaded ${report.files} file(s)` });
      }
    } catch (e) {
      setStatus({ kind: "error", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setUploading(false);
    }
  };

  const title = tx`Upload File to ${hostDisplayName(host)}`;

  return (
    <Dialog
      open
      width={500}
      title={<>{title}</>}
      onClose={onClose}
      buttons={[
        {
          label: "Upload",
          role: "default",
          disabled: uploading || !localPath.trim() || !remoteDir.trim(),
          onClick: () => void upload(),
        },
        { label: "Close", role: "cancel" },
      ]}
    >
      <div className={styles.formGrid}>
        <label htmlFor={localId} className={styles.fieldLabel}>
          <T>Local file</T>
        </label>
        <div className={styles.inlineRow}>
          <Input
            id={localId}
            mono
            className={styles.grow}
            value={localPath}
            placeholder="Path to local file"
            onChange={(e) => setLocalPath(e.target.value)}
          />
          <IconButton
            icon="folder-open"
            size="small"
            title="Browse…"
            aria-label="Browse local file"
            disabled={!isTauri() || isRemoteWindow()}
            onClick={() => void browse()}
          />
        </div>
        <label htmlFor={remoteId} className={styles.fieldLabel}>
          <T>Target directory</T>
        </label>
        <Input
          id={remoteId}
          mono
          value={remoteDir}
          placeholder="/opt/app"
          onChange={(e) => setRemoteDir(e.target.value)}
        />
        <span className={styles.fieldLabel} />
        <Checkbox checked={replace} onChange={setReplace} label="Overwrite existing files" />
        {status.kind !== "idle" && (
          <>
            <span className={styles.fieldLabel} />
            <span className={status.kind === "ok" ? styles.okText : styles.errorText}>{status.text}</span>
          </>
        )}
      </div>
    </Dialog>
  );
}

function HostDiagnosticDialog({ host, onClose }: { host: SshConfigValid; onClose: () => void }) {
  const [loading, setLoading] = useState(true);
  const [report, setReport] = useState<SshDiagnosticResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const ready = await ensureDeployHostsReady([host.id]);
        if (!ready) {
          if (live) setError(tx("Connection cancelled"));
          return;
        }
        const res = await call(commands.sshDiagnose(host.id, nextRequestId()));
        if (live) setReport(res);
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => {
      live = false;
    };
  }, [host.id]);

  const title = tx`Host Diagnostic: ${hostDisplayName(host)}`;

  return (
    <Dialog open width={500} title={<>{title}</>} onClose={onClose} buttons={[{ label: "Close", role: "cancel" }]}>
      <div className={styles.dialogBody}>
        {loading ? (
          <span className={styles.hintText}>
            <T>Running diagnostics…</T>
          </span>
        ) : error ? (
          <span className={styles.errorText}>{error}</span>
        ) : (
          report && (
            <div className={styles.diagGrid}>
              <span className={styles.diagKey}>
                <T>SSH Connection</T>
              </span>
              <span className={styles.diagVal}>{report.sshOk ? tx("OK") : tx("Failed")}</span>
              <span className={styles.diagKey}>
                <T>SFTP Subsystem</T>
              </span>
              <span className={styles.diagVal}>{report.sftpOk ? tx("OK") : tx("Unavailable")}</span>
              <span className={styles.diagKey}>
                <T>Latency</T>
              </span>
              <span className={styles.diagVal}>{`${report.latencyMs} ms`}</span>
              <span className={styles.diagKey}>
                <T>Hostname</T>
              </span>
              <span className={styles.diagVal}>{report.hostname || "-"}</span>
              <span className={styles.diagKey}>
                <T>OS</T>
              </span>
              <span className={styles.diagVal}>{report.osInfo || "-"}</span>
              <span className={styles.diagKey}>
                <T>Uptime</T>
              </span>
              <span className={styles.diagVal}>{report.uptime || "-"}</span>
              <span className={styles.diagKey}>
                <T>Disk (/)</T>
              </span>
              <span className={styles.diagVal}>{report.disk || "-"}</span>
              <span className={styles.diagKey}>
                <T>Memory</T>
              </span>
              <span className={styles.diagVal}>{report.memory || "-"}</span>
            </div>
          )
        )}
      </div>
    </Dialog>
  );
}

export function HostManagementDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const hosts = useWorkflowSettings((s) => s.ssh.configs);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ mode: "add" } | { mode: "edit"; host: SshConfigValid } | null>(null);
  const [cmdHost, setCmdHost] = useState<SshConfigValid | null>(null);
  const [uploadHost, setUploadHost] = useState<SshConfigValid | null>(null);
  const [diagHost, setDiagHost] = useState<SshConfigValid | null>(null);

  const filtered = useMemo(() => hosts.filter((h) => matchesHost(h, query)), [hosts, query]);

  if (!open) return null;

  const persistHosts = async (next: SshConfigValid[]) => {
    setBusy(true);
    try {
      await saveSshConfigs(next);
    } catch (e) {
      notifications().notify({
        group: "run",
        level: "error",
        title: "Cannot save hosts",
        body: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveHost = async (config: SshConfigValid, secret: string | undefined) => {
    const exists = hosts.some((h) => h.id === config.id);
    const next = exists ? hosts.map((h) => (h.id === config.id ? config : h)) : [...hosts, config];
    setEditing(null);
    await persistHosts(next);
    if (secret !== undefined && isTauri()) {
      await commands.sshSetSecret(config.id, secret || null, config.saveSecret);
    }
  };

  const removeHost = async (h: SshConfigValid) => {
    const label = hostDisplayName(h);
    const ok = await confirm({
      title: "Delete Host",
      icon: "warning",
      message: tx`Delete host '${label}'?`,
      ok: "Delete",
    });
    if (!ok) return;
    await persistHosts(hosts.filter((x) => x.id !== h.id));
    if (isTauri()) await commands.sshSetSecret(h.id, null, false);
  };

  const testExisting = async (h: SshConfigValid) => {
    const ok = await ensureDeployHostsReady([h.id]);
    if (ok) {
      const hostName = hostDisplayName(h);
      notifications().notify({
        group: "run",
        level: "info",
        title: tx`Connected to ${hostName}`,
        userInitiated: true,
      });
    }
  };

  return (
    <>
      <Dialog
        open
        width={680}
        title="Host Management"
        onClose={onClose}
        footerStart={
          <Button size="small" icon="plus" disabled={busy} onClick={() => setEditing({ mode: "add" })}>
            <T>Add Host</T>
          </Button>
        }
        buttons={[{ label: "Close", role: "cancel" }]}
      >
        <div className={styles.dialogBody}>
          <SearchField
            value={query}
            onChange={setQuery}
            placeholder="Filter by host, name, or tag"
            aria-label="Filter by host, name, or tag"
          />
          <div className={styles.listBox} role="list" aria-label={tx("SSH hosts")}>
            {filtered.length === 0 ? (
              <div className={styles.tableEmpty}>
                <T>No SSH hosts configured.</T>
              </div>
            ) : (
              filtered.map((h) => (
                <div key={h.id} role="listitem" className={styles.listRow}>
                  <div className={styles.listMeta}>
                    <div className={styles.listTitle}>
                      <span>{h.name.trim() || sshLabel(h) || h.id}</span>
                      {h.tag.trim() && <span className={styles.tagBadge}>{h.tag.trim()}</span>}
                    </div>
                    <div className={styles.listSub}>
                      {sshLabel(h)}
                      {h.proxyJump.trim() ? `  via ${h.proxyJump.trim()}` : ""}
                    </div>
                  </div>
                  <div className={styles.rowActions}>
                    <Button size="small" onClick={() => void executeAction("ssh.startSession", h.id)}>
                      <T>Terminal</T>
                    </Button>
                    <Button size="small" onClick={() => setCmdHost(h)}>
                      <T>Command</T>
                    </Button>
                    <Button size="small" onClick={() => setUploadHost(h)}>
                      <T>Upload</T>
                    </Button>
                    <Button size="small" onClick={() => setDiagHost(h)}>
                      <T>Diagnostic</T>
                    </Button>
                    <IconButton
                      icon="refresh"
                      size="small"
                      title="Test Connection"
                      aria-label="Test Connection"
                      onClick={() => void testExisting(h)}
                    />
                    <IconButton
                      icon="edit"
                      size="small"
                      title="Edit host"
                      aria-label="Edit host"
                      disabled={busy}
                      onClick={() => setEditing({ mode: "edit", host: h })}
                    />
                    <IconButton
                      icon="trash"
                      size="small"
                      title="Delete host"
                      aria-label="Delete host"
                      disabled={busy}
                      onClick={() => void removeHost(h)}
                    />
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </Dialog>

      {editing && (
        <HostEditorDialog
          initial={editing.mode === "edit" ? editing.host : null}
          onClose={() => setEditing(null)}
          onSave={(cfg, secret) => void handleSaveHost(cfg, secret)}
        />
      )}
      {cmdHost && <HostCommandDialog host={cmdHost} onClose={() => setCmdHost(null)} />}
      {uploadHost && <HostUploadDialog host={uploadHost} onClose={() => setUploadHost(null)} />}
      {diagHost && <HostDiagnosticDialog host={diagHost} onClose={() => setDiagHost(null)} />}
    </>
  );
}

export function HostPickerDialog({
  open,
  selectedIds,
  onConfirm,
  onClose,
}: {
  open: boolean;
  selectedIds: readonly string[];
  onConfirm: (ids: string[]) => void;
  onClose: () => void;
}) {
  if (!open) return null;
  return <HostPickerDialogBody selectedIds={selectedIds} onConfirm={onConfirm} onClose={onClose} />;
}

function HostPickerDialogBody({
  selectedIds,
  onConfirm,
  onClose,
}: {
  selectedIds: readonly string[];
  onConfirm: (ids: string[]) => void;
  onClose: () => void;
}) {
  const hosts = useWorkflowSettings((s) => s.ssh.configs);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string[]>(() => [...selectedIds]);

  const filtered = useMemo(() => hosts.filter((h) => matchesHost(h, query)), [hosts, query]);

  const toggle = (id: string, on: boolean) => {
    setPicked((cur) => (on ? (cur.includes(id) ? cur : [...cur, id]) : cur.filter((x) => x !== id)));
  };

  return (
    <Dialog
      open
      width={500}
      title="Select Target Hosts"
      onClose={onClose}
      footerStart={
        <Button size="small" onClick={openHostsManager}>
          <T>Manage Hosts…</T>
        </Button>
      }
      buttons={[
        {
          label: "OK",
          role: "default",
          onClick: () => {
            onConfirm(picked);
            onClose();
          },
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.dialogBody}>
        <SearchField
          value={query}
          onChange={setQuery}
          placeholder="Filter by host, name, or tag"
          aria-label="Filter by host, name, or tag"
        />
        <div className={styles.listBox} role="list" aria-label={tx("Target hosts")}>
          {filtered.length === 0 ? (
            <div className={styles.tableEmpty}>
              <T>No matching SSH hosts.</T>
            </div>
          ) : (
            filtered.map((h) => (
              <div key={h.id} role="listitem" className={styles.listRow}>
                <Checkbox
                  checked={picked.includes(h.id)}
                  onChange={(on) => toggle(h.id, on)}
                  label={
                    <span className={styles.listTitle}>
                      <span>{hostDisplayName(h)}</span>
                      {h.tag.trim() && <span className={styles.tagBadge}>{h.tag.trim()}</span>}
                    </span>
                  }
                />
              </div>
            ))
          )}
        </div>
      </div>
    </Dialog>
  );
}
