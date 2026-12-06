/**
 * "rust-analyzer is not installed — Install": when a language server reports
 * `missing`, offer a one-click install when the IDE can install it, else how to
 * set it up yourself. Uses the same notification key as the generic code-insight
 * notice so it replaces it.
 */
import { writeClipboardText } from "@/platform/clipboard";
import { executeAction } from "@/platform/actions";
import { onIdeEvent } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import { expiredKey } from "./expired";
import { jdkRequiredKey } from "./jdk";
import { installTool, refreshTools, SETTINGS_PAGE_ID, toolByName, useTools } from "./store";
import { tx } from "@/platform/i18n";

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
  const position = tool.alternatives.indexOf(name);
  if (position > 0 && tool.alternatives.slice(0, position).some((n) => offered.has(n))) return false;
  const formatter = purpose === "formatter" || tool.kind === "formatter";
  // An installed alternative (typescript-language-server for vtsls) already serves these files.
  const served = useTools
    .getState()
    .tools.some(
      (t) =>
        t.name !== name &&
        t.kind === tool.kind &&
        t.status !== "missing" &&
        (!tool.alternatives.length || tool.alternatives.includes(t.name)) &&
        t.languages.some((l) => tool.languages.includes(l)),
    );
  if (!formatter && !refactoring && served) return false;
  // Installable tools get a one-click install; the rest (language servers) are
  // set up by the user, and the language definition's hint says how.
  const installable = tool.canInstall;
  const key = missingKey(name);
  const langs = tool.languages.length ? tool.languages.join(", ") : "these files";
  notifications().notify({
    group: "tools",
    level: "warning",
    title: tx`${tool.displayName} is not installed`,
    body: refactoring
      ? installable
        ? tx`${refactoring} needs ${tool.displayName}. Install it via ${tool.installMethod}?`
        : tx`${refactoring} needs ${tool.displayName}, which the IDE does not install.`
      : formatter
        ? installable
          ? tx`Reformat Code needs ${tool.displayName}. Install it via ${tool.installMethod}?`
          : tx`Reformat Code needs ${tool.displayName}, which the IDE does not install.`
        : installable
          ? tx`Code insight for ${langs} needs ${tool.command}. Install it via ${tool.installMethod}?`
          : tx`Code insight for ${langs} needs ${tool.command}, which the IDE does not install.`,
    key,
    sticky,
    actions: [
      ...(installable ? [{ label: "Install", run: () => void installTool(name, { notificationKey: key }) }] : []),
      ...(tool.installHint
        ? [{ label: "Copy Setup Command", run: () => void writeClipboardText(tool.installHint!) }]
        : []),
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
    const key = `lsp-warning-${e.name}-${e.installTool}`;
    if (prompted.has(key)) return;
    prompted.add(key);
    void (async () => {
      if (!useTools.getState().loaded) await refreshTools();
      const tool = toolByName(e.installTool);
      notifications().notify({
        group: "lsp",
        level: "warning",
        title: e.name,
        body: tx(e.message),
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
