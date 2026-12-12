/**
 * Settings › Languages & Frameworks › Android: Android Studio's "Android SDK Location". Children
 * of a trusted Android project (Gradle, kotlin-lsp, jdtls, runs, terminals) get the SDK as
 * `ANDROID_HOME` / `ANDROID_SDK_ROOT` with `platform-tools` on `PATH` (`ide-host` `android_env`).
 */
import { useEffect, useRef, useState } from "react";
import { call, commands, type AndroidSdkStatus } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { Spinner, T } from "@/ui";
import { Row, Section } from "../components/Form";
import { tildify } from "./components";
import { PathInput } from "./PathInput";
import styles from "./Sdk.module.css";

/** Where the SDK in use comes from. */
function sourceLabel(source: string): string {
  if (source === "setting") return tx("This setting");
  if (source === "localProperties") return tx("sdk.dir in local.properties");
  if (source === "environment") return "ANDROID_HOME";
  return tx("Default location");
}

export function AndroidPage() {
  const root = useProject((s) => s.project?.root ?? null);
  // The applied value: the backend resolves the SDK from the saved settings, not the staged ones.
  const sdk = useProject((s) => s.settings?.languages?.android?.sdk ?? "");
  const [status, setStatus] = useState<{ root: string; sdk: string; value: AndroidSdkStatus | null } | null>(null);
  const latest = useRef(0);
  useEffect(() => {
    if (!root) return;
    const request = ++latest.current;
    call(commands.androidSdkStatus())
      .catch(() => null)
      .then((value) => {
        if (request === latest.current) setStatus({ root, sdk, value });
      });
  }, [root, sdk]);

  // An answer for another project or an older value is not this one's.
  const current = status?.root === root && status.sdk === sdk ? status.value : undefined;
  const detected = current && current.source !== "setting" ? current.path : null;
  const packages = current?.missing.join(", ") ?? "";
  return (
    <div className={styles.page}>
      {current === null || (current && !current.path) ? (
        <div className={styles.error} role="alert">
          <T>
            No Android SDK was found. Choose its folder, or install it with Android Studio or the Android command-line
            tools.
          </T>
        </div>
      ) : null}
      {packages && (
        <div className={styles.error} role="alert">
          {tx`The Android SDK lacks ${packages}. Install with:`}
          <div className={styles.command}>{current?.installCommand}</div>
        </div>
      )}
      <Section>
        <PathInput
          k="languages.android.sdk"
          label="Android SDK location"
          placeholder={detected ? tildify(detected) : tx("Detected automatically")}
          title="Select Android SDK Folder"
          hint="Gradle, kotlin-lsp, runs and terminals of this project get it as ANDROID_HOME and ANDROID_SDK_ROOT, with platform-tools on PATH. Empty uses sdk.dir in local.properties, then ANDROID_HOME, then the default location. Changing it restarts the Kotlin and Java language servers."
        />
        {root && (
          <Row label="SDK in use" hint={current?.source ? sourceLabel(current.source) : null}>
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
