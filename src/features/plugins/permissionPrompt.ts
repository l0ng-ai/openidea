import type { Prompt } from "@/bindings";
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

/** Resolves with the host's answer key, or null when refused. */
export async function askPluginPermission(
  pluginId: string,
  prompt: Extract<Prompt, { kind: "netPermission" | "programPermission" }>,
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
    if (prompt.kind === "programPermission") {
      return (await confirmProgram(name, prompt.path, controller.signal)) ? ["allow"] : null;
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
