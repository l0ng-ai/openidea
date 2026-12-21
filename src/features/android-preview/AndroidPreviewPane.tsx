import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import { onEditorEvent } from "@/editor/api";
import { executeAction } from "@/platform/actions";
import {
  ANDROID_DENSITY_PRESETS,
  ANDROID_DEVICE_PRESETS,
  ANDROID_FONT_SCALE_PRESETS,
  ANDROID_LOCALE_PRESETS,
  ANDROID_THEME_PRESETS,
  COMPOSE_AUTO_DEVICE_ID,
  DEFAULT_PREVIEW_API_LEVEL,
  DEFAULT_PREVIEW_DEVICE_ID,
  DEFAULT_PREVIEW_THEME,
  findDevicePreset,
  formatByteSize,
} from "@/platform/androidPreviewPresets";
import { tx } from "@/platform/i18n";
import {
  call,
  commands,
  isCancelled,
  isTauri,
  nextRequestId,
  onIdeEvent,
  type AndroidPreviewRenderResult,
  type AndroidPreviewStatus,
  type ComposePreviewItem,
  type InstallEvent,
  type PreviewDiagnostic,
} from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { Button, Checkbox, Icon, IconButton, ProgressBar, Select, Spinner, T, type SelectOption } from "@/ui";
import { registerPreviewTabController } from "./modes";
import { isAndroidResourceRelatedPath, isKotlinSourcePath } from "./paths";
import styles from "./AndroidPreview.module.css";

/** Debounce after saving a layout XML, Kotlin, or resource file before auto-refreshing. */
export const SAVE_DEBOUNCE_MS = 400;

interface DownloadProgress {
  fraction: number | null;
  message: string;
}

function normalizePath(p: string): string {
  return p.replaceAll("\\", "/").toLowerCase();
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function diagnosticIcon(level: string): { name: "error" | "warning" | "info"; cls: string } {
  const lower = level.toLowerCase();
  if (lower === "error") return { name: "error", cls: styles.errorIcon! };
  if (lower === "warn" || lower === "warning") return { name: "warning", cls: styles.warnIcon! };
  return { name: "info", cls: styles.infoIcon! };
}

function closestFontScaleValue(scale: number): string {
  if (!Number.isFinite(scale) || scale <= 0) return "1";
  let best = ANDROID_FONT_SCALE_PRESETS[1]!;
  let minDiff = Math.abs(scale - best.scale);
  for (const preset of ANDROID_FONT_SCALE_PRESETS) {
    const diff = Math.abs(scale - preset.scale);
    if (diff < minDiff) {
      best = preset;
      minDiff = diff;
    }
  }
  return best.value;
}

function DiagnosticsPanel({
  diagnostics,
  onBuildAndRefresh,
  busy = false,
}: {
  diagnostics: PreviewDiagnostic[];
  onBuildAndRefresh?: () => void;
  busy?: boolean;
}) {
  if (diagnostics.length === 0) return null;
  const seen = new Map<string, number>();
  const hasMissingClass = diagnostics.some((diag) => diag.code === "MISSING_CLASS");
  return (
    <section className={styles.diagnostics} aria-label={tx("Android preview diagnostics")}>
      <div className={styles.diagnosticsHeader}>
        <Icon name="warning" size={14} className={styles.warnIcon} />
        <span>{tx`Render diagnostics (${diagnostics.length})`}</span>
        {hasMissingClass && onBuildAndRefresh && (
          <>
            <span className={styles.toolbarSpacer} />
            <Button size="small" onClick={onBuildAndRefresh} disabled={busy}>
              <T>Build &amp; Refresh Preview</T>
            </Button>
          </>
        )}
      </div>
      {diagnostics.map((diag) => {
        const icon = diagnosticIcon(diag.level);
        const isMissingClass = diag.code === "MISSING_CLASS";
        const baseKey = `${diag.level}:${diag.code}:${diag.message}`;
        const count = (seen.get(baseKey) ?? 0) + 1;
        seen.set(baseKey, count);
        return (
          <div
            key={`${baseKey}#${count}`}
            className={styles.diagnosticItem}
            role={diag.level === "error" ? "alert" : "status"}
          >
            <Icon name={icon.name} size={14} className={icon.cls} />
            <div className={styles.diagnosticBody}>
              <div className={styles.diagnosticTitle}>
                <span className={styles.diagnosticCode}>{diag.code}</span>
                {isMissingClass && (
                  <span>
                    <T>Unknown custom View rendered as placeholder</T>
                  </span>
                )}
              </div>
              <div className={styles.diagnosticMessage}>{diag.message}</div>
              {isMissingClass && (
                <div className={styles.diagnosticHint}>
                  <T>
                    Build the module to populate the preview classpath so compiled custom View and library classes can
                    be rendered.
                  </T>
                </div>
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}

export function AndroidPreviewPane({
  path,
  tabId,
  active,
  kind = "xml",
}: {
  path: string;
  tabId: string;
  active: boolean;
  kind?: "xml" | "compose";
}) {
  const isCompose = kind === "compose";
  const isRemote = useRemote((s) => s.session !== null);
  const defaultDeviceSetting = useProject((s) => s.settings?.languages?.android?.previewDevice || "");
  const defaultThemeSetting = useProject((s) => s.settings?.languages?.android?.previewTheme || "");

  const initialPreset = findDevicePreset(defaultDeviceSetting || DEFAULT_PREVIEW_DEVICE_ID);
  const [deviceId, setDeviceId] = useState(isCompose ? COMPOSE_AUTO_DEVICE_ID : initialPreset.id);
  const [landscape, setLandscape] = useState(Boolean(initialPreset.defaultLandscape));
  const [density, setDensity] = useState(String(initialPreset.density));
  const [night, setNight] = useState(false);
  const [locale, setLocale] = useState("en-US");
  const [fontScale, setFontScale] = useState("1");
  const [theme, setTheme] = useState(isCompose ? DEFAULT_PREVIEW_THEME : defaultThemeSetting || DEFAULT_PREVIEW_THEME);
  /** Compose auto-compile on save defaults to OFF per plan (manual Refresh triggers Gradle compile). */
  const [autoCompileOnSave, setAutoCompileOnSave] = useState(false);

  const [status, setStatus] = useState<AndroidPreviewStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusTick, setStatusTick] = useState(0);

  const [downloadKind, setDownloadKind] = useState<"engine" | "jdk" | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const downloadRequestRef = useRef<number | null>(null);

  // Compose preview discovery state (populated via ASM bytecode scanning in the JVM worker).
  const [composePreviews, setComposePreviews] = useState<ComposePreviewItem[]>([]);
  const [selectedPreviewId, setSelectedPreviewId] = useState("");
  const [composeHasUiTooling, setComposeHasUiTooling] = useState<boolean | null>(null);
  const [composeStale, setComposeStale] = useState(false);
  const [listTrigger, setListTrigger] = useState<{ seq: number; compile: boolean }>({ seq: 0, compile: false });
  const [settledList, setSettledList] = useState<{ key: string; error: string | null } | null>(null);
  const listRequestRef = useRef<number | null>(null);
  const selectedPreviewIdRef = useRef("");

  const [settledRender, setSettledRender] = useState<{ key: string; error: string | null } | null>(null);
  const [rendered, setRendered] = useState<AndroidPreviewRenderResult | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const [renderTrigger, setRenderTrigger] = useState<{ seq: number; force: boolean; compile: boolean }>({
    seq: 0,
    force: false,
    compile: false,
  });

  const renderRequestRef = useRef<number | null>(null);
  const busyRef = useRef(false);
  const renderKeyRef = useRef("");
  const listKeyRef = useRef("");
  const consumedTriggerSeqRef = useRef<number>(0);
  const renderTriggerSeqRef = useRef<number>(0);
  const lastAttemptCompiledRef = useRef(false);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const device = useMemo(
    () => findDevicePreset(deviceId === COMPOSE_AUTO_DEVICE_ID ? initialPreset.id : deviceId),
    [deviceId, initialPreset.id],
  );
  const widthPx = landscape ? device.heightPx : device.widthPx;
  const heightPx = landscape ? device.widthPx : device.heightPx;
  const densityNum = Number(density) || device.density;
  const fontScaleNum = Number(fontScale) || 1.0;

  const selectedPreview = useMemo(
    () => composePreviews.find((p) => p.id === selectedPreviewId) ?? composePreviews[0] ?? null,
    [composePreviews, selectedPreviewId],
  );

  const effectiveUiTooling = composeHasUiTooling ?? status?.hasUiTooling ?? null;
  const missingUiTooling = isCompose && effectiveUiTooling === false;

  const readyToWork = Boolean(
    active && !isRemote && isTauri() && status?.trusted && status.jdkReady && status.engineInstalled && !downloadKind,
  );
  const listKey = isCompose ? `${path}|list|${listTrigger.seq}` : "";
  const listing = isCompose && readyToWork && settledList?.key !== listKey;
  const listError = isCompose && settledList?.key === listKey ? settledList.error : null;

  const composeWidthDp = useMemo(() => {
    if (!isCompose) return null;
    if (deviceId !== COMPOSE_AUTO_DEVICE_ID) {
      return Math.max(32, Math.round((widthPx * 160) / densityNum));
    }
    return selectedPreview?.widthDp ?? null;
  }, [isCompose, deviceId, widthPx, densityNum, selectedPreview]);

  const composeHeightDp = useMemo(() => {
    if (!isCompose) return null;
    if (deviceId !== COMPOSE_AUTO_DEVICE_ID) {
      return Math.max(32, Math.round((heightPx * 160) / densityNum));
    }
    return selectedPreview?.heightDp ?? null;
  }, [isCompose, deviceId, heightPx, densityNum, selectedPreview]);

  const readyToRender = Boolean(
    readyToWork && (!isCompose || (!listing && !missingUiTooling && selectedPreview !== null)),
  );
  const renderKey = isCompose
    ? `${path}|compose|${selectedPreview?.id ?? ""}|${composeWidthDp ?? "wrap"}x${composeHeightDp ?? "wrap"}|${densityNum}|${night}|${locale}|${fontScaleNum}|${theme}|${renderTrigger.seq}`
    : `${path}|xml|${widthPx}x${heightPx}|${densityNum}|${night}|${locale}|${theme}|${renderTrigger.seq}`;
  const rendering = readyToRender && settledRender?.key !== renderKey;
  const busy = listing || rendering;
  const renderError = listError ?? (settledRender?.key === renderKey ? settledRender.error : null) ?? imageError;

  useEffect(() => {
    renderKeyRef.current = renderKey;
    listKeyRef.current = listKey;
    busyRef.current = busy;
    selectedPreviewIdRef.current = selectedPreviewId;
    renderTriggerSeqRef.current = renderTrigger.seq;
  }, [renderKey, listKey, busy, selectedPreviewId, renderTrigger.seq]);

  const applyComposePreviewDefaults = useCallback((item: ComposePreviewItem) => {
    setSelectedPreviewId(item.id);
    setNight(Boolean(item.night));
    setFontScale(closestFontScaleValue(item.fontScale ?? 1.0));
    if (item.locale && item.locale.trim()) {
      setLocale(item.locale.trim());
    }
    setDeviceId(COMPOSE_AUTO_DEVICE_ID);
  }, []);

  const cancelActiveWork = useCallback(() => {
    if (listRequestRef.current !== null) {
      const req = listRequestRef.current;
      listRequestRef.current = null;
      void commands.cancelRequest(req).catch(() => {});
    }
    if (renderRequestRef.current !== null) {
      const req = renderRequestRef.current;
      renderRequestRef.current = null;
      void commands.cancelRequest(req).catch(() => {});
    }
    consumedTriggerSeqRef.current = renderTriggerSeqRef.current;
    busyRef.current = false;
    if (listKeyRef.current) {
      setSettledList({ key: listKeyRef.current, error: null });
    }
    setSettledRender({ key: renderKeyRef.current, error: null });
  }, []);

  const triggerRefresh = useCallback(
    (force = true, compile = false) => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (isCompose) {
        setComposeStale(false);
        setListTrigger((prev) => ({ seq: prev.seq + 1, compile: true }));
      } else {
        setRenderTrigger((prev) => ({ seq: prev.seq + 1, force, compile }));
      }
    },
    [isCompose],
  );

  const scheduleDebouncedRefresh = useCallback(() => {
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      if (isCompose) {
        setComposeStale(false);
        setListTrigger((prev) => ({ seq: prev.seq + 1, compile: true }));
      } else {
        setRenderTrigger((prev) => ({ seq: prev.seq + 1, force: false, compile: false }));
      }
    }, SAVE_DEBOUNCE_MS);
  }, [isCompose]);

  useEffect(() => {
    return registerPreviewTabController(tabId, {
      refresh: () => triggerRefresh(true),
      cancel: cancelActiveWork,
      isRendering: () => busyRef.current,
    });
  }, [tabId, triggerRefresh, cancelActiveWork]);

  // Cleanup timers and any active download/list/render requests on unmount.
  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      if (listRequestRef.current !== null) {
        void commands.cancelRequest(listRequestRef.current).catch(() => {});
        listRequestRef.current = null;
      }
      if (renderRequestRef.current !== null) {
        void commands.cancelRequest(renderRequestRef.current).catch(() => {});
        renderRequestRef.current = null;
      }
      if (downloadRequestRef.current !== null) {
        void commands.cancelRequest(downloadRequestRef.current).catch(() => {});
        downloadRequestRef.current = null;
      }
    };
  }, []);

  // Poll read-only status on mount, trust changes, window focus, or manual refresh.
  useEffect(() => {
    if (!active || isRemote || !isTauri()) return;
    let live = true;
    call(commands.androidPreviewStatus(path))
      .then((next) => {
        if (!live) return;
        setStatus(next);
        setStatusError(null);
      })
      .catch((e: unknown) => {
        if (!live) return;
        setStatusError(errorMessage(e));
      });
    return () => {
      live = false;
    };
  }, [active, isRemote, path, statusTick]);

  useEffect(() => {
    if (isRemote || !isTauri()) return;
    const refreshStatus = () => setStatusTick((n) => n + 1);
    const offTrust = onIdeEvent("projectTrustChanged", refreshStatus);
    window.addEventListener("focus", refreshStatus);
    return () => {
      offTrust();
      window.removeEventListener("focus", refreshStatus);
    };
  }, [isRemote]);

  // Watch file saves: XML auto-refreshes (400ms debounce); Compose marks stale unless auto-compile is enabled.
  useEffect(() => {
    if (!active || isRemote) return;
    const targetNorm = normalizePath(path);
    const isRelevant = (changedPath: string) =>
      normalizePath(changedPath) === targetNorm ||
      isAndroidResourceRelatedPath(changedPath) ||
      (isCompose && isKotlinSourcePath(changedPath));

    const handleChange = () => {
      if (isCompose && !autoCompileOnSave) {
        setComposeStale(true);
      } else {
        scheduleDebouncedRefresh();
      }
    };

    const offEditor = onEditorEvent((ev) => {
      if (ev.type === "docSaved" && isRelevant(ev.path)) {
        handleChange();
      }
    });
    const offFs = onIdeEvent("fsChanged", (ev) => {
      const changed = [...ev.created, ...ev.modified, ...ev.removed];
      if (changed.some(isRelevant)) {
        handleChange();
      }
    });
    return () => {
      offEditor();
      offFs();
    };
  }, [active, isRemote, path, isCompose, autoCompileOnSave, scheduleDebouncedRefresh]);

  // Discover Compose `@Preview` functions via Gradle preview-model + ASM bytecode scanning.
  useEffect(() => {
    if (!isCompose || !readyToWork) return;
    let live = true;
    const request = nextRequestId();
    listRequestRef.current = request;
    busyRef.current = true;

    call(
      commands.androidPreviewListPreviews(request, {
        filePath: path,
        compile: listTrigger.compile,
      }),
    )
      .then((res) => {
        if (!live) return;
        setComposeHasUiTooling(res.hasUiTooling);
        setComposePreviews(res.previews);
        setComposeStale(false);
        const currentId = selectedPreviewIdRef.current;
        const kept = res.previews.find((p) => p.id === currentId);
        if (!kept) {
          const first = res.previews[0];
          if (first) {
            applyComposePreviewDefaults(first);
          } else {
            setSelectedPreviewId("");
          }
        }
        setSettledList({ key: listKey, error: null });
        // Trigger a fresh render after an explicit compile so newly compiled bytecode renders immediately.
        if (listTrigger.compile || res.compiled) {
          setRenderTrigger((prev) => ({ seq: prev.seq + 1, force: true, compile: false }));
        }
      })
      .catch((e: unknown) => {
        if (!live) return;
        setSettledList({ key: listKey, error: isCancelled(e) ? null : errorMessage(e) });
      })
      .finally(() => {
        if (listRequestRef.current === request) {
          listRequestRef.current = null;
        }
      });

    return () => {
      live = false;
      if (listRequestRef.current === request) {
        listRequestRef.current = null;
        void commands.cancelRequest(request).catch(() => {});
      }
    };
  }, [isCompose, readyToWork, path, listTrigger, listKey, applyComposePreviewDefaults]);

  // Trigger XML or Compose render whenever inputs, readiness, or refresh trigger change.
  useEffect(() => {
    if (!readyToRender) return;
    if (isCompose && !selectedPreview) return;
    let live = true;
    const request = nextRequestId();
    renderRequestRef.current = request;
    busyRef.current = true;

    const previewApiLevel = selectedPreview?.apiLevel ?? -1;
    const triggerUnconsumed = renderTrigger.seq > 0 && consumedTriggerSeqRef.current !== renderTrigger.seq;
    const shouldForce = triggerUnconsumed && renderTrigger.force;
    const shouldCompileXml = !isCompose && triggerUnconsumed && renderTrigger.compile;
    lastAttemptCompiledRef.current = shouldCompileXml;

    const payload = isCompose
      ? {
          filePath: path,
          kind: "compose" as const,
          widthPx,
          heightPx,
          density: densityNum,
          night,
          locale,
          theme: theme === "auto" ? null : theme,
          apiLevel: previewApiLevel > 0 ? previewApiLevel : DEFAULT_PREVIEW_API_LEVEL,
          force: shouldForce,
          fqcn: selectedPreview!.fqcn,
          method: selectedPreview!.method,
          widthDp: composeWidthDp,
          heightDp: composeHeightDp,
          fontScale: fontScaleNum,
          showBackground: selectedPreview!.showBackground ?? false,
          backgroundColor: selectedPreview!.backgroundColor ?? null,
          showSystemUi: selectedPreview!.showSystemUi ?? false,
          wallpaper: selectedPreview!.wallpaper ?? -1,
          device: selectedPreview!.device || null,
          previewWrapperProvider: selectedPreview!.previewWrapperProvider ?? null,
          parameterProvider: selectedPreview!.parameterProvider ?? null,
          parameterProviderIndex: 0,
          compile: false,
        }
      : {
          filePath: path,
          kind: "xml" as const,
          widthPx,
          heightPx,
          density: densityNum,
          night,
          locale,
          theme: theme === "auto" ? null : theme,
          apiLevel: DEFAULT_PREVIEW_API_LEVEL,
          force: shouldForce,
          fqcn: null,
          method: null,
          widthDp: null,
          heightDp: null,
          fontScale: null,
          showBackground: null,
          backgroundColor: null,
          showSystemUi: null,
          wallpaper: null,
          device: null,
          previewWrapperProvider: null,
          parameterProvider: null,
          parameterProviderIndex: null,
          compile: shouldCompileXml,
        };

    call(commands.androidPreviewRender(request, payload))
      .then((res) => {
        if (!live) return;
        consumedTriggerSeqRef.current = renderTrigger.seq;
        lastAttemptCompiledRef.current = false;
        setRendered(res);
        setImageError(null);
        setSettledRender({ key: renderKey, error: null });
      })
      .catch((e: unknown) => {
        if (!live) return;
        const msg = isCancelled(e) ? null : errorMessage(e);
        if (!isCancelled(e)) {
          consumedTriggerSeqRef.current = renderTrigger.seq;
        }
        if (msg && msg.includes("MISSING_UI_TOOLING")) {
          setComposeHasUiTooling(false);
        }
        setSettledRender({ key: renderKey, error: msg });
      })
      .finally(() => {
        if (renderRequestRef.current === request) {
          renderRequestRef.current = null;
        }
        if (live) {
          busyRef.current = false;
        }
      });

    return () => {
      live = false;
      if (renderRequestRef.current === request) {
        renderRequestRef.current = null;
        void commands.cancelRequest(request).catch(() => {});
      }
    };
  }, [
    readyToRender,
    isCompose,
    selectedPreview,
    path,
    widthPx,
    heightPx,
    composeWidthDp,
    composeHeightDp,
    densityNum,
    night,
    locale,
    fontScaleNum,
    theme,
    renderTrigger,
    renderKey,
  ]);

  // Read rendered PNG via fsReadImage keyed strictly on `(pngPath, version)` (never relying on fsChanged).
  const renderedPngPath = rendered?.pngPath ?? null;
  const renderedVersion = rendered?.version ?? null;
  useEffect(() => {
    if (!renderedPngPath || !renderedVersion || !isTauri()) return;
    let live = true;
    call(commands.fsReadImage(renderedPngPath))
      .then((dataUrl) => {
        if (live) {
          setImageUrl(dataUrl);
          setImageError(null);
        }
      })
      .catch((e: unknown) => {
        if (live) setImageError(errorMessage(e));
      });
    return () => {
      live = false;
    };
  }, [renderedPngPath, renderedVersion]);

  const startEngineDownload = useCallback(() => {
    if (downloadKind || !isTauri()) return;
    const request = nextRequestId();
    downloadRequestRef.current = request;
    setDownloadKind("engine");
    setDownloadError(null);
    setDownloadProgress({ fraction: null, message: tx("Preparing preview engine download…") });

    const onEvent = new Channel<InstallEvent>();
    onEvent.onmessage = (ev) => {
      setDownloadProgress((prev) =>
        ev.type === "progress"
          ? { fraction: ev.fraction, message: ev.message }
          : { fraction: prev?.fraction ?? null, message: ev.text },
      );
    };

    call(commands.androidPreviewInstallEngine(false, request, onEvent))
      .then((nextStatus) => {
        setStatus(nextStatus);
        setStatusTick((n) => n + 1);
      })
      .catch((e: unknown) => {
        if (!isCancelled(e)) setDownloadError(errorMessage(e));
      })
      .finally(() => {
        if (downloadRequestRef.current === request) downloadRequestRef.current = null;
        setDownloadKind(null);
        setDownloadProgress(null);
      });
  }, [downloadKind]);

  const startJdkDownload = useCallback(() => {
    if (downloadKind || !isTauri()) return;
    const request = nextRequestId();
    downloadRequestRef.current = request;
    setDownloadKind("jdk");
    setDownloadError(null);
    setDownloadProgress({ fraction: null, message: tx("Preparing JDK 21 download…") });

    const onEvent = new Channel<InstallEvent>();
    onEvent.onmessage = (ev) => {
      setDownloadProgress((prev) =>
        ev.type === "progress"
          ? { fraction: ev.fraction, message: ev.message }
          : { fraction: prev?.fraction ?? null, message: ev.text },
      );
    };

    call(commands.androidPreviewDownloadJdk(request, onEvent))
      .then((nextStatus) => {
        setStatus(nextStatus);
        setStatusTick((n) => n + 1);
      })
      .catch((e: unknown) => {
        if (!isCancelled(e)) setDownloadError(errorMessage(e));
      })
      .finally(() => {
        if (downloadRequestRef.current === request) downloadRequestRef.current = null;
        setDownloadKind(null);
        setDownloadProgress(null);
      });
  }, [downloadKind]);

  const cancelDownload = useCallback(() => {
    const req = downloadRequestRef.current;
    if (req !== null) {
      downloadRequestRef.current = null;
      void commands.cancelRequest(req).catch(() => {});
    }
  }, []);

  const previewOptions = useMemo<SelectOption[]>(
    () =>
      composePreviews.map((p) => ({
        value: p.id,
        label: p.displayName,
        verbatim: true,
        detail: p.group || (p.parameterProvider ? "@PreviewParameter" : undefined),
        verbatimDetail: true,
      })),
    [composePreviews],
  );

  const deviceOptions = useMemo<SelectOption[]>(() => {
    const base: SelectOption[] = ANDROID_DEVICE_PRESETS.map((d) => ({
      value: d.id,
      label: d.translatable ? tx(d.name) : d.name,
      verbatim: !d.translatable,
      detail: `${d.widthPx}×${d.heightPx}`,
      verbatimDetail: true,
    }));
    if (isCompose) {
      return [{ value: COMPOSE_AUTO_DEVICE_ID, label: "Auto (Wrap Content)" }, ...base];
    }
    return base;
  }, [isCompose]);

  const densityOptions = useMemo<SelectOption[]>(
    () => ANDROID_DENSITY_PRESETS.map((d) => ({ value: d.value, label: d.name, verbatim: true })),
    [],
  );

  const fontScaleOptions = useMemo<SelectOption[]>(
    () => ANDROID_FONT_SCALE_PRESETS.map((f) => ({ value: f.value, label: f.name, verbatim: true })),
    [],
  );

  const localeOptions = useMemo<SelectOption[]>(
    () => ANDROID_LOCALE_PRESETS.map((l) => ({ value: l, label: l, verbatim: true })),
    [],
  );

  const themeOptions = useMemo<SelectOption[]>(
    () => [
      {
        value: "auto",
        label: isCompose ? "Auto (Light / Dark)" : "Auto (AndroidManifest.xml)",
        detail: isCompose ? undefined : (status?.defaultTheme ?? undefined),
        verbatimDetail: true,
      },
      ...ANDROID_THEME_PRESETS.map((t) => ({
        value: t.value,
        label: t.name,
        verbatim: true,
      })),
    ],
    [isCompose, status?.defaultTheme],
  );

  const handleDeviceChange = (nextId: string) => {
    if (nextId === COMPOSE_AUTO_DEVICE_ID) {
      setDeviceId(COMPOSE_AUTO_DEVICE_ID);
      return;
    }
    const preset = findDevicePreset(nextId);
    setDeviceId(preset.id);
    setLandscape(Boolean(preset.defaultLandscape));
    setDensity(String(preset.density));
  };

  const handlePreviewSelect = (nextId: string) => {
    const found = composePreviews.find((p) => p.id === nextId);
    if (found) {
      applyComposePreviewDefaults(found);
    }
  };

  if (isRemote) {
    return (
      <div className={styles.pane}>
        <div className={styles.stateWrap}>
          <div className={styles.stateCard} role="status">
            <div className={styles.stateHeader}>
              <Icon name="project-android" size={16} />
              <span>
                <T>Android layout preview is only available locally</T>
              </span>
            </div>
            <div className={styles.stateBody}>
              <T>
                Preview rendering runs a local JVM engine on this machine and is disabled in Remote Development
                sessions.
              </T>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.pane}>
      <div className={styles.toolbar} role="toolbar" aria-label={tx("Android preview configuration")}>
        {isCompose && (
          <div className={styles.toolbarGroup}>
            <Select
              className={styles.previewSelect}
              value={selectedPreview?.id ?? ""}
              options={previewOptions}
              placeholder={tx("Select @Preview…")}
              onChange={handlePreviewSelect}
              disabled={!readyToWork || composePreviews.length === 0 || missingUiTooling}
              aria-label={tx("Compose preview function")}
              title={tx("Compose preview function")}
            />
          </div>
        )}
        <div className={styles.toolbarGroup}>
          <Select
            className={styles.deviceSelect}
            value={deviceId}
            options={deviceOptions}
            onChange={handleDeviceChange}
            disabled={!readyToRender}
            aria-label={tx("Preview device")}
            title={tx("Preview device")}
          />
          <IconButton
            icon="rotate-device"
            size="small"
            pressed={landscape}
            disabled={!readyToRender || (isCompose && deviceId === COMPOSE_AUTO_DEVICE_ID)}
            title={landscape ? "Switch to Portrait" : "Switch to Landscape"}
            aria-label={landscape ? tx("Switch to Portrait") : tx("Switch to Landscape")}
            onClick={() => setLandscape((v) => !v)}
          />
        </div>
        <div className={styles.toolbarGroup}>
          <Select
            className={styles.densitySelect}
            value={density}
            options={densityOptions}
            onChange={setDensity}
            disabled={!readyToRender}
            aria-label={tx("Screen density")}
            title={tx("Screen density")}
          />
          <IconButton
            icon={night ? "moon" : "sun"}
            size="small"
            pressed={night}
            disabled={!readyToRender}
            title={night ? "Switch to Day Mode" : "Switch to Night Mode"}
            aria-label={night ? tx("Switch to Day Mode") : tx("Switch to Night Mode")}
            onClick={() => setNight((v) => !v)}
          />
          {isCompose && (
            <Select
              className={styles.fontScaleSelect}
              value={fontScale}
              options={fontScaleOptions}
              onChange={setFontScale}
              disabled={!readyToRender}
              aria-label={tx("Font scale")}
              title={tx("Font scale")}
            />
          )}
          <Select
            className={styles.localeSelect}
            value={locale}
            options={localeOptions}
            onChange={setLocale}
            disabled={!readyToRender}
            aria-label={tx("Preview locale")}
            title={tx("Preview locale")}
          />
          <Select
            className={styles.themeSelect}
            value={theme}
            options={themeOptions}
            onChange={setTheme}
            disabled={!readyToRender}
            aria-label={tx("Preview theme")}
            title={tx("Preview theme")}
          />
        </div>
        <div className={styles.toolbarSpacer} />
        <div className={styles.toolbarGroup}>
          {isCompose && (
            <Checkbox
              className={styles.autoCompileToggle}
              checked={autoCompileOnSave}
              onChange={setAutoCompileOnSave}
              disabled={!readyToWork || missingUiTooling}
              label="Auto-compile on save"
              aria-label="Auto-compile on save"
            />
          )}
          {busy ? (
            <IconButton
              icon="stop"
              size="small"
              title="Cancel Render"
              aria-label={tx("Cancel Render")}
              action="android.preview.cancel"
              actionArg={tabId}
            />
          ) : (
            <IconButton
              icon="refresh"
              size="small"
              disabled={!readyToWork}
              title={isCompose ? "Build & Refresh Preview" : "Refresh Preview"}
              aria-label={isCompose ? tx("Build & Refresh Preview") : tx("Refresh Preview")}
              action="android.preview.refresh"
              actionArg={tabId}
            />
          )}
          <IconButton
            icon="settings"
            size="small"
            title="Android Preview Settings…"
            aria-label={tx("Android Preview Settings…")}
            onClick={() => void executeAction("file.settings", "languages.android")}
          />
        </div>
      </div>

      {statusError && (
        <div className={styles.errorBanner} role="alert">
          <Icon name="error" size={14} className={styles.errorIcon} />
          <div className={styles.errorBannerText}>{statusError}</div>
          <Button size="small" onClick={() => setStatusTick((n) => n + 1)}>
            <T>Retry</T>
          </Button>
        </div>
      )}

      {!status && !statusError && (
        <div className={styles.stateWrap}>
          <Spinner label={tx("Checking Android preview status…")} />
        </div>
      )}

      {status && !status.trusted && (
        <div className={styles.stateWrap}>
          <div className={styles.stateCard} role="status">
            <div className={styles.stateHeader}>
              <Icon name="lock" size={16} />
              <span>
                <T>Trust project to preview Android layouts</T>
              </span>
            </div>
            <div className={styles.stateBody}>
              <T>
                Android layout preview launches a local JVM worker and may download the preview engine. Trust this
                project to enable preview rendering.
              </T>
            </div>
            <div className={styles.stateActions}>
              <Button variant="primary" onClick={() => void executeAction("project.trust")}>
                <T>Trust Project…</T>
              </Button>
            </div>
          </div>
        </div>
      )}

      {status && status.trusted && !status.jdkReady && (
        <div className={styles.stateWrap}>
          <div className={styles.stateCard} role="status">
            <div className={styles.stateHeader}>
              <Icon name="warning" size={16} className={styles.warnIcon} />
              <span>
                {status.windowsArm64 ? <T>x64 JDK 21 or newer is required</T> : <T>JDK 21 or newer is required</T>}
              </span>
            </div>
            <div className={styles.stateBody}>
              {status.windowsArm64 ? (
                <T>
                  Android layout preview on Windows ARM64 requires an x64 JDK 21 or newer (runs via Prism emulation to
                  load layoutlib_jni.dll).
                </T>
              ) : (
                <T>
                  Android layout preview requires JDK 21 or newer to run the layoutlib rendering engine. Download
                  Eclipse Temurin JDK 21 or configure a JDK 21+ installation.
                </T>
              )}
            </div>
            {status.jdkError && <div className={styles.stateMeta}>{status.jdkError}</div>}
            {downloadKind === "jdk" && downloadProgress && (
              <div className={styles.stateProgress}>
                <ProgressBar value={downloadProgress.fraction} aria-label={tx("Downloading JDK 21")} />
                <span className={styles.stateMeta}>{downloadProgress.message}</span>
              </div>
            )}
            {downloadError && (
              <div className={styles.errorBannerText} role="alert">
                {downloadError}
              </div>
            )}
            <div className={styles.stateActions}>
              {downloadKind === "jdk" ? (
                <Button onClick={cancelDownload}>
                  <T>Cancel</T>
                </Button>
              ) : (
                <>
                  <Button variant="primary" onClick={startJdkDownload}>
                    {status.windowsArm64 ? <T>Download x64 JDK 21</T> : <T>Download JDK 21</T>}
                  </Button>
                  <Button onClick={() => setStatusTick((n) => n + 1)}>
                    <T>Check Again</T>
                  </Button>
                  <Button onClick={() => void executeAction("file.settings", "languages.android")}>
                    <T>Android Settings…</T>
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {status && status.trusted && status.jdkReady && !status.engineInstalled && (
        <div className={styles.stateWrap}>
          <div className={styles.stateCard} role="status">
            <div className={styles.stateHeader}>
              <Icon name="download" size={16} />
              <span>
                <T>Android Preview Engine is not installed</T>
              </span>
            </div>
            <div className={styles.stateBody}>
              {tx`Download the verified layoutlib rendering engine (${formatByteSize(status.estimatedDownloadBytes)}) to render Android XML layouts locally.`}
            </div>
            <div className={styles.stateMeta}>{tx`Engine version: ${status.engineVersion}`}</div>
            {downloadKind === "engine" && downloadProgress && (
              <div className={styles.stateProgress}>
                <ProgressBar value={downloadProgress.fraction} aria-label={tx("Downloading Android preview engine")} />
                <span className={styles.stateMeta}>{downloadProgress.message}</span>
              </div>
            )}
            {downloadError && (
              <div className={styles.errorBannerText} role="alert">
                {downloadError}
              </div>
            )}
            <div className={styles.stateActions}>
              {downloadKind === "engine" ? (
                <Button onClick={cancelDownload}>
                  <T>Cancel</T>
                </Button>
              ) : (
                <Button variant="primary" onClick={startEngineDownload}>
                  <T>Download Preview Engine</T>
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      {readyToWork && missingUiTooling && (
        <div className={styles.stateWrap}>
          <div className={styles.stateCard} role="status">
            <div className={styles.stateHeader}>
              <Icon name="warning" size={16} className={styles.warnIcon} />
              <span>
                <T>Jetpack Compose ui-tooling dependency is missing</T>
              </span>
            </div>
            <div className={styles.stateBody}>
              <T>
                Compose preview renders composables through ComposeViewAdapter from the module's runtime classpath. Add
                the ui-tooling dependency to this module's Gradle build script and refresh:
              </T>
            </div>
            <pre className={styles.codeSnippet}>{'debugImplementation("androidx.compose.ui:ui-tooling")'}</pre>
            <div className={styles.stateActions}>
              <Button variant="primary" onClick={() => triggerRefresh(true)}>
                <T>Build &amp; Refresh Preview</T>
              </Button>
            </div>
          </div>
        </div>
      )}

      {readyToWork && !missingUiTooling && (
        <>
          {isCompose && composeStale && !busy && (
            <div className={styles.staleBanner} role="status">
              <Icon name="info" size={14} className={styles.infoIcon} />
              <div className={styles.staleBannerText}>
                <T>Code changed — click Refresh to compile and update the Compose preview.</T>
              </div>
              <Button size="small" variant="primary" onClick={() => triggerRefresh(true)}>
                <T>Build &amp; Refresh Preview</T>
              </Button>
            </div>
          )}

          {renderError && (
            <PreviewErrorBanner
              message={renderError}
              onRetry={() => triggerRefresh(true, lastAttemptCompiledRef.current)}
            />
          )}

          {isCompose && !listing && !renderError && composePreviews.length === 0 ? (
            <div className={styles.stateWrap}>
              <div className={styles.stateCard} role="status">
                <div className={styles.stateHeader}>
                  <Icon name="info" size={16} className={styles.infoIcon} />
                  <span>
                    <T>No @Preview functions found in compiled classes</T>
                  </span>
                </div>
                <div className={styles.stateBody}>
                  <T>
                    Compile the module so OpenIDEA can scan @Preview and Multipreview annotations from compiled
                    bytecode.
                  </T>
                </div>
                <div className={styles.stateActions}>
                  <Button variant="primary" onClick={() => triggerRefresh(true)}>
                    <T>Build &amp; Refresh Preview</T>
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <div className={styles.canvasWrap}>
              {busy && (
                <div className={styles.renderingBadge} role="status" aria-live="polite">
                  <Spinner size={12} />
                  <span>{listing ? <T>Compiling &amp; scanning previews…</T> : <T>Rendering…</T>}</span>
                </div>
              )}

              {imageUrl ? (
                <div className={styles.frameCard}>
                  <div className={styles.deviceFrame}>
                    <img
                      className={styles.previewImage}
                      src={imageUrl}
                      alt={isCompose ? tx("Jetpack Compose preview") : tx("Android layout preview")}
                      data-preview-version={rendered?.version}
                      draggable={false}
                    />
                  </div>
                  {rendered && (
                    <div className={styles.frameMeta}>
                      {isCompose && selectedPreview && <span>{selectedPreview.displayName}</span>}
                      <span>{`${rendered.width}×${rendered.height} px · ${densityNum} dpi`}</span>
                      <span>{rendered.resolvedTheme}</span>
                      {rendered.variant && <span>{rendered.variant}</span>}
                    </div>
                  )}
                </div>
              ) : !busy && !renderError ? (
                <div className={styles.stateWrap}>
                  <Spinner label={tx("Rendering…")} />
                </div>
              ) : null}
            </div>
          )}

          <DiagnosticsPanel
            diagnostics={rendered?.diagnostics ?? []}
            onBuildAndRefresh={!isCompose ? () => triggerRefresh(true, true) : undefined}
            busy={busy}
          />
        </>
      )}
    </div>
  );
}

function PreviewErrorBanner({ message, onRetry }: { message: string; onRetry: () => void }) {
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const expanded = expandedFor === message;

  const lineCount = message.split("\n").length;
  const collapsible = lineCount > 3 || message.length > 220;
  const textClass = expanded
    ? `${styles.errorBannerText} ${styles.errorBannerTextExpanded}`
    : collapsible
      ? `${styles.errorBannerText} ${styles.errorBannerTextCollapsed}`
      : styles.errorBannerText;

  return (
    <div className={styles.errorBanner} role="alert">
      <Icon name="error" size={14} className={styles.errorIcon} />
      <div className={textClass}>{message}</div>
      <div className={styles.errorBannerActions}>
        {collapsible && (
          <Button size="small" onClick={() => setExpandedFor((cur) => (cur === message ? null : message))}>
            {expanded ? <T>Collapse</T> : <T>Expand</T>}
          </Button>
        )}
        <Button size="small" onClick={onRetry}>
          <T>Retry</T>
        </Button>
      </div>
    </div>
  );
}
