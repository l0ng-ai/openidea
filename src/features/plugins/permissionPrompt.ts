import type { ProgramChange, Prompt } from "@/bindings";
import { tx } from "@/platform/i18n";
import { isRemoteWindow } from "@/platform/remote";
import { ask, confirm } from "@/workbench/messages";
import { usePlugins } from "./store";

/** Settings and runtime requests must show the same executable warning. */
export function confirmProgram(name: string, selected: string | null, signal?: AbortSignal) {
  const message =
    selected === null
      ? tx("Revalidate the default executable? If it is unavailable, this permission will be revoked.")
      : isRemoteWindow()
        ? tx`Allow ${name} to run ${selected} on the remote host? This is equivalent to running arbitrary code on that host.`
        : tx`Allow ${name} to run ${selected}? This is equivalent to running arbitrary code on this machine.`;
  return confirm({
    title: tx("Approve plugin executable"),
    message,
    ok: tx("Allow"),
    focusCancel: true,
    icon: "warning",
    signal,
  });
}

export async function confirmProgramChange(name: string, change: ProgramChange, signal?: AbortSignal) {
  const date = (ms: number | null) => (ms === null ? tx("Unknown") : new Date(ms).toLocaleString());
  const describe = (bytes: number | null, modified: number | null) => {
    if (bytes === null) return tx("Unknown");
    const size = bytes.toLocaleString();
    const time = date(modified);
    return tx`${size} bytes · modified ${time}`;
  };
  const { path, capability } = change;
  const scope = change.project ? tx("Project") : tx("Global");
  const approved = date(change.approvedMs);
  const previous = describe(change.previousSize, change.previousModifiedMs);
  const current = describe(change.size, change.modifiedMs);
  const answer = await ask({
    title: tx("Approve plugin executable"),
    body: [
      tx`${name} · ${capability} (${scope})`,
      tx`${path} changed since you approved it.`,
      "",
      tx`Approved on ${approved}`,
      tx`Previous file · ${previous}`,
      tx`New file · ${current}`,
      "",
      isRemoteWindow()
        ? tx("Allowing this version is equivalent to running arbitrary code on the remote host.")
        : tx("Allowing this version is equivalent to running arbitrary code on this machine."),
    ].join("\n"),
    buttons: [
      { id: "allow", label: tx("Allow new version"), primary: true },
      { id: "cancel", label: tx("Deny") },
    ],
    focusCancel: true,
    icon: "warning",
    signal,
    verbatim: true,
  });
  return answer.button === "allow";
}

/** Resolves with the host's answer key, or null when refused. */
export async function askPluginPermission(
  pluginId: string,
  prompt: Extract<Prompt, { kind: "netPermission" | "sshPermission" | "programPermission" | "programChanged" }>,
  signal: AbortSignal,
): Promise<string[] | null> {
  if (document.visibilityState === "hidden") return null;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const visibilityChanged = () => {
    if (document.visibilityState === "hidden") controller.abort();
  };
  signal.addEventListener("abort", abort);
  document.addEventListener("visibilitychange", visibilityChanged);
  if (signal.aborted) controller.abort();
  const name = usePlugins.getState().plugins.find((p) => p.id === pluginId)?.name ?? pluginId;
  try {
    if (prompt.kind === "programChanged") {
      return (await confirmProgramChange(name, prompt.change, controller.signal)) ? ["allow"] : null;
    }
    if (prompt.kind === "programPermission") {
      return (await confirmProgram(name, prompt.path, controller.signal)) ? ["allow"] : null;
    }
    if (prompt.kind === "sshPermission") {
      const target = prompt.label && prompt.label !== prompt.name ? `${prompt.name} (${prompt.label})` : prompt.name;
      const scope =
        prompt.allowExec && prompt.allowSftp
          ? tx("This allows the plugin to run commands and transfer files over SFTP on this host.")
          : prompt.allowExec
            ? tx("This allows the plugin to run commands on this host.")
            : tx("This allows the plugin to transfer and manage files over SFTP on this host.");
      const r = await ask({
        title: tx`Allow ${name} to use SSH host ${target}?`,
        body: [
          scope,
          " ",
          tx(
            "OpenIDEA uses your saved SSH configuration and keychain without sharing passwords or private keys with the plugin.",
          ),
          " ",
          prompt.sessionOnly
            ? tx`This allows ${target} until the remote session ends.`
            : tx`"Always allow" remembers ${target}; revoke it any time in the plugin's permissions.`,
        ],
        buttons: prompt.sessionOnly
          ? [
              { id: "session", label: tx("Allow for this session") },
              { id: "deny", label: tx("Deny"), primary: true },
            ]
          : [
              { id: "once", label: tx("Allow once") },
              { id: "always", label: tx("Always allow") },
              { id: "deny", label: tx("Deny"), primary: true },
            ],
        focusCancel: true,
        cancel: false,
        icon: "warning",
        signal: controller.signal,
      });
      return r.button === "session" || r.button === "once" || r.button === "always" ? [r.button] : null;
    }
    const { host, sessionOnly } = prompt;
    const r = await ask({
      title: tx`Allow ${name} to connect to ${host}?`,
      body: [
        tx("The host is not in the plugin's declared permissions."),
        " ",
        tx("This allows this exact host on any port; subdomains need separate permission."),
        " ",
        sessionOnly
          ? tx`This allows ${host} until the remote session ends.`
          : tx`"Always allow" remembers ${host}; revoke it any time in the plugin's permissions.`,
      ],
      buttons: sessionOnly
        ? [
            { id: "session", label: tx("Allow for this session") },
            { id: "deny", label: tx("Deny"), primary: true },
          ]
        : [
            { id: "once", label: tx("Allow once") },
            { id: "always", label: tx("Always allow") },
            { id: "deny", label: tx("Deny"), primary: true },
          ],
      cancel: false,
      icon: "question",
      signal: controller.signal,
    });
    return r.button === "session" || r.button === "once" || r.button === "always" ? [r.button] : null;
  } finally {
    signal.removeEventListener("abort", abort);
    document.removeEventListener("visibilitychange", visibilityChanged);
  }
}
