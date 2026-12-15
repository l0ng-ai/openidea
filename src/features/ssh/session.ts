/** Tools › Start SSH Session…: pick an SSH configuration and open a shell on it in a terminal tab. */
import { Channel } from "@tauri-apps/api/core";
import type { TerminalInfo } from "@/bindings";
import { openPopup, type ListPopupItem } from "@/editor/lsp/popupStore";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, callDesktop, commands } from "@/platform/ipc";
import { sshSessionConfigs, sshSessionName } from "@/platform/sshSessions";
import { sshLabel, type SshConfigValid } from "@/platform/remoteSettings";
import { workflowSettings } from "@/platform/workflowSettings";
import { notifications } from "@/workbench/contributions";
import { promptInput } from "@/workbench/inputDialogs";
import { confirm } from "@/workbench/messages";

export const SSH_SETTINGS_PAGE = "tools.sshConfigurations";

/** Rows of the chooser: one per configuration, then a way to edit them. */
export function sessionItems(
  configs: readonly SshConfigValid[],
  start: (id: string) => void,
  configure: () => void,
): ListPopupItem[] {
  const items: ListPopupItem[] = configs.map((c) => {
    const label = sshLabel(c);
    return {
      id: c.id,
      label: sshSessionName(c),
      detail: c.name.trim() && label !== c.name ? label : undefined,
      icon: "terminal",
      disabled: c.host.trim() ? null : tx("No host"),
      run: () => start(c.id),
    };
  });
  items.push({
    id: "<configure>",
    label: tx(configs.length ? "Edit SSH Configurations…" : "No SSH configurations. Add one…"),
    icon: "settings",
    run: configure,
  });
  return items;
}

type SshRemedy = "trustHost" | "secret" | null;

/** What a failed connection needs from the user. */
export function sshRemedy(message: string, auth: SshConfigValid["auth"]): SshRemedy {
  if (/^Unknown SSH host key/.test(message)) return "trustHost";
  if (/^SSH (password|key passphrase) required|^cannot decrypt SSH key/.test(message)) return "secret";
  // With OpenSSH config + agent there is nothing to type unless a key is encrypted.
  if (/^SSH authentication failed/.test(message)) return auth === "openSsh" ? null : "secret";
  return null;
}

export interface ConnectDeps {
  open: (id: string, cwd: string | null, cols: number, rows: number, output: Channel<string>) => Promise<TerminalInfo>;
  confirmTrust: (message: string) => Promise<boolean>;
  askSecret: (message: string) => Promise<string | null>;
  trustHost: (id: string) => Promise<unknown>;
  setSecret: (id: string, secret: string, save: boolean) => Promise<unknown>;
}

const defaultDeps: ConnectDeps = {
  open: (id, cwd, cols, rows, output) => {
    // A channel is unusable once a failed attempt dropped it on the backend; each attempt gets its own.
    const attempt = new Channel<string>();
    attempt.onmessage = (chunk) => output.onmessage(chunk);
    return call(commands.sshOpenTerminal(id, cwd, cols, rows, attempt));
  },
  confirmTrust: (message) =>
    confirm({
      title: "Unknown SSH Host",
      icon: "warning",
      message: `${message}. ${tx("The authenticity of the host cannot be established. Trust it and add the key to ~/.ssh/known_hosts?")}`,
      ok: "Trust and Connect",
    }),
  askSecret: (message) =>
    promptInput({
      title: "SSH Authentication",
      label: message,
      secret: true,
      keepWhitespace: true,
      okLabel: tx("Connect"),
      validate: (v) => (v ? null : "Value must not be empty"),
    }),
  // The connection this session retries was opened by the desktop's `ssh_open_terminal`, so
  // the host key it left pending lives in the desktop's SshManager — also in a remote window,
  // whose server answers `ssh_trust_host` for its own connections (#9993).
  trustHost: (id) => callDesktop("ssh_trust_host", { id }),
  setSecret: (id, secret, save) => callDesktop("ssh_set_secret", { id, secret, save }),
};

/**
 * Opens a shell on configuration `config` with the built-in client, in remote folder `cwd` when
 * given. When the
 * host key is unknown or a password / passphrase is missing or wrong, asks for
 * it and retries; other errors, and declined prompts, rethrow.
 */
export async function openSshTerminal(
  config: SshConfigValid,
  cwd: string | null,
  cols: number,
  rows: number,
  output: Channel<string>,
  deps: ConnectDeps = defaultDeps,
): Promise<TerminalInfo> {
  let trusted = false;
  for (let attempt = 0; ; attempt++) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- each retry depends on the failure of the previous attempt
      return await deps.open(config.id, cwd, cols, rows, output);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const remedy = attempt < 4 ? sshRemedy(message, config.auth) : null;
      if (remedy === "trustHost" && !trusted) {
        // oxlint-disable-next-line no-await-in-loop -- declining the trust prompt must abort before the host is trusted
        if (!(await deps.confirmTrust(message))) throw e;
        // oxlint-disable-next-line no-await-in-loop -- the host must be trusted before the connection is retried
        await deps.trustHost(config.id);
        trusted = true;
      } else if (remedy === "secret") {
        // oxlint-disable-next-line no-await-in-loop -- the secret prompt answers this specific failure
        const secret = await deps.askSecret(message);
        if (!secret) throw e;
        // oxlint-disable-next-line no-await-in-loop -- the credential must be saved before the connection is retried
        await deps.setSecret(config.id, secret, config.saveSecret);
      } else throw e;
    }
  }
}

/** The `ssh.startSession` argument: a configuration id, or `{ id, cwd }` to start in a remote folder. */
export function sessionArg(arg: unknown): { id: string | null; cwd: string | null } {
  if (typeof arg === "string") return { id: arg || null, cwd: null };
  if (!arg || typeof arg !== "object") return { id: null, cwd: null };
  const { id, cwd } = arg as { id?: unknown; cwd?: unknown };
  return { id: typeof id === "string" && id ? id : null, cwd: typeof cwd === "string" && cwd ? cwd : null };
}

export interface SshSessionRequest {
  id: string;
  cwd?: string | null;
  command?: string;
  title?: string;
}

export async function startSshSession(
  arg: string | SshSessionRequest,
  cwdOrDeps: string | null | ConnectDeps = null,
  depsOrWrite: ConnectDeps | ((terminalId: number, data: string) => Promise<unknown>) = (terminalId, data) =>
    call(commands.termWrite(terminalId, data)),
  maybeWrite: (terminalId: number, data: string) => Promise<unknown> = (terminalId, data) =>
    call(commands.termWrite(terminalId, data)),
) {
  const req: SshSessionRequest = typeof arg === "string" ? { id: arg } : arg;
  const cwd = typeof cwdOrDeps === "string" || cwdOrDeps === null ? cwdOrDeps : (req.cwd ?? null);
  const deps =
    typeof cwdOrDeps === "object" && cwdOrDeps !== null
      ? cwdOrDeps
      : typeof depsOrWrite === "object"
        ? depsOrWrite
        : defaultDeps;
  const write = typeof depsOrWrite === "function" ? depsOrWrite : maybeWrite;
  const config = (await sshSessionConfigs()).find((c) => c.id === req.id);
  if (!config) {
    notifications().notify({
      level: "error",
      title: tx("Cannot start SSH session"),
      body: tx("SSH configuration not found"),
      group: "tools",
    });
    return;
  }
  const initialCommand = req.command?.trim();
  await executeAction("terminal.runCommand", {
    name: req.title?.trim() || sshSessionName(config),
    ssh: true,
    // The session's PTY is opened by the desktop (`ssh_open_terminal` is a desktop command):
    // even in a remote window its input and close must reach the desktop (#9993).
    desktopPty: true,
    spawn: async (cols: number, rows: number, output: Channel<string>) => {
      const info = await openSshTerminal(config, cwd, cols, rows, output, deps);
      if (initialCommand) {
        setTimeout(() => {
          void write(info.id, `${initialCommand}\r`).catch(() => {});
        }, 80);
      }
      return info;
    },
  });
}

export async function chooseSshSession() {
  const items = sessionItems(
    await sshSessionConfigs(),
    (id) => void startSshSession(id),
    () => void executeAction("file.settings", SSH_SETTINGS_PAGE),
  );
  openPopup({
    kind: "list",
    anchor: { x: window.innerWidth / 2 - 200, y: 96 },
    title: tx("Start SSH Session"),
    items,
  });
}

export function browseSshHost(id: string) {
  void executeAction("deployment.browseRemoteHost", `ssh:${id}`);
}

export function chooseSshHostToBrowse() {
  const items = sessionItems(
    workflowSettings().ssh.configs,
    (id) => browseSshHost(id),
    () => void executeAction("file.settings", SSH_SETTINGS_PAGE),
  ).map((item) => (item.id === "<configure>" ? item : { ...item, icon: "folder" as const }));
  openPopup({
    kind: "list",
    anchor: { x: window.innerWidth / 2 - 200, y: 96 },
    title: tx("Browse SSH Host"),
    items,
  });
}
