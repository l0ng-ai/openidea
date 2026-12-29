import { executeAction } from "./actions";
import { tx, txTemplate } from "./i18n";
import { IpcError } from "./ipc";
import { downloadJdkActions } from "./jdk";

/**
 * A Gradle sync whose Gradle JVM is too old or too new: the backend's summary leads with "Gradle runs
 * on Java 17, but this build needs JDK 25 or newer." or "This Gradle version does not support
 * Java 21. …" (`ide-build` `gradle_jvm_hint`).
 */
export function gradleJvmUnsuitable(message: string): boolean {
  return /^(Gradle runs on .+, but this build needs JDK \d+ or newer|This Gradle version does not support Java \d+)\./m.test(
    message,
  );
}

/** `message` with the backend's line about a Gradle JVM that is too new translated; Gradle's own output stays as it is. */
export function translateGradleJvmHint(message: string): string {
  return message.replace(/^This Gradle version does not support Java \d+\..*$/gm, (line) => txTemplate(line));
}

/** Opens Settings › Gradle, where the Gradle JVM is chosen. */
export function chooseGradleJvmAction(): { label: string; run: () => void } {
  return { label: tx("Choose Gradle JVM"), run: () => void executeAction("file.settings", "build.gradle") };
}

export function goSettingsAction() {
  return { label: tx("Go Settings…"), run: () => void executeAction("file.settings", "languages.go") };
}

export function goSdkRecovery(error: unknown) {
  if (!(error instanceof IpcError) || error.kind !== "invalidInput") return;
  const data = error.data;
  if (data?.type === "tool" && data.tool === "go" && !data.missing)
    return { body: txTemplate(error.message), actions: [goSettingsAction()] };
}

/** Recovery shared by build sync, run configurations and language-server import errors. */
export function buildToolRecovery(message: string) {
  if (message.startsWith("tsserver stopped because it reached its memory limit")) {
    const settings = {
      label: tx("Language Servers…"),
      run: () => void executeAction("file.settings", "languages.servers"),
    };
    return { body: message, actions: [settings] };
  }
  if (message.startsWith("The Java language server stopped because it reached its memory limit")) {
    const settings = {
      label: tx("Java Settings…"),
      run: () => void executeAction("file.settings", "languages.java"),
    };
    return { body: message, actions: [settings] };
  }
  if (message.startsWith("The Python language server stopped because it reached its memory limit")) {
    const settings = {
      label: tx("Language Servers…"),
      run: () => void executeAction("file.settings", "languages.servers"),
    };
    return { body: message, actions: [settings] };
  }
  // After a Gradle sync (`ide-host` `android_env`): the SDK, its platform-tools or a compile platform is missing.
  if (message.startsWith("The Android SDK")) {
    const settings = {
      label: tx("Android SDK Settings…"),
      run: () => void executeAction("file.settings", "languages.android"),
    };
    return { body: message, actions: [settings] };
  }
  // Debugging on an SSH run target whose interpreter has no debugpy: OpenIDEA's copy is uploaded there.
  if (message.startsWith("debugpy is not installed")) {
    const install = { label: tx("Install debugpy"), run: () => void executeAction("tools.install", "debugpy") };
    return { body: message, actions: [install] };
  }
  const actions = downloadJdkActions(message);
  if (/No plugin found for prefix '[^']+'/.test(message)) {
    // Offline, or without the user's mirrors: the plugin group metadata is not in the local repository.
    actions.push({ label: tx("Open Maven Settings"), run: () => void executeAction("file.settings", "build.maven") });
    const hint = tx(
      "Maven could not find a plugin the reload uses. In offline mode it must already be in the local repository: turn offline mode off and reload once. Otherwise check the settings.xml and local repository in Maven settings.",
    );
    return { body: `${hint}\n\n${message}`, actions };
  }
  // The message names both JVMs already; an installed JDK is usually enough, so choosing it comes first.
  if (gradleJvmUnsuitable(message))
    return { body: translateGradleJvmHint(message), actions: [chooseGradleJvmAction(), ...actions] };
  const incompatible = /Can't use Java .* and Gradle .* to import Gradle project/i.test(message);
  const missing = /command not found: ([^\r\n]+)|cannot start ([^\r\n]+?): [^\r\n]*\(os error [23]\)/i.exec(message);
  const command = (missing?.[1] ?? missing?.[2] ?? "").trim().replace(/^["'`]|["'`]$/g, "");
  const namedTool = /(?:^|[/\\])(?:mvn|mvnw|mvnd)(?:\.(?:cmd|bat|exe))?$/i.test(command)
    ? "maven"
    : /(?:^|[/\\])gradlew?(?:\.(?:bat|exe))?$/i.test(command)
      ? "gradle"
      : undefined;
  const recoveryTool = incompatible ? "gradle" : namedTool;
  if (!recoveryTool) return { body: message, actions };
  const label =
    recoveryTool === "maven"
      ? tx("Open Maven Settings")
      : incompatible
        ? tx("Choose Gradle JVM")
        : tx("Open Gradle Settings");
  actions.push({ label, run: () => void executeAction("file.settings", `build.${recoveryTool}`) });
  const hint = incompatible
    ? tx(
        "Choose a JDK compatible with this Gradle version in Gradle JVM. Download JDK is available in the JVM selector.",
      )
    : recoveryTool === "maven"
      ? tx(
          "Maven could not be started. Configure Maven home in Maven settings, install Maven on PATH, or use a project with a Maven wrapper.",
        )
      : tx(
          "Gradle could not be started. Configure a local installation in Gradle settings, install Gradle on PATH, or use a project with a Gradle wrapper.",
        );
  return { body: `${hint}\n\n${message}`, actions };
}
