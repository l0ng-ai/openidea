/** The table editor toolbar's Auto-Refresh button and its menu of intervals (IDEA's PageAutoRefreshGroup). */
import { useRef } from "react";
import clsx from "clsx";
import { Badge, IconButton, Menu, type MenuItem } from "@/ui";
import { tx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { promptInput } from "@/workbench/inputDialogs";
import {
  AUTO_REFRESH_INTERVALS,
  MAX_AUTO_REFRESH_SECONDS as max,
  autoRefreshLabel,
  parseAutoRefreshSeconds,
  pauseAutoRefresh,
  setAutoRefresh,
  useAutoRefresh,
} from "./autoRefresh";
import styles from "./Database.module.css";

async function askInterval(seconds: number): Promise<number | null> {
  const text = await promptInput({
    title: "Custom Update Interval",
    label: "Update interval in seconds",
    initial: seconds ? String(seconds) : "",
    validate: (value) =>
      parseAutoRefreshSeconds(value) === null ? tx`Enter a whole number of seconds from 1 to ${max}.` : null,
  });
  return text === null ? null : parseAutoRefreshSeconds(text);
}

export function AutoRefreshMenu({
  tabId,
  open,
  onOpenChange,
}: {
  tabId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const { seconds, paused } = useAutoRefresh(tabId);
  const interval = autoRefreshLabel(seconds);
  // A custom interval is listed among the others while it is the chosen one, as in IDEA.
  const intervals = [...new Set([...AUTO_REFRESH_INTERVALS, seconds])].sort((a, b) => a - b);
  const items: MenuItem[] = [
    ...(seconds ? [{ label: "Paused", checked: paused, run: () => pauseAutoRefresh(tabId, !paused) }] : []),
    ...intervals.map((s): MenuItem => ({
      label: autoRefreshLabel(s),
      checked: s === seconds,
      run: () => setAutoRefresh(tabId, s),
    })),
    { kind: "separator" },
    {
      label: "Custom…",
      run: () => void askInterval(seconds).then((custom) => custom !== null && setAutoRefresh(tabId, custom)),
    },
  ];
  const title = !seconds
    ? "Auto-Refresh"
    : paused
      ? tx`Auto-Refresh: ${interval} (paused)`
      : tx`Auto-Refresh: ${interval}`;
  return (
    <span className={clsx(styles.autoRefresh, !!seconds && styles.autoRefreshOn)}>
      <IconButton
        ref={button}
        icon="clock"
        title={title}
        shortcut={shortcutLabel("db.autoRefresh")}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      />
      {!!seconds && (
        <Badge dot tone={paused ? "warning" : "success"} className={styles.autoRefreshDot}>
          {paused ? tx("Paused") : interval}
        </Badge>
      )}
      <Menu open={open} anchor={button} items={items} onClose={() => onOpenChange(false)} aria-label="Auto-Refresh" />
    </span>
  );
}
