/**
 * Sanitized Markdown rendering and UI-locale text selection for plugin Overview
 * and What's New panels.
 */
import { useMemo, useSyncExternalStore, type MouseEvent } from "react";
import clsx from "clsx";
import { openExternalUrl } from "@/platform/openUrl";
import { pickCatalogTag } from "./pluginText";
import styles from "./PluginsPage.module.css";

type Parser = typeof import("./pluginMarkdownParser");

let parser: Parser | null = null;
let loading: Promise<Parser> | null = null;
const readyListeners = new Set<() => void>();

export function loadPluginMarkdown(): Promise<Parser> {
  return (loading ??= import("./pluginMarkdownParser").then((m) => {
    parser = m;
    readyListeners.forEach((l) => l());
    return m;
  }));
}

function subscribeReady(cb: () => void) {
  readyListeners.add(cb);
  if (!parser) void loadPluginMarkdown().catch(() => {});
  return () => void readyListeners.delete(cb);
}

/** Picks the translation matching `locale` from `locales`, falling back to `base`. */
export function localizePluginText(
  base: string | null | undefined,
  locales: Partial<Record<string, string>> | null | undefined,
  locale: string,
): string | null {
  const fallback = base ?? null;
  if (!locales) return fallback;
  const tags = Object.keys(locales).filter((k) => typeof locales[k] === "string");
  if (tags.length === 0) return fallback;
  const tag = pickCatalogTag(tags, locale);
  return tag ? (locales[tag] ?? fallback) : fallback;
}

function handleLinkClick(e: MouseEvent<HTMLDivElement>) {
  const link = (e.target as HTMLElement).closest("a");
  if (!link) return;
  e.preventDefault();
  const href = link.getAttribute("href")?.trim() ?? "";
  if (/^(?:https?:|mailto:)/i.test(href)) {
    void openExternalUrl(href).catch(() => {});
  }
}

export function PluginMarkdown({ text, className }: { text: string; className?: string }) {
  const ready = useSyncExternalStore(subscribeReady, () => parser !== null);
  const trimmed = text.trim();
  const html = useMemo(() => (ready && parser ? parser.renderPluginMarkdown(trimmed) : null), [ready, trimmed]);

  if (!trimmed) return null;
  if (html === null) {
    return <div className={clsx(styles.markdown, styles.markdownPlain, className)}>{trimmed}</div>;
  }
  return (
    <div
      className={clsx(styles.markdown, className)}
      onClick={handleLinkClick}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
