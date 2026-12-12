/**
 * Settings › Languages & Frameworks › Android: Android Studio's "Android SDK Location". Children
 * of a trusted Android project (Gradle, kotlin-lsp, jdtls, runs, terminals) get the SDK as
 * `ANDROID_HOME` / `ANDROID_SDK_ROOT` with `platform-tools` on `PATH` (`ide-host` `android_env`).
 */
import { useEffect, useRef, useState } from "react";
import { call, commands, onIdeEvent, type AndroidSdkStatus } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { Button, Spinner, T } from "@/ui";
import { useAppliedSetting, usePageContext } from "../components/context";
import { Row, Section } from "../components/Form";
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

export function AndroidPage() {
  const root = useProject((s) => s.project?.root ?? null);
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
  useEffect(() => {
    if (!root) return;
    const request = ++latest.current;
    call(commands.androidSdkStatus())
      .catch(() => FAILED)
      .then((value) => {
        if (request === latest.current) setStatus({ root, sdk, value });
      });
  }, [root, sdk, attempt]);
  // A Gradle sync may change the compile SDKs the project needs, its trust whether it gets the SDK;
  // Reload Environment, an edited local.properties or an sdkmanager run happen outside this window.
  useEffect(() => {
    const again = () => setAttempt((n) => n + 1);
    const disposers = [onIdeEvent("projectRootsChanged", again), onIdeEvent("projectTrustChanged", again)];
    window.addEventListener("focus", again);
    return () => {
      for (const dispose of disposers) dispose();
      window.removeEventListener("focus", again);
    };
  }, []);

  // An answer for another project or an older value is not this one's; the last one shows until the next arrives.
  const answer = status?.root === root && status.sdk === sdk ? status.value : undefined;
  const failed = answer === FAILED;
  const current = failed ? null : answer;
  const detected = current && current.source !== "setting" ? current.path : null;
  const packages = current?.missing.join(", ") ?? "";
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
          hint="Gradle, kotlin-lsp, runs and terminals of a trusted Android project get it as ANDROID_HOME and ANDROID_SDK_ROOT, with platform-tools on PATH. Empty uses, in order: ANDROID_HOME or ANDROID_SDK_ROOT from the project's .envrc (the IDE then sets neither variable and adds nothing to PATH), sdk.dir in local.properties, ANDROID_HOME or ANDROID_SDK_ROOT, then the default location. Changing it restarts the Kotlin and Java language servers."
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
    </div>
  );
}
