import { useCallback, useEffect, useState } from "react";
import { onEditorEvent } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri, type ParsedImageVector } from "@/platform/ipc";
import { IconButton, Select, Spinner, T, type SelectOption } from "@/ui";
import { editorService } from "@/workbench/contributions";
import styles from "./AndroidPreview.module.css";

type BackdropMode = "checker" | "dark" | "light";

const BACKDROP_OPTIONS: SelectOption[] = [
  { value: "checker", label: "Checkerboard" },
  { value: "dark", label: "Dark" },
  { value: "light", label: "Light" },
];

const SIZE_OPTIONS: SelectOption[] = ["96", "160", "256", "384"].map((v) => ({
  value: v,
  label: tx`${v} px`,
}));

function formatNum(value: number | null): string {
  return value !== null ? String(Math.round(value)) : "?";
}

function normalizeFsPath(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

export function ImageVectorPreviewPane({ path }: { path: string }) {
  const [icons, setIcons] = useState<ParsedImageVector[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [backdrop, setBackdrop] = useState<BackdropMode>("checker");
  const [sizePx, setSizePx] = useState<string>("160");

  const load = useCallback(() => {
    if (!isTauri()) {
      setIcons([]);
      return;
    }
    setError(null);
    call(commands.androidPreviewImageVectors(path))
      .then((res) => setIcons(res))
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
        setIcons([]);
      });
  }, [path]);

  useEffect(() => {
    let live = true;
    const fetchIcons = () => {
      if (!isTauri()) {
        Promise.resolve().then(() => {
          if (live) setIcons([]);
        });
        return;
      }
      call(commands.androidPreviewImageVectors(path))
        .then((res) => {
          if (!live) return;
          setError(null);
          setIcons(res);
        })
        .catch((err) => {
          if (!live) return;
          setError(err instanceof Error ? err.message : String(err));
          setIcons([]);
        });
    };
    fetchIcons();
    const targetNorm = normalizeFsPath(path);
    const off = onEditorEvent((ev) => {
      if (ev.type === "docSaved" && normalizeFsPath(ev.path) === targetNorm) {
        fetchIcons();
      }
    });
    return () => {
      live = false;
      off();
    };
  }, [path]);

  const dim = Number(sizePx) || 160;
  const stageClass =
    backdrop === "dark"
      ? `${styles.ivStage} ${styles.ivBgDark}`
      : backdrop === "light"
        ? `${styles.ivStage} ${styles.ivBgLight}`
        : `${styles.ivStage} ${styles.ivBgChecker}`;

  return (
    <div className={styles.pane}>
      <div className={styles.toolbar}>
        <div className={styles.toolbarGroup}>
          <span className={styles.ivBadge}>ImageVector</span>
          {icons && icons.length > 0 && <span className={styles.ivCount}>{icons.length}</span>}
        </div>
        <div className={styles.toolbarGroup}>
          <Select
            aria-label={tx("Preview background")}
            value={backdrop}
            options={BACKDROP_OPTIONS}
            onChange={(v) => setBackdrop(v as BackdropMode)}
          />
          <Select aria-label={tx("Icon size")} value={sizePx} options={SIZE_OPTIONS} onChange={setSizePx} />
          <IconButton
            icon="refresh"
            size="small"
            title="Refresh ImageVector Preview"
            aria-label={tx("Refresh Preview")}
            onClick={load}
          />
        </div>
      </div>

      {error && (
        <div className={styles.stateWrap}>
          <div className={styles.stateCard}>{error}</div>
        </div>
      )}

      {icons === null && !error && (
        <div className={styles.stateWrap}>
          <Spinner label={tx("Parsing ImageVector…")} />
        </div>
      )}

      {icons !== null && icons.length === 0 && !error && (
        <div className={styles.stateWrap}>
          <div className={styles.stateCard}>
            <T>No static ImageVector paths found in this file.</T>
          </div>
        </div>
      )}

      {icons && icons.length > 0 && (
        <div className={styles.ivGrid}>
          {(() => {
            const seenKeys = new Map<string, number>();
            return icons.map((icon) => {
              const baseKey = `${icon.name}-${icon.line}`;
              const count = seenKeys.get(baseKey) ?? 0;
              seenKeys.set(baseKey, count + 1);
              const key = count === 0 ? baseKey : `${baseKey}#${count}`;
              const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(icon.svg)}`;
              return (
                <button
                  key={key}
                  type="button"
                  className={styles.ivCard}
                  title={`${icon.name} (line ${icon.line})`}
                  onClick={() => {
                    void editorService().openFile(path, {
                      selection: { line: Math.max(0, icon.line - 1), col: 0 },
                      focus: true,
                    });
                  }}
                >
                  <div className={stageClass} style={{ width: dim + 32, height: dim + 32 }}>
                    <img src={src} alt={icon.name} width={dim} height={dim} className={styles.ivImg} />
                  </div>
                  <div className={styles.ivMeta}>
                    <span className={styles.ivName}>{icon.name}</span>
                    <span className={styles.ivSub}>
                      {formatNum(icon.defaultWidthDp)}×{formatNum(icon.defaultHeightDp)}dp · vp{" "}
                      {formatNum(icon.viewportWidth)}×{formatNum(icon.viewportHeight)} · {icon.pathCount}p
                    </span>
                  </div>
                </button>
              );
            });
          })()}
        </div>
      )}
    </div>
  );
}
