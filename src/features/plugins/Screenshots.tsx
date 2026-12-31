/** A plugin's screenshots at the top of its Overview; one opens larger, with the others a key away. */
import { useEffect, useState } from "react";
import type { PluginScreenshot } from "@/bindings";
import { tx, useI18n } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { Dialog, IconButton } from "@/ui";
import { localizePluginText } from "./pluginMarkdown";
import styles from "./Screenshots.module.css";

/** Those already read, by listing: going back to a plugin doesn't read them again. */
const read = new Map<string, PluginScreenshot[]>();
const KEPT = 20;

function keep(key: string, shots: PluginScreenshot[]) {
  read.delete(key);
  read.set(key, shots);
  for (const old of read.keys()) {
    if (read.size <= KEPT) break;
    read.delete(old);
  }
}

/**
 * `installed`: from the plugin's own package. `market`: from the marketplace. `count` is known
 * beforehand, so the page doesn't move when they arrive.
 */
export type ScreenshotSource =
  | { kind: "installed"; id: string; version: string; count: number }
  | { kind: "market"; id: string; hash: string; count: number };

export function Screenshots({ source }: { source: ScreenshotSource }) {
  const key = source.kind === "market" ? source.hash : `${source.id} ${source.version}`;
  return <Strip key={key} cacheKey={key} source={source} />;
}

function Strip({ cacheKey, source }: { cacheKey: string; source: ScreenshotSource }) {
  const { kind, id } = source;
  // An installed plugin's files can change under the same version while it is developed.
  const [shots, setShots] = useState(kind === "market" ? (read.get(cacheKey) ?? null) : null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const locale = useI18n((s) => s.locale);
  const missing = shots === null;
  useEffect(() => {
    if (!missing) return;
    let active = true;
    call(kind === "market" ? commands.pluginMarketScreenshots(id) : commands.pluginScreenshots(id)).then(
      (found) => {
        if (kind === "market") keep(cacheKey, found);
        if (active) setShots(found);
      },
      (error: unknown) => {
        console.warn(`plugin ${id}: screenshots`, error);
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [missing, kind, id, cacheKey]);
  // They only add to the description: without them the page is complete.
  if (failed || shots?.length === 0) return null;
  if (!shots) {
    return (
      <div className={styles.strip} aria-hidden>
        {Array.from({ length: source.count }, (_, i) => (
          <span key={i} className={styles.placeholder} />
        ))}
      </div>
    );
  }
  const shown = shots.map((s) => ({
    src: `data:${s.mime};base64,${s.data}`,
    alt: localizePluginText(s.alt, s.altLocales, locale) ?? s.alt,
  }));
  return (
    <>
      <ul className={styles.strip} aria-label={tx("Screenshots")}>
        {shown.map((shot, i) => (
          <li key={shot.src}>
            <button type="button" className={styles.thumbnail} title={shot.alt} onClick={() => setOpen(i)}>
              <img src={shot.src} alt={shot.alt} />
            </button>
          </li>
        ))}
      </ul>
      {open !== null && <Preview shots={shown} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />}
    </>
  );
}

function Preview({
  shots,
  index,
  onIndex,
  onClose,
}: {
  shots: { src: string; alt: string }[];
  index: number;
  onIndex: (index: number) => void;
  onClose: () => void;
}) {
  const shot = shots[index];
  if (!shot) return null;
  const go = (to: number) => {
    if (to >= 0 && to < shots.length) onIndex(to);
  };
  return (
    <Dialog open popup dismissOnBackdrop aria-label={tx("Screenshots")} width="min(1100px, 92vw)" onClose={onClose}>
      <div
        className={styles.preview}
        onKeyDown={(event) => {
          if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
          const to = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: shots.length - 1 }[event.key];
          if (to === undefined) return;
          event.preventDefault();
          go(to);
        }}
      >
        <img className={styles.image} src={shot.src} alt={shot.alt} />
        <div className={styles.bar}>
          <p className={styles.caption} aria-live="polite">
            {shot.alt}
          </p>
          {shots.length > 1 && (
            <>
              <span className={styles.position}>{tx`${index + 1} of ${shots.length}`}</span>
              {/* Not `disabled` at the ends: the focused button would lose the arrow keys. */}
              <IconButton
                icon="chevron-left"
                size="small"
                title={tx("Previous Screenshot")}
                aria-label={tx("Previous Screenshot")}
                aria-disabled={index === 0}
                onClick={() => go(index - 1)}
              />
              <IconButton
                icon="chevron-right"
                data-autofocus=""
                size="small"
                title={tx("Next Screenshot")}
                aria-label={tx("Next Screenshot")}
                aria-disabled={index === shots.length - 1}
                onClick={() => go(index + 1)}
              />
            </>
          )}
          <IconButton icon="close" size="small" title={tx("Close")} aria-label={tx("Close")} onClick={onClose} />
        </div>
      </div>
    </Dialog>
  );
}
