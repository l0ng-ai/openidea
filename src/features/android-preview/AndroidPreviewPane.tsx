import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CompositionEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type WheelEvent,
} from "react";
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
  type InteractiveSessionInfo,
  type PreviewDiagnostic,
  type PreviewFrame,
  type PreviewViewInfo,
} from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { Button, Checkbox, Icon, IconButton, ProgressBar, Select, Spinner, T, type SelectOption } from "@/ui";
import { editorService } from "@/workbench/contributions";
import { AnimationPanel } from "./AnimationPanel";
import { registerPreviewTabController } from "./modes";
import { isAndroidResourceRelatedPath, isKotlinSourcePath } from "./paths";
import styles from "./AndroidPreview.module.css";

type SessionMode = "static" | "interactive" | "animation";

const STATIC_ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

function normalizeFsPath(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

function mapKeyboardEventToAndroidKey(e: KeyboardEvent): string | null {
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  switch (e.key) {
    case "Escape":
      return "BACK";
    case "Enter":
      return "ENTER";
    case "Tab":
      return "TAB";
    case "Backspace":
      return "DEL";
    case "Delete":
      return "FORWARD_DEL";
    case "ArrowUp":
      return "DPAD_UP";
    case "ArrowDown":
      return "DPAD_DOWN";
    case "ArrowLeft":
      return "DPAD_LEFT";
    case "ArrowRight":
      return "DPAD_RIGHT";
    case "Home":
      return "MOVE_HOME";
    case "End":
      return "MOVE_END";
    case " ":
      return "SPACE";
    default:
      return e.key.length === 1 ? e.key : null;
  }
}

function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

/** Debounce after saving a layout XML, Kotlin, or resource file before auto-refreshing. */
export const SAVE_DEBOUNCE_MS = 400;

/** Minimum gap between pointer-move touches sent to the live session (~60/s). */
export const TOUCH_MOVE_THROTTLE_MS = 16;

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
  const [hoveredViewInfo, setHoveredViewInfo] = useState<PreviewViewInfo | null>(null);
  const [cursorViewInfo, setCursorViewInfo] = useState<PreviewViewInfo | null>(null);
  const [staticZoom, setStaticZoom] = useState<number | "fit">("fit");
  const [renderTrigger, setRenderTrigger] = useState<{ seq: number; force: boolean; compile: boolean }>({
    seq: 0,
    force: false,
    compile: false,
  });

  // Interactive & Animation preview live session state (Compose only).
  const [sessionMode, setSessionMode] = useState<SessionMode>("static");
  const [sessionInfo, setSessionInfo] = useState<InteractiveSessionInfo | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [liveImageError, setLiveImageError] = useState<string | null>(null);
  const [clockTimeMs, setClockTimeMs] = useState(0);
  const [animPlaying, setAnimPlaying] = useState(false);
  const [animLoop, setAnimLoop] = useState(true);
  const [animSpeed, setAnimSpeed] = useState("1");

  const renderRequestRef = useRef<number | null>(null);
  const sessionRequestRef = useRef<number | null>(null);
  // Serializes session start/stop so a cleanup stop can never land after the next start.
  const sessionChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const pointerDownRef = useRef(false);
  const pointerDownPosRef = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const touchInFlightRef = useRef(false);
  const pendingTouchQueueRef = useRef<Array<{ action: "down" | "move" | "up" | "cancel"; x: number; y: number }>>([]);
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null);
  const moveThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastMoveSentRef = useRef(0);
  const sessionModeRef = useRef<SessionMode>("static");
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const staticImgRef = useRef<HTMLImageElement | null>(null);
  const imeInputRef = useRef<HTMLInputElement | null>(null);
  const isComposingRef = useRef(false);
  const lastWheelAtRef = useRef(0);
  const clockInFlightRef = useRef(false);
  const pendingClockTimeRef = useRef<number | null>(null);
  const clockTimeRef = useRef(0);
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
  // Cap preview render DPI to 240 (1.5x) unless zoomed past 100%, cutting Skia/PNG/RGBA
  // memory and bandwidth ~3x on 420–480 dpi presets while keeping dp layout identical.
  const renderDensity = staticZoom !== "fit" && staticZoom > 1 ? densityNum : Math.min(densityNum, 240);
  const liveDensity = Math.min(densityNum, 240);
  const renderWidthPx = Math.max(64, Math.round((widthPx * renderDensity) / densityNum));
  const renderHeightPx = Math.max(64, Math.round((heightPx * renderDensity) / densityNum));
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

  const isLiveSession = isCompose && sessionMode !== "static";
  const readyToRender = Boolean(
    readyToWork && (!isCompose || (!listing && !missingUiTooling && selectedPreview !== null)),
  );
  const renderKey = isCompose
    ? `${path}|compose|${selectedPreview?.id ?? ""}|${composeWidthDp ?? "wrap"}x${composeHeightDp ?? "wrap"}|${renderDensity}|${night}|${locale}|${fontScaleNum}|${theme}|${renderTrigger.seq}`
    : `${path}|xml|${renderWidthPx}x${renderHeightPx}|${renderDensity}|${night}|${locale}|${theme}|${renderTrigger.seq}`;
  const rendering = !isLiveSession && readyToRender && settledRender?.key !== renderKey;
  const busy = listing || rendering || sessionLoading;
  const renderError =
    listError ??
    (isLiveSession
      ? (sessionError ?? liveImageError)
      : settledRender?.key === renderKey
        ? settledRender.error
        : null) ??
    imageError;

  useEffect(() => {
    renderKeyRef.current = renderKey;
    listKeyRef.current = listKey;
    busyRef.current = busy;
    selectedPreviewIdRef.current = selectedPreviewId;
    clockTimeRef.current = clockTimeMs;
    sessionModeRef.current = sessionMode;
    renderTriggerSeqRef.current = renderTrigger.seq;
  }, [renderKey, listKey, busy, selectedPreviewId, clockTimeMs, sessionMode, renderTrigger.seq]);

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
    if (sessionRequestRef.current !== null) {
      const req = sessionRequestRef.current;
      sessionRequestRef.current = null;
      void commands.cancelRequest(req).catch(() => {});
    }
    setSessionLoading(false);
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

  // Cleanup timers, active requests, and any live interactive/animation session on unmount.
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
      if (sessionRequestRef.current !== null) {
        void commands.cancelRequest(sessionRequestRef.current).catch(() => {});
        sessionRequestRef.current = null;
      }
      if (downloadRequestRef.current !== null) {
        void commands.cancelRequest(downloadRequestRef.current).catch(() => {});
        downloadRequestRef.current = null;
      }
      if (isTauri()) {
        sessionChainRef.current = sessionChainRef.current
          .catch(() => {})
          .then(() => commands.androidPreviewSessionStop().catch(() => {}));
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

  // Trigger XML or Compose static render whenever inputs, readiness, or refresh trigger change.
  useEffect(() => {
    if (!readyToRender || isLiveSession) return;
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
          widthPx: renderWidthPx,
          heightPx: renderHeightPx,
          density: renderDensity,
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
          widthPx: renderWidthPx,
          heightPx: renderHeightPx,
          density: renderDensity,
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

    void sessionChainRef.current
      .catch(() => {})
      .then(() => {
        if (!live) return null;
        return call(commands.androidPreviewRender(request, payload));
      })
      .then((res) => {
        if (!live || !res) return;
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
    isLiveSession,
    isCompose,
    selectedPreview,
    path,
    renderWidthPx,
    renderHeightPx,
    composeWidthDp,
    composeHeightDp,
    renderDensity,
    night,
    locale,
    fontScaleNum,
    theme,
    renderTrigger,
    renderKey,
  ]);

  // Start and maintain a live interactive or animation preview session when toggled on.
  useEffect(() => {
    let live = true;
    if (!isLiveSession || !readyToRender || !selectedPreview) {
      void Promise.resolve().then(() => {
        if (!live) return;
        setSessionInfo(null);
        setSessionError(null);
        setSessionLoading(false);
        setAnimPlaying(false);
        setLiveImageError(null);
      });
      return () => {
        live = false;
      };
    }
    const request = nextRequestId();
    sessionRequestRef.current = request;
    const selected = selectedPreview;
    const previewApiLevel = selected.apiLevel ?? -1;
    const startPromise = sessionChainRef.current
      .catch(() => {})
      .then(() => {
        if (!live) return null;
        return call(
          commands.androidPreviewSessionStart(request, {
            filePath: path,
            fqcn: selected.fqcn,
            method: selected.method,
            widthDp: composeWidthDp,
            heightDp: composeHeightDp,
            density: liveDensity,
            night,
            locale,
            fontScale: fontScaleNum,
            showBackground: selected.showBackground ?? true,
            backgroundColor: selected.backgroundColor ?? null,
            showSystemUi: selected.showSystemUi ?? false,
            wallpaper: selected.wallpaper ?? -1,
            device: selected.device || null,
            theme: theme === "auto" ? null : theme,
            apiLevel: previewApiLevel > 0 ? previewApiLevel : DEFAULT_PREVIEW_API_LEVEL,
            previewWrapperProvider: selected.previewWrapperProvider ?? null,
            parameterProvider: selected.parameterProvider ?? null,
            parameterProviderIndex: 0,
            animationClock: sessionMode === "animation",
            autoPump: sessionMode === "interactive",
            compile: false,
          }),
        );
      });
    sessionChainRef.current = startPromise.catch(() => {});

    void (async () => {
      await Promise.resolve();
      if (!live) return;
      // Clear stale session info immediately when switching modes/previews so the old canvas
      // and frame stream cannot stay bound to a dying session while the new one starts.
      setSessionInfo(null);
      setSessionLoading(true);
      setSessionError(null);
      setClockTimeMs(0);
      setAnimPlaying(false);
      setLiveImageError(null);

      try {
        const info = await startPromise;
        if (!live || !info) return;
        setSessionInfo(info);
        setSessionError(null);
      } catch (e: unknown) {
        if (!live) return;
        if (!isCancelled(e)) {
          setSessionError(errorMessage(e));
        }
      } finally {
        if (sessionRequestRef.current === request) {
          sessionRequestRef.current = null;
        }
        if (live) {
          setSessionLoading(false);
        }
      }
    })();

    return () => {
      live = false;
      pointerDownRef.current = false;
      pointerDownPosRef.current = null;
      pendingMoveRef.current = null;
      if (moveThrottleTimerRef.current) {
        clearTimeout(moveThrottleTimerRef.current);
        moveThrottleTimerRef.current = null;
      }
      pendingTouchQueueRef.current = [];
      touchInFlightRef.current = false;
      pendingClockTimeRef.current = null;
      clockInFlightRef.current = false;
      if (sessionRequestRef.current === request) {
        sessionRequestRef.current = null;
        void commands.cancelRequest(request).catch(() => {});
      }
      if (isTauri()) {
        // Queue the stop after any in-flight start; the next effect's start queues after this
        // stop, so switching previews can never have the old stop kill the new session.
        sessionChainRef.current = sessionChainRef.current
          .catch(() => {})
          .then(() => commands.androidPreviewSessionStop().catch(() => {}));
      }
    };
  }, [
    isLiveSession,
    sessionMode,
    readyToRender,
    isCompose,
    selectedPreview,
    path,
    composeWidthDp,
    composeHeightDp,
    liveDensity,
    night,
    locale,
    fontScaleNum,
    theme,
    renderTrigger,
  ]);

  // Paint live frames delivered over the host's IPC Channel onto the preview canvas.
  useEffect(() => {
    if (!isLiveSession || !sessionInfo?.sessionId || !isTauri()) return;
    const sessionId = sessionInfo.sessionId;
    const canvas = previewCanvasRef.current;
    if (!canvas) return;
    let stopped = false;
    let decoding = false;
    let pendingFrame: PreviewFrame | null = null;
    let ctx: CanvasRenderingContext2D | null = canvas.getContext("2d");
    const streamRequest = nextRequestId();

    const paintFrame = async (frame: PreviewFrame) => {
      if (stopped) return;
      const mime = frame.mime || "image/png";
      if (typeof createImageBitmap === "function") {
        const blob = new Blob([decodeBase64(frame.dataBase64)], { type: mime });
        const bitmap = await createImageBitmap(blob);
        if (stopped) {
          bitmap.close();
          return;
        }
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          ctx = canvas.getContext("2d");
        } else if (!ctx) {
          ctx = canvas.getContext("2d");
        }
        ctx?.clearRect(0, 0, canvas.width, canvas.height);
        ctx?.drawImage(bitmap, 0, 0);
        bitmap.close();
      } else {
        const img = new Image();
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error("Live preview frame decode failed"));
          img.src = `data:${mime};base64,${frame.dataBase64}`;
        });
        if (stopped) return;
        const fw = img.naturalWidth || frame.width;
        const fh = img.naturalHeight || frame.height;
        if (canvas.width !== fw || canvas.height !== fh) {
          canvas.width = fw;
          canvas.height = fh;
          ctx = canvas.getContext("2d");
        } else if (!ctx) {
          ctx = canvas.getContext("2d");
        }
        ctx?.clearRect(0, 0, canvas.width, canvas.height);
        ctx?.drawImage(img, 0, 0);
      }
      setLiveImageError(null);
    };

    const pumpDecode = () => {
      if (decoding || stopped) return;
      const next = pendingFrame;
      if (!next) return;
      pendingFrame = null;
      decoding = true;
      void paintFrame(next)
        .catch(() => {})
        .finally(() => {
          decoding = false;
          if (!stopped && pendingFrame) {
            pumpDecode();
          }
        });
    };

    const onFrame = new Channel<PreviewFrame>();
    onFrame.onmessage = (frame) => {
      if (stopped) return;
      pendingFrame = frame;
      pumpDecode();
    };

    void call(commands.androidPreviewStreamFrames(streamRequest, sessionId, onFrame)).catch((e: unknown) => {
      if (!stopped && !isCancelled(e)) {
        setLiveImageError(errorMessage(e));
      }
    });

    return () => {
      stopped = true;
      pendingFrame = null;
      void commands.cancelRequest(streamRequest).catch(() => {});
    };
  }, [isLiveSession, sessionInfo?.sessionId]);

  // Receive asynchronous animation subscription / unsubscription events from the worker.
  useEffect(() => {
    if (!isLiveSession || !isTauri()) return;
    return onIdeEvent("androidPreviewAnimation", (ev) => {
      setSessionInfo((prev) => {
        if (!prev) return prev;
        if (ev.subscribed && ev.animation) {
          const nextAnims = prev.animations.some((a) => a.id === ev.animation!.id)
            ? prev.animations.map((a) => (a.id === ev.animation!.id ? ev.animation! : a))
            : [...prev.animations, ev.animation];
          return {
            ...prev,
            animations: nextAnims,
            maxDurationMs: ev.maxDurationMs ?? prev.maxDurationMs,
          };
        }
        if (!ev.subscribed && ev.animationId) {
          return {
            ...prev,
            animations: prev.animations.filter((a) => a.id !== ev.animationId),
          };
        }
        return prev;
      });
    });
  }, [isLiveSession]);

  const handleSeekClock = useCallback((nextTimeMs: number) => {
    const clamped = Math.max(0, Math.round(nextTimeMs));
    setClockTimeMs(clamped);
    clockTimeRef.current = clamped;
    if (!isTauri() || sessionModeRef.current !== "animation") return;
    if (clockInFlightRef.current) {
      pendingClockTimeRef.current = clamped;
      return;
    }
    const sendSeek = (targetMs: number) => {
      if (sessionModeRef.current !== "animation") {
        pendingClockTimeRef.current = null;
        return;
      }
      clockInFlightRef.current = true;
      call(commands.androidPreviewSetClockTime(null, targetMs))
        .then((info) => {
          if (sessionModeRef.current !== "animation") return;
          // Only update sessionInfo when tracked animations or duration actually changed;
          // replacing the object on every frame tears down the playback timer and re-renders the whole pane.
          setSessionInfo((prev) => {
            if (
              prev &&
              prev.sessionId === info.sessionId &&
              prev.maxDurationMs === info.maxDurationMs &&
              prev.animations.length === info.animations.length
            ) {
              return prev;
            }
            return info;
          });
        })
        .catch((e: unknown) => {
          if (sessionModeRef.current !== "animation") return;
          setSessionError(errorMessage(e));
        })
        .finally(() => {
          clockInFlightRef.current = false;
          const pending = pendingClockTimeRef.current;
          pendingClockTimeRef.current = null;
          if (pending !== null && pending !== targetMs && sessionModeRef.current === "animation") {
            sendSeek(pending);
          }
        });
    };
    pendingClockTimeRef.current = null;
    sendSeek(clamped);
  }, []);

  const handleUpdateAnimationStates = useCallback(
    (animationId: string, fromState: string | null, toState: string | null) => {
      if (!isTauri() || sessionModeRef.current !== "animation") return;
      call(commands.androidPreviewUpdateAnimationStates(animationId, fromState, toState))
        .then((info) => {
          if (sessionModeRef.current !== "animation") return;
          setSessionInfo(info);
        })
        .catch((e: unknown) => {
          if (sessionModeRef.current !== "animation") return;
          setSessionError(errorMessage(e));
        });
    },
    [],
  );

  // Playback loop for Animation Preview (~30fps serialized against in-flight clock seeks).
  const animMaxDurationMs = sessionInfo?.maxDurationMs ?? 0;
  useEffect(() => {
    if (sessionMode !== "animation" || !animPlaying || animMaxDurationMs <= 0) {
      return;
    }
    const speedFactor = Number(animSpeed) || 1;
    const tickMs = 33;
    const timer = setInterval(() => {
      if (clockInFlightRef.current) return;
      const next = clockTimeRef.current + Math.max(1, Math.round(tickMs * speedFactor));
      if (next > animMaxDurationMs) {
        if (animLoop) {
          handleSeekClock(0);
        } else {
          handleSeekClock(animMaxDurationMs);
          setAnimPlaying(false);
        }
      } else {
        handleSeekClock(next);
      }
    }, tickMs);
    return () => clearInterval(timer);
  }, [sessionMode, animPlaying, animLoop, animSpeed, animMaxDurationMs, handleSeekClock]);

  // Pointer input to Interactive Mode: `move` is throttled and coalesced (always scheduling a
  // trailing timer so short drags never silently drop their final displacement), while down/up/cancel
  // are serialized so `up` never races ahead of an in-flight event or drops a pending drag `move`.
  const sendTouch = useCallback(
    (action: "down" | "move" | "up" | "cancel", x: number, y: number, strictQueue = false) => {
      if (sessionModeRef.current !== "interactive") return;

      const clearMoveTimer = () => {
        if (moveThrottleTimerRef.current) {
          clearTimeout(moveThrottleTimerRef.current);
          moveThrottleTimerRef.current = null;
        }
      };

      const send = (nextX: number, nextY: number, nextAction: typeof action) => {
        if (sessionModeRef.current !== "interactive") {
          touchInFlightRef.current = false;
          pendingTouchQueueRef.current = [];
          pendingMoveRef.current = null;
          clearMoveTimer();
          return;
        }
        lastMoveSentRef.current = Date.now();
        touchInFlightRef.current = true;
        void commands
          .androidPreviewTouch(nextAction, nextX, nextY)
          .catch(() => {})
          .finally(() => {
            touchInFlightRef.current = false;
            if (sessionModeRef.current !== "interactive") {
              pendingTouchQueueRef.current = [];
              pendingMoveRef.current = null;
              clearMoveTimer();
              return;
            }
            const nextQueued = pendingTouchQueueRef.current.shift();
            if (nextQueued) {
              send(nextQueued.x, nextQueued.y, nextQueued.action);
              return;
            }
            const pending = pendingMoveRef.current;
            pendingMoveRef.current = null;
            if (pending && pointerDownRef.current) {
              clearMoveTimer();
              send(pending.x, pending.y, "move");
            }
          });
      };

      if (action === "move" && !strictQueue) {
        pendingMoveRef.current = { x, y };
        if (touchInFlightRef.current) return;
        const elapsed = Date.now() - lastMoveSentRef.current;
        if (elapsed < TOUCH_MOVE_THROTTLE_MS) {
          if (!moveThrottleTimerRef.current) {
            moveThrottleTimerRef.current = setTimeout(() => {
              moveThrottleTimerRef.current = null;
              if (touchInFlightRef.current || !pointerDownRef.current || sessionModeRef.current !== "interactive") {
                return;
              }
              const pending = pendingMoveRef.current;
              pendingMoveRef.current = null;
              if (pending) {
                send(pending.x, pending.y, "move");
              }
            }, TOUCH_MOVE_THROTTLE_MS - elapsed);
          }
          return;
        }
        clearMoveTimer();
        pendingMoveRef.current = null;
        send(x, y, "move");
        return;
      }

      clearMoveTimer();
      if (!strictQueue) {
        const pendingMove = pendingMoveRef.current;
        pendingMoveRef.current = null;
        if (action === "up" && pendingMove) {
          // Flush any throttled trailing drag position before releasing so fast swipes preserve motion.
          if (touchInFlightRef.current) {
            pendingTouchQueueRef.current.push({ action: "move", x: pendingMove.x, y: pendingMove.y });
            pendingTouchQueueRef.current.push({ action, x, y });
            return;
          }
          pendingTouchQueueRef.current.push({ action, x, y });
          send(pendingMove.x, pendingMove.y, "move");
          return;
        }
      }
      if (touchInFlightRef.current) {
        pendingTouchQueueRef.current.push({ action, x, y });
        return;
      }
      send(x, y, action);
    },
    [],
  );

  const dispatchPointer = useCallback(
    (action: "down" | "move" | "up" | "cancel", e: PointerEvent<HTMLCanvasElement>) => {
      if (sessionMode !== "interactive" || !isTauri()) return;
      const canvas = previewCanvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const natW = canvas.width || rect.width;
      const natH = canvas.height || rect.height;
      let x = Math.round(((e.clientX - rect.left) / rect.width) * natW);
      let y = Math.round(((e.clientY - rect.top) / rect.height) * natH);
      if (action === "down") {
        pointerDownPosRef.current = { x, y, moved: false };
      } else if (action === "move") {
        const start = pointerDownPosRef.current;
        if (start && !start.moved) {
          if (Math.hypot(x - start.x, y - start.y) < 4) return;
          start.moved = true;
        }
      } else {
        const start = pointerDownPosRef.current;
        pointerDownPosRef.current = null;
        if (action === "up" && start && !start.moved) {
          x = start.x;
          y = start.y;
        }
      }
      sendTouch(action, x, y);
    },
    // sendTouch is stable and reads the latest session mode through a ref.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [sessionMode],
  );

  const handleCanvasKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>) => {
      if (sessionMode !== "interactive" || !isTauri()) return;
      if (e.nativeEvent.isComposing || isComposingRef.current || e.key === "Process") return;
      const mapped = mapKeyboardEventToAndroidKey(e);
      if (!mapped) return;
      e.preventDefault();
      e.stopPropagation();
      void commands.androidPreviewKey(mapped).catch(() => {});
    },
    [sessionMode],
  );

  const handleImeCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const handleImeCompositionEnd = useCallback(
    (e: CompositionEvent<HTMLInputElement>) => {
      isComposingRef.current = false;
      const text = e.data;
      e.currentTarget.value = "";
      if (!text || sessionMode !== "interactive" || !isTauri()) return;
      void commands.androidPreviewKey(`TEXT:${text}`).catch(() => {});
    },
    [sessionMode],
  );

  const handleImeInput = useCallback(
    (e: FormEvent<HTMLInputElement>) => {
      if (isComposingRef.current) return;
      const text = e.currentTarget.value;
      e.currentTarget.value = "";
      if (!text || sessionMode !== "interactive" || !isTauri()) return;
      void commands.androidPreviewKey(`TEXT:${text}`).catch(() => {});
    },
    [sessionMode],
  );

  const handleLiveWheel = useCallback(
    (e: WheelEvent<HTMLCanvasElement>) => {
      if (sessionMode !== "interactive" || !isTauri() || pointerDownRef.current) return;
      const now = Date.now();
      if (now - lastWheelAtRef.current < 45) return;
      lastWheelAtRef.current = now;
      const canvas = previewCanvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const natW = canvas.width || rect.width;
      const natH = canvas.height || rect.height;
      const startX = Math.max(2, Math.min(natW - 2, Math.round(((e.clientX - rect.left) / rect.width) * natW)));
      const startY = Math.max(2, Math.min(natH - 2, Math.round(((e.clientY - rect.top) / rect.height) * natH)));
      const scaleX = natW / rect.width;
      const scaleY = natH / rect.height;
      const dx = Math.max(-320, Math.min(320, Math.round(e.deltaX * scaleX * 1.5)));
      const dy = Math.max(-320, Math.min(320, Math.round(e.deltaY * scaleY * 1.5)));
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
      e.preventDefault();
      const step1X = Math.max(0, Math.min(natW, startX - Math.round(dx * 0.33)));
      const step1Y = Math.max(0, Math.min(natH, startY - Math.round(dy * 0.33)));
      const step2X = Math.max(0, Math.min(natW, startX - Math.round(dx * 0.67)));
      const step2Y = Math.max(0, Math.min(natH, startY - Math.round(dy * 0.67)));
      const endX = Math.max(0, Math.min(natW, startX - dx));
      const endY = Math.max(0, Math.min(natH, startY - dy));
      sendTouch("down", startX, startY, true);
      sendTouch("move", step1X, step1Y, true);
      sendTouch("move", step2X, step2Y, true);
      sendTouch("move", endX, endY, true);
      sendTouch("up", endX, endY, true);
    },
    // sendTouch is stable.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [sessionMode],
  );

  const stepStaticZoom = useCallback((dir: -1 | 1) => {
    setStaticZoom((prev) => {
      const current = prev === "fit" ? 1 : prev;
      if (dir > 0) {
        const next = STATIC_ZOOM_STEPS.find((z) => z > current + 0.001);
        return next ?? STATIC_ZOOM_STEPS[STATIC_ZOOM_STEPS.length - 1] ?? current;
      }
      for (let i = STATIC_ZOOM_STEPS.length - 1; i >= 0; i--) {
        const step = STATIC_ZOOM_STEPS[i];
        if (step !== undefined && step < current - 0.001) return step;
      }
      return STATIC_ZOOM_STEPS[0] ?? current;
    });
  }, []);

  const handleStaticWheel = useCallback(
    (e: WheelEvent<HTMLDivElement>) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      stepStaticZoom(e.deltaY < 0 ? 1 : -1);
    },
    [stepStaticZoom],
  );

  const handleStaticMouseMove = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      const infos = rendered?.viewInfos;
      const img = staticImgRef.current;
      if (!infos || infos.length === 0 || !img || !rendered || rendered.width <= 0 || rendered.height <= 0) {
        setHoveredViewInfo((prev) => (prev ? null : prev));
        return;
      }
      const rect = img.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const px = ((e.clientX - rect.left) / rect.width) * rendered.width;
      const py = ((e.clientY - rect.top) / rect.height) * rendered.height;
      let best: PreviewViewInfo | null = null;
      let bestArea = Number.POSITIVE_INFINITY;
      for (const item of infos) {
        if (px < item.left || px > item.right || py < item.top || py > item.bottom) continue;
        const area = (item.right - item.left) * (item.bottom - item.top);
        if (!best || area < bestArea || (area === bestArea && (item.depth ?? 0) > (best.depth ?? 0))) {
          best = item;
          bestArea = area;
        }
      }
      setHoveredViewInfo((prev) => (prev === best ? prev : best));
    },
    [rendered],
  );

  const handleStaticMouseLeave = useCallback(() => {
    setHoveredViewInfo(null);
  }, []);

  const handleStaticClick = useCallback(() => {
    const lineNumber = hoveredViewInfo?.lineNumber;
    if (!hoveredViewInfo?.filePath || lineNumber == null || lineNumber <= 0) return;
    void editorService().openFile(hoveredViewInfo.filePath, {
      selection: { line: Math.max(0, lineNumber - 1), col: 0 },
      focus: true,
    });
  }, [hoveredViewInfo]);

  // Bi-directional highlight: sync editor caret line to matching static preview component.
  useEffect(() => {
    const infos = rendered?.viewInfos;
    if (isLiveSession || !infos || infos.length === 0) {
      setCursorViewInfo(null);
      return;
    }
    const matchLine = (editorPath: string, zeroBasedLine: number) => {
      const targetPath = normalizeFsPath(editorPath);
      const targetLine = zeroBasedLine + 1;
      let best: PreviewViewInfo | null = null;
      let bestArea = Number.POSITIVE_INFINITY;
      for (const item of infos) {
        if (!item.filePath || item.lineNumber !== targetLine) continue;
        if (normalizeFsPath(item.filePath) !== targetPath) continue;
        const area = (item.right - item.left) * (item.bottom - item.top);
        if (!best || area < bestArea || (area === bestArea && (item.depth ?? 0) > (best.depth ?? 0))) {
          best = item;
          bestArea = area;
        }
      }
      setCursorViewInfo((prev) => (prev === best ? prev : best));
    };
    const initial = editorService().activeCursor?.();
    if (initial) {
      matchLine(initial.path, initial.line);
    }
    return onEditorEvent((ev) => {
      if (ev.type === "caretMoved") {
        matchLine(ev.path, ev.line);
      }
    });
  }, [isLiveSession, rendered]);

  const toggleSessionMode = useCallback((target: "interactive" | "animation") => {
    setHoveredViewInfo(null);
    setCursorViewInfo(null);
    setSessionMode((prev) => (prev === target ? "static" : target));
  }, []);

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
          setHoveredViewInfo(null);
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
            <>
              <IconButton
                icon="resume"
                size="small"
                pressed={sessionMode === "interactive"}
                disabled={!readyToRender || missingUiTooling}
                title={sessionMode === "interactive" ? "Stop Interactive Mode" : "Interactive Mode"}
                aria-label={sessionMode === "interactive" ? tx("Stop Interactive Mode") : tx("Interactive Mode")}
                onClick={() => toggleSessionMode("interactive")}
              />
              <IconButton
                icon="clock"
                size="small"
                pressed={sessionMode === "animation"}
                disabled={!readyToRender || missingUiTooling}
                title={sessionMode === "animation" ? "Stop Animation Preview" : "Animation Preview"}
                aria-label={sessionMode === "animation" ? tx("Stop Animation Preview") : tx("Animation Preview")}
                onClick={() => toggleSessionMode("animation")}
              />
              <Checkbox
                className={styles.autoCompileToggle}
                checked={autoCompileOnSave}
                onChange={setAutoCompileOnSave}
                disabled={!readyToWork || missingUiTooling}
                label="Auto-compile on save"
                aria-label="Auto-compile on save"
              />
            </>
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
                  <span>
                    {listing ? (
                      <T>Compiling &amp; scanning previews…</T>
                    ) : sessionLoading ? (
                      <T>Starting live preview…</T>
                    ) : (
                      <T>Rendering…</T>
                    )}
                  </span>
                </div>
              )}

              {isLiveSession && sessionInfo && sessionInfo.sessionId > 0 ? (
                <div className={styles.frameCard}>
                  <div className={`${styles.deviceFrame} ${styles.interactiveFrame}`}>
                    <input
                      ref={imeInputRef}
                      type="text"
                      className={styles.imeInput}
                      autoComplete="off"
                      autoCorrect="off"
                      spellCheck={false}
                      aria-label={tx("Interactive keyboard input")}
                      onKeyDown={handleCanvasKeyDown}
                      onCompositionStart={handleImeCompositionStart}
                      onCompositionEnd={handleImeCompositionEnd}
                      onInput={handleImeInput}
                    />
                    <canvas
                      ref={previewCanvasRef}
                      className={styles.previewImage}
                      width={0}
                      height={0}
                      role="img"
                      aria-label={sessionMode === "animation" ? tx("Animation preview") : tx("Interactive preview")}
                      onWheel={handleLiveWheel}
                      onPointerDown={(e) => {
                        if (sessionMode !== "interactive") return;
                        e.preventDefault();
                        pointerDownRef.current = true;
                        imeInputRef.current?.focus({ preventScroll: true });
                        e.currentTarget.setPointerCapture?.(e.pointerId);
                        dispatchPointer("down", e);
                      }}
                      onPointerMove={(e) => {
                        if (sessionMode !== "interactive" || !pointerDownRef.current) return;
                        dispatchPointer("move", e);
                      }}
                      onPointerUp={(e) => {
                        if (sessionMode !== "interactive" || !pointerDownRef.current) return;
                        pointerDownRef.current = false;
                        dispatchPointer("up", e);
                        imeInputRef.current?.focus({ preventScroll: true });
                      }}
                      onPointerCancel={(e) => {
                        if (sessionMode !== "interactive" || !pointerDownRef.current) return;
                        pointerDownRef.current = false;
                        dispatchPointer("cancel", e);
                      }}
                    />
                  </div>
                  <div className={styles.frameMeta}>
                    <span className={styles.liveBadge}>
                      {sessionMode === "animation" ? <T>Animation Preview</T> : <T>Interactive Mode</T>}
                    </span>
                    {selectedPreview && <span>{selectedPreview.displayName}</span>}
                    <span>{`${densityNum} dpi`}</span>
                  </div>
                </div>
              ) : !isLiveSession && imageUrl ? (
                <div className={`${styles.frameCard} ${staticZoom !== "fit" ? styles.frameCardZoomed : ""}`}>
                  <div
                    className={`${styles.deviceFrame} ${staticZoom !== "fit" ? styles.deviceFrameZoomed : ""}`}
                    onWheel={handleStaticWheel}
                  >
                    <div
                      className={`${styles.staticInspectWrap} ${hoveredViewInfo?.filePath ? styles.staticInspectWrapClickable : ""}`}
                      onMouseMove={handleStaticMouseMove}
                      onMouseLeave={handleStaticMouseLeave}
                      onClick={handleStaticClick}
                    >
                      <img
                        ref={staticImgRef}
                        className={styles.previewImage}
                        style={
                          staticZoom !== "fit" && rendered && rendered.width > 0
                            ? {
                                width: `${Math.max(40, Math.round((rendered.width / Math.max(1, renderDensity / 160)) * staticZoom))}px`,
                                maxWidth: "none",
                                maxHeight: "none",
                              }
                            : undefined
                        }
                        src={imageUrl}
                        alt={isCompose ? tx("Jetpack Compose preview") : tx("Android layout preview")}
                        data-preview-version={rendered?.version}
                        draggable={false}
                      />
                      {cursorViewInfo &&
                        cursorViewInfo !== hoveredViewInfo &&
                        rendered &&
                        rendered.width > 0 &&
                        rendered.height > 0 &&
                        (() => {
                          const leftPct = Math.max(0, Math.min(100, (cursorViewInfo.left / rendered.width) * 100));
                          const topPct = Math.max(0, Math.min(100, (cursorViewInfo.top / rendered.height) * 100));
                          const widthPct = Math.max(
                            0,
                            Math.min(
                              100 - leftPct,
                              ((cursorViewInfo.right - cursorViewInfo.left) / rendered.width) * 100,
                            ),
                          );
                          const heightPct = Math.max(
                            0,
                            Math.min(
                              100 - topPct,
                              ((cursorViewInfo.bottom - cursorViewInfo.top) / rendered.height) * 100,
                            ),
                          );
                          return (
                            <div
                              className={styles.inspectBoxCursor}
                              style={{
                                left: `${leftPct}%`,
                                top: `${topPct}%`,
                                width: `${widthPct}%`,
                                height: `${heightPct}%`,
                              }}
                            />
                          );
                        })()}
                      {hoveredViewInfo &&
                        rendered &&
                        rendered.width > 0 &&
                        rendered.height > 0 &&
                        (() => {
                          const leftPct = Math.max(0, Math.min(100, (hoveredViewInfo.left / rendered.width) * 100));
                          const topPct = Math.max(0, Math.min(100, (hoveredViewInfo.top / rendered.height) * 100));
                          const widthPct = Math.max(
                            0,
                            Math.min(
                              100 - leftPct,
                              ((hoveredViewInfo.right - hoveredViewInfo.left) / rendered.width) * 100,
                            ),
                          );
                          const heightPct = Math.max(
                            0,
                            Math.min(
                              100 - topPct,
                              ((hoveredViewInfo.bottom - hoveredViewInfo.top) / rendered.height) * 100,
                            ),
                          );
                          const label = `${hoveredViewInfo.name ? `${hoveredViewInfo.name} · ` : ""}${hoveredViewInfo.fileName}:${hoveredViewInfo.lineNumber}`;
                          return (
                            <div
                              className={styles.inspectBox}
                              style={{
                                left: `${leftPct}%`,
                                top: `${topPct}%`,
                                width: `${widthPct}%`,
                                height: `${heightPct}%`,
                              }}
                            >
                              <span className={`${styles.inspectLabel} ${topPct < 8 ? styles.inspectLabelInside : ""}`}>
                                {label}
                              </span>
                            </div>
                          );
                        })()}
                    </div>
                  </div>
                  {rendered && (
                    <div className={styles.frameMeta}>
                      <span className={styles.zoomControls}>
                        <button
                          type="button"
                          className={styles.zoomBtn}
                          title={tx("Zoom out")}
                          onClick={() => stepStaticZoom(-1)}
                        >
                          −
                        </button>
                        <button
                          type="button"
                          className={styles.zoomBtn}
                          title={tx("Toggle Fit / 100%")}
                          onClick={() => setStaticZoom((z) => (z === "fit" ? 1 : "fit"))}
                        >
                          {staticZoom === "fit" ? "Fit" : `${Math.round(staticZoom * 100)}%`}
                        </button>
                        <button
                          type="button"
                          className={styles.zoomBtn}
                          title={tx("Zoom in")}
                          onClick={() => stepStaticZoom(1)}
                        >
                          +
                        </button>
                      </span>
                      {isCompose && selectedPreview && <span>{selectedPreview.displayName}</span>}
                      <span>{`${rendered.width}×${rendered.height} px · ${densityNum} dpi`}</span>
                      <span>{rendered.resolvedTheme}</span>
                      {rendered.variant && <span>{rendered.variant}</span>}
                    </div>
                  )}
                </div>
              ) : busy && !renderError ? (
                <div className={styles.stateWrap}>
                  <Spinner label={listing ? tx("Compiling & scanning previews…") : tx("Rendering…")} />
                </div>
              ) : !renderError ? (
                <div className={styles.stateWrap}>
                  <Button variant="secondary" onClick={() => triggerRefresh(true)}>
                    <T>Refresh Preview</T>
                  </Button>
                </div>
              ) : null}
            </div>
          )}

          {sessionMode === "animation" && (
            <AnimationPanel
              animations={sessionInfo?.animations ?? []}
              hasClock={Boolean(sessionInfo?.hasClock)}
              clockTimeMs={clockTimeMs}
              maxDurationMs={sessionInfo?.maxDurationMs ?? 0}
              playing={animPlaying}
              loop={animLoop}
              speed={animSpeed}
              busy={sessionLoading}
              onSeek={handleSeekClock}
              onTogglePlay={() => setAnimPlaying((p) => !p)}
              onToggleLoop={() => setAnimLoop((l) => !l)}
              onSpeedChange={setAnimSpeed}
              onUpdateStates={handleUpdateAnimationStates}
            />
          )}

          {!isLiveSession && (
            <DiagnosticsPanel
              diagnostics={rendered?.diagnostics ?? []}
              onBuildAndRefresh={!isCompose ? () => triggerRefresh(true, true) : undefined}
              busy={busy}
            />
          )}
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
