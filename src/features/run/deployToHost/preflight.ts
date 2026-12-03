/**
 * Interactive SSH preflight for Deploy to Host: ensures every target host is connected
 * before the background deployment starts, prompting to trust unknown host keys or enter
 * missing/rejected passwords and passphrases via native dialogs.
 */
import { tx, txTemplate } from "@/platform/i18n";
import { call, commands, IpcError, isTauri } from "@/platform/ipc";
import { sshLabel, type SshConfigValid } from "@/platform/remoteSettings";
import { workflowSettings } from "@/platform/workflowSettings";
import { notifications } from "@/workbench/contributions";
import { promptInput } from "@/workbench/inputDialogs";
import { confirm } from "@/workbench/messages";

export type PreflightRemedy = "trustHost" | "secret" | null;

export function preflightRemedy(message: string, auth: SshConfigValid["auth"]): PreflightRemedy {
  if (/^Unknown SSH host key/.test(message)) return "trustHost";
  if (/^SSH (password|key passphrase) required|passphrase required|^cannot decrypt SSH key/.test(message)) {
    return "secret";
  }
  if (/^SSH authentication failed/.test(message)) return auth === "openSsh" ? null : "secret";
  return null;
}

export interface PreflightDeps {
  isTauri: () => boolean;
  configs: () => readonly SshConfigValid[];
  connect: (id: string) => Promise<unknown>;
  trustHost: (id: string) => Promise<unknown>;
  setSecret: (id: string, secret: string, save: boolean) => Promise<unknown>;
  confirmTrust: (message: string) => Promise<boolean>;
  askSecret: (message: string, label: string) => Promise<string | null>;
  notifyError: (title: string, body: string) => void;
}

const defaultDeps: PreflightDeps = {
  isTauri,
  configs: () => workflowSettings().ssh.configs,
  connect: (id) => call(commands.sshConnect(id)),
  trustHost: (id) => call(commands.sshTrustHost(id)),
  setSecret: (id, secret, save) => commands.sshSetSecret(id, secret, save),
  confirmTrust: (message) =>
    confirm({
      title: "Unknown SSH Host",
      icon: "warning",
      message: `${message}. ${tx("The authenticity of the host cannot be established. Trust it and add the key to ~/.ssh/known_hosts?")}`,
      ok: "Trust and Connect",
    }),
  askSecret: (message, label) =>
    promptInput({
      title: "SSH Authentication",
      label: `${label}: ${message}`,
      secret: true,
      keepWhitespace: true,
      okLabel: tx("Connect"),
      validate: (v) => (v ? null : "Value must not be empty"),
    }),
  notifyError: (title, body) =>
    notifications().notify({
      group: "run",
      level: "error",
      title,
      body,
      userInitiated: true,
    }),
};

export async function ensureDeployHostsReady(
  hostIds: readonly string[],
  deps: PreflightDeps = defaultDeps,
): Promise<boolean> {
  if (!deps.isTauri()) return true;
  const unique = [...new Set(hostIds.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) return true;
  const configs = deps.configs();

  for (const id of unique) {
    const config = configs.find((c) => c.id === id);
    if (!config) {
      deps.notifyError(tx("Deployment failed"), txTemplate(`SSH host '${id}' was not found.`));
      return false;
    }
    const label = config.name.trim() || sshLabel(config) || id;
    let trusted = false;
    for (let attempt = 0; ; attempt++) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- retries on this host depend on interactive prompts
        await deps.connect(id);
        break;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        const remedy = attempt < 4 && e instanceof IpcError ? preflightRemedy(message, config.auth) : null;
        if (remedy === "trustHost" && !trusted) {
          // oxlint-disable-next-line no-await-in-loop -- user decision gates trusting the key
          if (!(await deps.confirmTrust(message))) return false;
          // oxlint-disable-next-line no-await-in-loop -- host must be trusted before retry
          await deps.trustHost(id);
          trusted = true;
        } else if (remedy === "secret") {
          // oxlint-disable-next-line no-await-in-loop -- credential prompt gates retry
          const secret = await deps.askSecret(message, label);
          if (!secret) return false;
          // oxlint-disable-next-line no-await-in-loop -- credential must be stored before retry
          await deps.setSecret(id, secret, config.saveSecret);
        } else {
          deps.notifyError(txTemplate(`Cannot connect to ${label}`), message);
          return false;
        }
      }
    }
  }
  return true;
}
