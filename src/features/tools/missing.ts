/**
 * "rust-analyzer is not installed — Install": when a language server reports
 * `missing` and we know how to install it, offer a one-click install that
 * restarts the server when done. Uses the same notification key as the
 * generic code-insight notice so it replaces it.
 */
import { executeAction } from "@/platform/actions";
import { onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { toolsBackend } from "./backend";
import { expiredKey } from "./expired";
import { VUE_LANGUAGE_SERVER, WEB_LS } from "./serverChoice";
import { isCustomServer } from "./serverConfig";
import { jdkRequiredKey } from "./jdk";
import { installTool, refreshTools, SETTINGS_PAGE_ID, toolByName, useTools } from "./store";
import { tx, txTemplate } from "@/platform/i18n";

export const missingKey = (name: string) => `lsp-missing-${name}`;

/** What the tool is offered for: code insight, Reformat Code, or the refactoring with this (translated) label. */
export type InstallPurpose = "codeInsight" | "formatter" | { refactoring: string };

/**
 * `offered`: servers already offered for install. A fallback of one of them (pyright
 * after basedpyright) stays quiet: installing the first is enough, and the Language
 * Servers… page offers the others. So does a companion server (pylsp-rope's refactorings),
 * until one of its refactorings is invoked.
 */
export async function promptInstall(
  name: string,
  sticky = true,
  offered: ReadonlySet<string> = new Set(),
  purpose: InstallPurpose = "codeInsight",
): Promise<boolean> {
  if (!useTools.getState().loaded) await refreshTools();
  const tool = toolByName(name);
  const refactoring = typeof purpose === "object" ? purpose.refactoring : null;
  if (!tool || tool.status !== "missing" || (tool.companion && !refactoring)) return false;
  const key = missingKey(name);
  const displayName = tx(tool.displayName);
  if (!tool.canInstall) {
    // An action the user invoked still says what it needs when the IDE can't install it here.
    if (!refactoring && !tool.nodeDownload && name !== "node-runtime") return false;
    notifications().notify({
      group: "tools",
      level: "warning",
      title: tx`${displayName} is not installed`,
      body: !refactoring
        ? tx(tool.unavailableReason ?? "")
        : tool.unavailableReason
          ? tx`${refactoring} needs ${tool.displayName}: ${tool.unavailableReason}`
          : (tool.installHint ?? undefined),
      key,
      sticky,
      actions: [{ label: "Language Servers…", run: () => void executeAction("file.settings", SETTINGS_PAGE_ID) }],
    });
    return true;
  }
  const { tools } = useTools.getState();
  // A fallback several languages share (web-ls) stands in more chains than its own `alternatives`.
  const chains = tools.map((t) => t.alternatives).filter((chain) => chain.includes(name));
  if (chains.some((chain) => chain.slice(0, chain.indexOf(name)).some((n) => offered.has(n)))) return false;
  const formatter = purpose === "formatter" || tool.kind === "formatter";
  // An installed alternative (typescript-language-server for vtsls) already serves these files, and
  // so does a server the user added for them where the main server has no fallbacks.
  const configured = useProject.getState().settings?.languageServers;
  const addedByUser = (server: string) =>
    isCustomServer(configured?.[server]) && configured?.[server]?.enabled !== false;
  // web-ls is an optional second choice: having it as the only fallback changes nothing here.
  const noFallbacks = tool.alternatives.every((n) => n === name || n === WEB_LS);
  const served = tools.some(
    (t) =>
      t.name !== name &&
      t.kind === tool.kind &&
      (t.status !== "missing" || (offered.has(t.name) && tool.languages.every((l) => t.languages.includes(l)))) &&
      (!tool.alternatives.length ||
        chains.some((chain) => chain.includes(t.name)) ||
        (noFallbacks && addedByUser(t.name))) &&
      t.languages.some((l) => tool.languages.includes(l)),
  );
  // vtsls and linters also handle .vue files, but neither supplies the Vue plugin; web-ls needs none.
  const vueServed = tools.some((t) => t.name === WEB_LS && t.status !== "missing");
  if (!formatter && !refactoring && served && (name !== VUE_LANGUAGE_SERVER || vueServed)) return false;
  const langs = tool.languages.length ? tool.languages.join(", ") : "these files";
  notifications().notify({
    group: "tools",
    level: "warning",
    title: tx`${displayName} is not installed`,
    body:
      name === "node-runtime"
        ? tx("Download Node.js (30–60 MB)")
        : tool.nodeDownload && tool.nodeDownload.reason !== "upgrade"
          ? tx("Also downloads Node.js (30–60 MB) for IDE tools only.")
          : refactoring
            ? tx`${refactoring} needs ${tool.displayName}. Install it via ${tool.installMethod}?`
            : formatter
              ? tx`Reformat Code needs ${tool.displayName}. Install it via ${tool.installMethod}?`
              : tx`Code insight for ${langs} needs ${tool.command}. Install it via ${tool.installMethod}?`,
    key,
    sticky,
    actions: [
      { label: "Install", run: () => void installTool(name, { notificationKey: key }) },
      { label: "Language Servers…", run: () => void executeAction("file.settings", SETTINGS_PAGE_ID) },
    ],
  });
  return true;
}

export function installMissingServerPrompts(): () => void {
  const prompted = new Set<string>();
  const offered = new Set<string>();
  // One at a time: a missing server's fallback reports missing right after it, and
  // must see whether the server's own notice went up.
  let queue = Promise.resolve();
  return onIdeEvent("languageServer", (e) => {
    if (e.status === "misconfigured") {
      // The server may still be installed after its runtime was removed.
      void toolsBackend()
        .list([e.name])
        .then(([tool]) => {
          if (tool?.status === "installed" && tool.nodeDownload?.reason === "missing")
            return promptInstall("node-runtime");
        })
        .catch(() => {});
      return;
    }
    if (e.status !== "missing" || prompted.has(e.name)) return;
    prompted.add(e.name);
    // Async on purpose: lands after the synchronous generic notice and replaces it.
    queue = queue
      .then(async () => {
        if (await promptInstall(e.name, true, offered)) offered.add(e.name);
      })
      .catch(() => {});
  });
}

/**
 * A server that starts after all (installed from the Language Servers page, given a JDK,
 * updated) takes down the balloons that said it could not.
 */
export function installServerReadyExpiry(): () => void {
  return onIdeEvent("languageServer", (e) => {
    if (e.status !== "ready") return;
    for (const key of [missingKey(e.name), jdkRequiredKey(e.name), expiredKey(e.name)]) notifications().expire?.(key);
  });
}

/** A system server that lacks a capability can be replaced by the managed tool. */
export function installServerWarningPrompts(): () => void {
  const prompted = new Set<string>();
  return onIdeEvent("languageServerWarning", (e) => {
    const key = e.installTool ? `lsp-warning-${e.name}-${e.installTool}` : `lsp-warning-${e.name}-${e.message}`;
    if (prompted.has(key)) return;
    prompted.add(key);
    void (async () => {
      if (!useTools.getState().loaded) await refreshTools();
      const tool = toolByName(e.installTool);
      notifications().notify({
        group: "lsp",
        level: "warning",
        title: e.name,
        body: txTemplate(e.message),
        key,
        sticky: true,
        actions: [
          ...(tool?.canInstall
            ? [{ label: "Install", run: () => void installTool(e.installTool, { notificationKey: key }) }]
            : []),
          { label: "Language Servers…", run: () => void executeAction("file.settings", SETTINGS_PAGE_ID) },
        ],
      });
    })();
  });
}
