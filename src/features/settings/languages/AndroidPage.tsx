/**
 * Settings › Languages & Frameworks › Android: Android Studio's "Android SDK Location"
 * plus Android Layout Preview engine, JDK 21+ runtime, cache, and default device/theme.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import { ANDROID_DEVICE_PRESETS, ANDROID_THEME_PRESETS, formatByteSize } from "@/platform/androidPreviewPresets";
import { tx } from "@/platform/i18n";
import {
  call,
  commands,
  isCancelled,
  isTauri,
  nextRequestId,
  onIdeEvent,
  type AndroidPreviewStatus,
  type AndroidSdkStatus,
  type InstallEvent,
} from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { Button, Checkbox, Icon, IconButton, Input, ProgressBar, Spinner, T, type SelectOption } from "@/ui";
import type { RemoteAdbSourceValid } from "@/platform/languageSettings";
import { useAppliedSetting, usePageContext, useSetting } from "../components/context";
import { NumberInput, Row, Section, SettingSelect } from "../components/Form";
import { SshConfigSelect, useSshConfigs } from "../components/SshConfigSelect";
import { tildify } from "./components";
import { PathInput } from "./PathInput";
import styles from "./Sdk.module.css";

/** Where the SDK in use comes from; `overridden`: not from the global value being edited, but the project's own. */
function sourceLabel(status: AndroidSdkStatus, overridden: boolean): string {
  if (status.source === "setting") return overridden ? tx("The project's own setting") : tx("This setting");
  if (status.source === "localProperties") return tx("sdk.dir in local.properties");
  if (status.source === "environment") return status.variable ?? "ANDROID_HOME";
  return tx("Default location");
}

/** The status of a lookup that failed (as opposed to one that found no SDK). */
const FAILED = "failed" as const;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const DEFAULT_ADB_HOST = "127.0.0.1";

export function AndroidPage() {
  const root = useProject((s) => s.project?.root ?? null);
  const isRemote = useRemote((s) => s.session !== null);
  // The applied value: the backend resolves the SDK from the saved settings, not the staged ones.
  const sdk = useProject((s) => s.settings?.languages?.android?.sdk ?? "");
  const { scope } = usePageContext();
  const globalSdk = useAppliedSetting<string>("languages.android.sdk", "global");
  const overridden = scope === "global" && sdk !== globalSdk;
  const [status, setStatus] = useState<{
    root: string;
    sdk: string;
    value: AndroidSdkStatus | typeof FAILED;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(0);

  const [previewStatus, setPreviewStatus] = useState<AndroidPreviewStatus | null>(null);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [previewBusy, setPreviewBusy] = useState<"engine" | "jdk" | "cache" | null>(null);
  const [previewProgress, setPreviewProgress] = useState<{ fraction: number | null; message: string } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewReqRef = useRef<number | null>(null);
  const [remoteAdbSources, setRemoteAdbSources] = useSetting<RemoteAdbSourceValid[]>(
    "languages.android.remoteAdbSources",
  );
  const sources = remoteAdbSources ?? [];
  const sshConfigs = useSshConfigs();
  const updateSource = (id: string, patch: Partial<RemoteAdbSourceValid>) =>
    setRemoteAdbSources(sources.map((source) => (source.id === id ? { ...source, ...patch } : source)));
  const removeSource = (id: string) => setRemoteAdbSources(sources.filter((source) => source.id !== id));
  const addSource = () => {
    let n = 1;
    while (sources.some((source) => source.id === `adb${n}`)) n++;
    setRemoteAdbSources([
      ...sources,
      {
        id: `adb${n}`,
        sshConfig: sshConfigs[0]?.id ?? "",
        host: DEFAULT_ADB_HOST,
        port: 5037,
        enabled: true,
      },
    ]);
  };

  useEffect(() => {
    if (!root) return;
    const request = ++latest.current;
    call(commands.androidSdkStatus())
      .catch(() => FAILED)
      .then((value) => {
        if (request === latest.current) setStatus({ root, sdk, value });
      });
  }, [root, sdk, attempt]);

  useEffect(() => {
    if (isRemote || !isTauri() || typeof commands.androidPreviewStatus !== "function") return;
    let live = true;
    call(commands.androidPreviewStatus(null))
      .then((next) => {
        if (live) setPreviewStatus(next);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [isRemote, root, previewAttempt]);

  // A Gradle sync or Reload Environment may change the SDK or what it lacks, the trust whether it is
  // applied; an edited local.properties or an sdkmanager run happen outside this window.
  useEffect(() => {
    const again = () => {
      setAttempt((n) => n + 1);
      setPreviewAttempt((n) => n + 1);
    };
    const disposers = [onIdeEvent("androidSdkChanged", again), onIdeEvent("projectTrustChanged", again)];
    window.addEventListener("focus", again);
    return () => {
      for (const dispose of disposers) dispose();
      window.removeEventListener("focus", again);
    };
  }, []);

  useEffect(() => {
    return () => {
      if (previewReqRef.current !== null) {
        void commands.cancelRequest(previewReqRef.current).catch(() => {});
        previewReqRef.current = null;
      }
    };
  }, []);

  const installEngine = useCallback(
    (reinstall: boolean) => {
      if (previewBusy || !isTauri()) return;
      const req = nextRequestId();
      previewReqRef.current = req;
      setPreviewBusy("engine");
      setPreviewError(null);
      setPreviewProgress({ fraction: null, message: tx("Preparing preview engine download…") });
      const onEvent = new Channel<InstallEvent>();
      onEvent.onmessage = (ev) => {
        setPreviewProgress((prev) =>
          ev.type === "progress"
            ? { fraction: ev.fraction, message: ev.message }
            : { fraction: prev?.fraction ?? null, message: ev.text },
        );
      };
      call(commands.androidPreviewInstallEngine(reinstall, req, onEvent))
        .then((next) => setPreviewStatus(next))
        .catch((e: unknown) => {
          if (!isCancelled(e)) setPreviewError(errorText(e));
        })
        .finally(() => {
          if (previewReqRef.current === req) previewReqRef.current = null;
          setPreviewBusy(null);
          setPreviewProgress(null);
        });
    },
    [previewBusy],
  );

  const downloadPreviewJdk = useCallback(() => {
    if (previewBusy || !isTauri()) return;
    const req = nextRequestId();
    previewReqRef.current = req;
    setPreviewBusy("jdk");
    setPreviewError(null);
    setPreviewProgress({ fraction: null, message: tx("Preparing JDK 21 download…") });
    const onEvent = new Channel<InstallEvent>();
    onEvent.onmessage = (ev) => {
      setPreviewProgress((prev) =>
        ev.type === "progress"
          ? { fraction: ev.fraction, message: ev.message }
          : { fraction: prev?.fraction ?? null, message: ev.text },
      );
    };
    call(commands.androidPreviewDownloadJdk(req, onEvent))
      .then((next) => setPreviewStatus(next))
      .catch((e: unknown) => {
        if (!isCancelled(e)) setPreviewError(errorText(e));
      })
      .finally(() => {
        if (previewReqRef.current === req) previewReqRef.current = null;
        setPreviewBusy(null);
        setPreviewProgress(null);
      });
  }, [previewBusy]);

  const cancelPreviewTask = useCallback(() => {
    const req = previewReqRef.current;
    if (req !== null) {
      previewReqRef.current = null;
      void commands.cancelRequest(req).catch(() => {});
    }
  }, []);

  const clearPreviewCache = useCallback(() => {
    if (previewBusy || !isTauri()) return;
    setPreviewBusy("cache");
    setPreviewError(null);
    call(commands.androidPreviewClearCache())
      .then(() => setPreviewAttempt((n) => n + 1))
      .catch((e: unknown) => setPreviewError(errorText(e)))
      .finally(() => setPreviewBusy(null));
  }, [previewBusy]);

  const deviceOptions = useMemo<SelectOption[]>(
    () => [
      { value: "", label: "Default (Pixel 8)" },
      ...ANDROID_DEVICE_PRESETS.map((d) => ({
        value: d.id,
        label: d.translatable ? tx(d.name) : d.name,
        verbatim: !d.translatable,
        detail: `${d.widthPx}×${d.heightPx}`,
        verbatimDetail: true,
      })),
    ],
    [],
  );

  const themeOptions = useMemo<SelectOption[]>(
    () => [
      { value: "", label: "Auto (AndroidManifest.xml)" },
      ...ANDROID_THEME_PRESETS.map((t) => ({
        value: t.value,
        label: t.name,
        verbatim: true,
      })),
    ],
    [],
  );

  // An answer for another project or an older value is not this one's; the last one shows until the next arrives.
  const answer = status?.root === root && status.sdk === sdk ? status.value : undefined;
  const failed = answer === FAILED;
  const current = failed ? null : answer;
  const detected = current && current.source !== "setting" ? current.path : null;
  const packages = current?.missing.join(", ") ?? "";
  const engineSize = previewStatus ? formatByteSize(previewStatus.estimatedDownloadBytes) : "~188 MB";
  return (
    <div className={styles.page}>
      {failed && (
        <div className={styles.error} role="alert">
          <T>Couldn’t look up the Android SDK.</T>{" "}
          <Button onClick={() => setAttempt((n) => n + 1)}>
            <T>Retry</T>
          </Button>
        </div>
      )}
      {current && !current.path ? (
        <div className={styles.error} role="alert">
          <T>
            No Android SDK was found. Choose its folder, or install it with Android Studio or the Android command-line
            tools.
          </T>{" "}
          <Button onClick={() => setAttempt((n) => n + 1)}>
            <T>Check Again</T>
          </Button>
        </div>
      ) : null}
      {current?.gradlePath && (
        <div className={styles.error} role="alert">
          {tx`Gradle uses the sdk.dir of local.properties instead: ${tildify(current.gradlePath)}`}
        </div>
      )}
      {packages && (
        <div className={styles.error} role="alert">
          {tx`The Android SDK lacks ${packages}. Install with:`}{" "}
          <Button onClick={() => setAttempt((n) => n + 1)}>
            <T>Check Again</T>
          </Button>
          <div className={styles.command}>{current?.installCommand}</div>
        </div>
      )}
      <Section>
        <PathInput
          k="languages.android.sdk"
          label="Android SDK location"
          placeholder={detected ? tildify(detected) : tx("Detected automatically")}
          title="Select Android SDK Folder"
          hint="SDK used by Gradle, the language servers, runs and terminals of a trusted Android project (ANDROID_HOME, ANDROID_SDK_ROOT). Empty detects it from the project's .envrc, local.properties, the environment or the default location."
        />
        {root && (
          <Row
            label={current?.path && !current.applied ? "Detected SDK" : "SDK in use"}
            hint={
              current?.source ? (
                <>
                  {sourceLabel(current, overridden)}
                  {!current.applied && (
                    <>
                      {" · "}
                      <T>Not applied yet: needs a trusted Android project and, after a change, a Gradle sync</T>
                    </>
                  )}
                </>
              ) : null
            }
          >
            {current === undefined ? (
              <Spinner size={14} />
            ) : (
              <span className={styles.path} title={current?.path ?? undefined}>
                {current?.path ? tildify(current.path) : "—"}
              </span>
            )}
          </Row>
        )}
      </Section>

      <Section title="ADB sources">
        {isRemote ? (
          <Row label="ADB over SSH">
            <span className={styles.note}>
              <T>ADB over SSH is only available for projects opened on this computer.</T>
            </span>
          </Row>
        ) : (
          <>
            <div className={styles.adbSources}>
              <div className={styles.adbSourceRow}>
                <Checkbox
                  checked
                  readOnly
                  onChange={() => {}}
                  label={
                    <span className={styles.adbSourceName}>
                      <T>This computer's adb</T>
                    </span>
                  }
                />
                <span className={styles.adbSourceNote}>
                  <Icon name="lock" size={14} className={styles.adbSourceLock} />
                  <T>Always enabled</T>
                </span>
              </div>
              {sources.map((source) => (
                <div key={source.id} className={styles.adbSourceRow} role="group" aria-label={tx("SSH adb source")}>
                  <Checkbox
                    checked={source.enabled}
                    onChange={(enabled) => updateSource(source.id, { enabled })}
                    aria-label={tx("Enable SSH adb source")}
                  />
                  <SshConfigSelect
                    value={source.sshConfig}
                    onChange={(sshConfig) => updateSource(source.id, { sshConfig })}
                  />
                  <Input
                    className={styles.adbSourceHost}
                    value={source.host}
                    placeholder={DEFAULT_ADB_HOST}
                    aria-label={tx("adb server address on the SSH host")}
                    onChange={(e) => updateSource(source.id, { host: e.target.value })}
                  />
                  <NumberInput
                    value={source.port}
                    min={1}
                    max={65535}
                    integer
                    aria-label={tx("adb server port on the SSH host")}
                    onChange={(port) => updateSource(source.id, { port })}
                  />
                  <IconButton icon="minus" title="Remove" size="small" onClick={() => removeSource(source.id)} />
                </div>
              ))}
              <div>
                <IconButton icon="plus" title="Add SSH source" size="small" onClick={addSource} />
              </div>
            </div>
            <Row
              label="Devices"
              hint="Devices from this computer and every enabled SSH adb source are listed in the device chooser. Disabled sources are not contacted."
            >
              <span className={styles.note}>
                <T>Local adb is always enabled; add an SSH source to include devices attached to another computer.</T>
              </span>
            </Row>
          </>
        )}
      </Section>

      <Section title="Layout Preview">
        {isRemote ? (
          <Row label="Preview availability">
            <span className={styles.note}>
              <T>Android layout preview is only available locally.</T>
            </span>
          </Row>
        ) : (
          <>
            {previewError && (
              <div className={styles.error} role="alert">
                {previewError}
              </div>
            )}
            <Row
              label="Preview engine"
              hint={
                previewStatus?.engineInstalled
                  ? tildify(previewStatus.engineDir)
                  : tx`Layoutlib rendering engine (${engineSize}) downloaded on demand.`
              }
            >
              <div className={styles.interpreterRow}>
                {previewStatus === null ? (
                  <Spinner size={14} />
                ) : previewStatus.engineInstalled ? (
                  <>
                    <span className={styles.path}>{tx`Installed (${previewStatus.engineVersion})`}</span>
                    <Button disabled={!!previewBusy || !previewStatus.trusted} onClick={() => installEngine(true)}>
                      <T>Reinstall Engine</T>
                    </Button>
                  </>
                ) : (
                  <>
                    <span className={styles.note}>
                      <T>Not installed</T>
                    </span>
                    <Button
                      variant="primary"
                      disabled={!!previewBusy || !previewStatus.trusted}
                      onClick={() => installEngine(false)}
                    >
                      <T>Download Preview Engine</T>
                    </Button>
                  </>
                )}
                {previewBusy === "engine" && (
                  <Button onClick={cancelPreviewTask}>
                    <T>Cancel</T>
                  </Button>
                )}
              </div>
            </Row>

            {previewBusy === "engine" && previewProgress && (
              <Row label="Download progress">
                <div className={styles.downloadProgress}>
                  <ProgressBar value={previewProgress.fraction} aria-label={tx("Downloading Android preview engine")} />
                  <span className={styles.note}>{previewProgress.message}</span>
                </div>
              </Row>
            )}

            <Row
              label="Preview JDK"
              hint={
                previewStatus?.jdkReady && previewStatus.jdkHome
                  ? tildify(previewStatus.jdkHome)
                  : previewStatus?.windowsArm64
                    ? tx("Android layout preview on Windows ARM64 requires an x64 JDK 21 or newer.")
                    : tx("Android layout preview requires JDK 21 or newer.")
              }
            >
              <div className={styles.interpreterRow}>
                {previewStatus === null ? (
                  <Spinner size={14} />
                ) : previewStatus.jdkReady ? (
                  <span className={styles.path}>
                    {tx`JDK ${previewStatus.jdkMajor ?? 21} (${previewStatus.jdkArch ?? previewStatus.requiredArch})`}
                  </span>
                ) : (
                  <>
                    <span className={styles.sdkProblem}>
                      {previewStatus.windowsArm64 ? (
                        <T>x64 JDK 21 or newer is required</T>
                      ) : (
                        <T>JDK 21 or newer is required</T>
                      )}
                    </span>
                    <Button
                      variant="primary"
                      disabled={!!previewBusy || !previewStatus.trusted}
                      onClick={downloadPreviewJdk}
                    >
                      {previewStatus.windowsArm64 ? <T>Download x64 JDK 21</T> : <T>Download JDK 21</T>}
                    </Button>
                  </>
                )}
                {previewBusy === "jdk" && (
                  <Button onClick={cancelPreviewTask}>
                    <T>Cancel</T>
                  </Button>
                )}
              </div>
            </Row>

            {previewBusy === "jdk" && previewProgress && (
              <Row label="Download progress">
                <div className={styles.downloadProgress}>
                  <ProgressBar value={previewProgress.fraction} aria-label={tx("Downloading JDK 21")} />
                  <span className={styles.note}>{previewProgress.message}</span>
                </div>
              </Row>
            )}

            <Row
              label="Preview cache"
              hint="Cached PNG renders keyed by resources, configuration, and preview engine version."
            >
              <div className={styles.interpreterRow}>
                {previewStatus === null ? (
                  <Spinner size={14} />
                ) : (
                  <>
                    <span className={styles.path}>
                      {previewStatus.cacheFiles > 0
                        ? tx`${previewStatus.cacheFiles} files (${formatByteSize(previewStatus.cacheBytes)})`
                        : tx("Empty")}
                    </span>
                    <Button
                      disabled={!!previewBusy || !previewStatus.trusted || previewStatus.cacheFiles === 0}
                      onClick={clearPreviewCache}
                    >
                      <T>Clear Cache</T>
                    </Button>
                  </>
                )}
              </div>
            </Row>
          </>
        )}

        <SettingSelect
          k="languages.android.previewDevice"
          label="Default device"
          options={deviceOptions}
          hint="Device frame selected when opening an Android XML layout preview."
        />
        <SettingSelect
          k="languages.android.previewTheme"
          label="Default theme"
          options={themeOptions}
          hint="Theme applied by default when previewing XML layouts; Auto reads android:theme from AndroidManifest.xml."
        />
      </Section>
    </div>
  );
}
