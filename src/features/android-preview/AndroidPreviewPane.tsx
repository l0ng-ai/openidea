import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import { onEditorEvent } from "@/editor/api";
import { executeAction } from "@/platform/actions";
import {
  ANDROID_DENSITY_PRESETS,
  ANDROID_DEVICE_PRESETS,
  ANDROID_LOCALE_PRESETS,
  ANDROID_THEME_PRESETS,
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
  type InstallEvent,
  type PreviewDiagnostic,
} from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { Button, Icon, IconButton, ProgressBar, Select, Spinner, T, type SelectOption } from "@/ui";
import { registerPreviewTabController } from "./modes";
import { isAndroidResourceRelatedPath } from "./paths";
import styles from "./AndroidPreview.module.css";

/** Debounce after saving a layout XML or resource file before re-rendering. */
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

function DiagnosticsPanel({ diagnostics }: { diagnostics: PreviewDiagnostic[] }) {
  if (diagnostics.length === 0) return null;
  const seen = new Map<string, number>();
  return (
    <section className={styles.diagnostics} aria-label={tx("Android preview diagnostics")}>
      <div className={styles.diagnosticsHeader}>
        <Icon name="warning" size={14} className={styles.warnIcon} />
        <span>{tx`Render diagnostics (${diagnostics.length})`}</span>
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
                  <T>Custom View classes are not loaded in XML-only preview and are replaced with placeholder boxes.</T>
                </div>
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}

export function AndroidPreviewPane({ path, tabId, active }: { path: string; tabId: string; active: boolean }) {
  const isRemote = useRemote((s) => s.session !== null);
  const defaultDeviceSetting = useProject((s) => s.settings?.languages?.android?.previewDevice || "");
  const defaultThemeSetting = useProject((s) => s.settings?.languages?.android?.previewTheme || "");

  const initialPreset = findDevicePreset(defaultDeviceSetting || DEFAULT_PREVIEW_DEVICE_ID);
  const [deviceId, setDeviceId] = useState(initialPreset.id);
  const [landscape, setLandscape] = useState(Boolean(initialPreset.defaultLandscape));
  const [density, setDensity] = useState(String(initialPreset.density));
  const [night, setNight] = useState(false);
  const [locale, setLocale] = useState("en-US");
  const [theme, setTheme] = useState(defaultThemeSetting || DEFAULT_PREVIEW_THEME);

  const [status, setStatus] = useState<AndroidPreviewStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusTick, setStatusTick] = useState(0);

  const [downloadKind, setDownloadKind] = useState<"engine" | "jdk" | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const downloadRequestRef = useRef<number | null>(null);

  const [settledRender, setSettledRender] = useState<{ key: string; error: string | null } | null>(null);
  const [rendered, setRendered] = useState<AndroidPreviewRenderResult | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const [renderTrigger, setRenderTrigger] = useState<{ seq: number; force: boolean }>({ seq: 0, force: false });

  const renderRequestRef = useRef<number | null>(null);
  const renderingRef = useRef(false);
  const renderKeyRef = useRef("");
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const device = useMemo(() => findDevicePreset(deviceId), [deviceId]);
  const widthPx = landscape ? device.heightPx : device.widthPx;
  const heightPx = landscape ? device.widthPx : device.heightPx;
  const densityNum = Number(density) || device.density;

  const readyToRender = Boolean(
    active && !isRemote && isTauri() && status?.trusted && status.jdkReady && status.engineInstalled && !downloadKind,
  );
  const renderKey = `${path}|${widthPx}x${heightPx}|${densityNum}|${night}|${locale}|${theme}|${renderTrigger.seq}`;
  const rendering = readyToRender && settledRender?.key !== renderKey;
  const renderError = (settledRender?.key === renderKey ? settledRender.error : null) ?? imageError;

  useEffect(() => {
    renderKeyRef.current = renderKey;
    renderingRef.current = rendering;
  }, [renderKey, rendering]);

  const cancelActiveRender = useCallback(() => {
    const req = renderRequestRef.current;
    if (req !== null) {
      renderRequestRef.current = null;
      void commands.cancelRequest(req).catch(() => {});
    }
    renderingRef.current = false;
    setSettledRender({ key: renderKeyRef.current, error: null });
  }, []);

  const triggerRefresh = useCallback((force = true) => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    setRenderTrigger((prev) => ({ seq: prev.seq + 1, force }));
  }, []);

  const scheduleDebouncedRefresh = useCallback(() => {
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      setRenderTrigger((prev) => ({ seq: prev.seq + 1, force: false }));
    }, SAVE_DEBOUNCE_MS);
  }, []);

  useEffect(() => {
    return registerPreviewTabController(tabId, {
      refresh: () => triggerRefresh(true),
      cancel: cancelActiveRender,
      isRendering: () => renderingRef.current,
    });
  }, [tabId, triggerRefresh, cancelActiveRender]);

  // Cleanup timers and any active download/render requests on unmount.
  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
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

  // Auto-refresh with 400ms debounce after saving this layout or any Android resource/manifest file.
  useEffect(() => {
    if (!active || isRemote) return;
    const targetNorm = normalizePath(path);
    const offEditor = onEditorEvent((ev) => {
      if (ev.type !== "docSaved") return;
      if (normalizePath(ev.path) === targetNorm || isAndroidResourceRelatedPath(ev.path)) {
        scheduleDebouncedRefresh();
      }
    });
    const offFs = onIdeEvent("fsChanged", (ev) => {
      const changed = [...ev.created, ...ev.modified, ...ev.removed];
      if (changed.some((p) => normalizePath(p) === targetNorm || isAndroidResourceRelatedPath(p))) {
        scheduleDebouncedRefresh();
      }
    });
    return () => {
      offEditor();
      offFs();
    };
  }, [active, isRemote, path, scheduleDebouncedRefresh]);

  // Trigger layout render whenever inputs, readiness, or debounced save trigger change.
  useEffect(() => {
    if (!readyToRender) return;
    let live = true;
    const request = nextRequestId();
    renderRequestRef.current = request;
    renderingRef.current = true;

    call(
      commands.androidPreviewRender(request, {
        filePath: path,
        widthPx,
        heightPx,
        density: densityNum,
        night,
        locale,
        theme: theme === "auto" ? null : theme,
        apiLevel: DEFAULT_PREVIEW_API_LEVEL,
        force: renderTrigger.force,
      }),
    )
      .then((res) => {
        if (!live) return;
        setRendered(res);
        setImageError(null);
        setSettledRender({ key: renderKey, error: null });
      })
      .catch((e: unknown) => {
        if (!live) return;
        setSettledRender({ key: renderKey, error: isCancelled(e) ? null : errorMessage(e) });
      })
      .finally(() => {
        if (renderRequestRef.current === request) {
          renderRequestRef.current = null;
        }
        if (live) {
          renderingRef.current = false;
        }
      });

    return () => {
      live = false;
      if (renderRequestRef.current === request) {
        renderRequestRef.current = null;
        void commands.cancelRequest(request).catch(() => {});
      }
    };
  }, [readyToRender, path, widthPx, heightPx, densityNum, night, locale, theme, renderTrigger, renderKey]);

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

  const deviceOptions = useMemo<SelectOption[]>(
    () =>
      ANDROID_DEVICE_PRESETS.map((d) => ({
        value: d.id,
        label: d.translatable ? tx(d.name) : d.name,
        verbatim: !d.translatable,
        detail: `${d.widthPx}×${d.heightPx}`,
        verbatimDetail: true,
      })),
    [],
  );

  const densityOptions = useMemo<SelectOption[]>(
    () => ANDROID_DENSITY_PRESETS.map((d) => ({ value: d.value, label: d.name, verbatim: true })),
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
        label: "Auto (AndroidManifest.xml)",
        detail: status?.defaultTheme ?? undefined,
        verbatimDetail: true,
      },
      ...ANDROID_THEME_PRESETS.map((t) => ({
        value: t.value,
        label: t.name,
        verbatim: true,
      })),
    ],
    [status?.defaultTheme],
  );

  const handleDeviceChange = (nextId: string) => {
    const preset = findDevicePreset(nextId);
    setDeviceId(preset.id);
    setLandscape(Boolean(preset.defaultLandscape));
    setDensity(String(preset.density));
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
            disabled={!readyToRender}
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
          {rendering ? (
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
              disabled={!readyToRender}
              title="Refresh Preview"
              aria-label={tx("Refresh Preview")}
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

      {readyToRender && (
        <>
          {renderError && (
            <div className={styles.errorBanner} role="alert">
              <Icon name="error" size={14} className={styles.errorIcon} />
              <div className={styles.errorBannerText}>{renderError}</div>
              <Button size="small" onClick={() => triggerRefresh(true)}>
                <T>Retry</T>
              </Button>
            </div>
          )}

          <div className={styles.canvasWrap}>
            {rendering && (
              <div className={styles.renderingBadge} role="status" aria-live="polite">
                <Spinner size={12} />
                <span>
                  <T>Rendering…</T>
                </span>
              </div>
            )}

            {imageUrl ? (
              <div className={styles.frameCard}>
                <div className={styles.deviceFrame}>
                  <img
                    className={styles.previewImage}
                    src={imageUrl}
                    alt={tx("Android layout preview")}
                    data-preview-version={rendered?.version}
                    draggable={false}
                  />
                </div>
                {rendered && (
                  <div className={styles.frameMeta}>
                    <span>{`${rendered.width}×${rendered.height} px · ${densityNum} dpi`}</span>
                    <span>{rendered.resolvedTheme}</span>
                    {rendered.variant && <span>{rendered.variant}</span>}
                  </div>
                )}
              </div>
            ) : !rendering && !renderError ? (
              <div className={styles.stateWrap}>
                <Spinner label={tx("Rendering…")} />
              </div>
            ) : null}
          </div>

          <DiagnosticsPanel diagnostics={rendered?.diagnostics ?? []} />
        </>
      )}
    </div>
  );
}
