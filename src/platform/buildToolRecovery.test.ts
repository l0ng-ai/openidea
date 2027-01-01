import { afterEach, expect, it, vi } from "vitest";

const executeAction = vi.hoisted(() => vi.fn());
vi.mock("./actions", async (original) => ({
  ...(await original<typeof import("./actions")>()),
  executeAction,
}));
import { registerAction } from "./actions";
import { buildToolRecovery } from "./buildToolRecovery";
import { setLocale } from "./i18n";
import { DOWNLOAD_JDK_ACTION } from "./jdk";

afterEach(() => vi.clearAllMocks());

it.each([
  ["cannot start mvn: No such file or directory (os error 2)", "maven"],
  ["command not found: mvn", "maven"],
  ["command not found: /opt/apache maven/bin/mvn", "maven"],
  ["command not found: C:\\Maven\\bin\\mvn.cmd", "maven"],
  ["cannot start gradle: No such file or directory (os error 2)", "gradle"],
  ["command not found: gradle", "gradle"],
  ["command not found: C:\\Gradle\\bin\\gradle.bat", "gradle"],
  ["command not found: ./gradlew", "gradle"],
])("links missing build tool to its settings: %s", (message, tool) => {
  const result = buildToolRecovery(message);
  expect(result.body).toContain(`${tool === "maven" ? "Maven" : "Gradle"} could not be started`);
  expect(result.body).toContain(message);
  expect(result.actions).toHaveLength(1);
  result.actions[0]!.run();
  expect(executeAction).toHaveBeenCalledWith("file.settings", `build.${tool}`);
});

it("links the reported Gradle import rejection to the Gradle JVM picker and its JDK download", () => {
  const message =
    "Nov 9, 2026, 3:49:11 PM Can't use Java 27.0.1.0.3 and Gradle 9.7.1 to import Gradle project kotlin-gradle.";
  const result = buildToolRecovery(message);
  expect(result.body).toContain("Download JDK");
  expect(result.actions[0]!.label).toBe("Choose Gradle JVM");
  result.actions[0]!.run();
  expect(executeAction).toHaveBeenCalledWith("file.settings", "build.gradle");
});

it.each([
  "command not found: npm",
  "Maven tests failed",
  "Gradle build failed",
  "cannot start mvn: Permission denied (os error 13)",
])("leaves unrelated failures alone: %s", (message) => {
  expect(buildToolRecovery(message)).toEqual({ body: message, actions: [] });
});

it("links tsserver running out of memory to the language server settings", () => {
  const message =
    "tsserver stopped because it reached its memory limit and is restarted, so code intelligence may pause or miss results. Raise typescript.tsserver.maxTsServerMemory (in MB) in the server's Workspace Configuration.";
  const result = buildToolRecovery(message);
  expect(result.body).toBe(message);
  expect(result.actions.map((a) => a.label)).toEqual(["Language Servers…"]);
  result.actions[0]!.run();
  expect(executeAction).toHaveBeenCalledWith("file.settings", "languages.servers");
});

it("links jdtls running out of memory to the Java settings", () => {
  const message =
    "The Java language server stopped because it reached its memory limit and is restarted, so code intelligence may pause. If this happens again, raise the limit in its JVM options, for example -Xmx4g.";
  const result = buildToolRecovery(message);
  expect(result.body).toBe(message);
  expect(result.actions.map((a) => a.label)).toEqual(["Java Settings…"]);
  result.actions[0]!.run();
  expect(executeAction).toHaveBeenCalledWith("file.settings", "languages.java");
});

it("links the Python language server running out of memory to the language server settings", () => {
  const message =
    "The Python language server stopped because it reached its memory limit and is restarted, so code intelligence may pause. If this happens again, raise Node.js's memory limit, for example with NODE_OPTIONS=--max-old-space-size=4096 in the server's environment.";
  const result = buildToolRecovery(message);
  expect(result.body).toBe(message);
  expect(result.actions.map((a) => a.label)).toEqual(["Language Servers…"]);
  result.actions[0]!.run();
  expect(executeAction).toHaveBeenCalledWith("file.settings", "languages.servers");
});

it("explains a plugin prefix Maven cannot resolve offline and links Maven settings", () => {
  const message =
    "No plugin found for prefix 'help' in the current project and in the plugin groups [org.apache.maven.plugins, org.codehaus.mojo] available from the repositories [local (C:\\Users\\dev\\.m2\\repository)]";
  const result = buildToolRecovery(message);
  expect(result.body).toContain("turn offline mode off and reload once");
  expect(result.body).toContain(message);
  expect(result.actions.map((a) => a.label)).toEqual(["Open Maven Settings"]);
  result.actions[0]!.run();
  expect(executeAction).toHaveBeenCalledWith("file.settings", "build.maven");
});

it("offers OpenIDEA's debugpy when an SSH target's interpreter has none", () => {
  const message = "debugpy is not installed for python3 on me@box. Install OpenIDEA's copy";
  const result = buildToolRecovery(message);
  expect(result.body).toBe(message);
  result.actions[0]!.run();
  expect(executeAction).toHaveBeenCalledWith("tools.install", "debugpy");
});

it.each([
  "The Android SDK was not found. Set its location in Settings › Languages & Frameworks › Android, or install it with Android Studio or the Android command-line tools (sdkmanager).",
  'The Android SDK at /opt/sdk lacks platforms;android-36. Install with: sdkmanager --sdk_root=/opt/sdk "platforms;android-36"',
])("links an Android SDK report to the Android settings: %s", (message) => {
  const result = buildToolRecovery(message);
  expect(result.body).toBe(message);
  result.actions[0]!.run();
  expect(executeAction).toHaveBeenCalledWith("file.settings", "languages.android");
});

it("offers the Gradle JVM first when a sync's build needs a newer JVM than Gradle runs on", () => {
  const message =
    "Gradle runs on Java 17, but this build needs JDK 25 or newer.\n" +
    "Dependency requires at least JVM runtime version 25. This build uses a Java 17 JVM.";
  const result = buildToolRecovery(message);
  expect(result.body).toBe(message);
  expect(result.actions[0]!.label).toBe("Choose Gradle JVM");
  result.actions[0]!.run();
  expect(executeAction).toHaveBeenCalledWith("file.settings", "build.gradle");
});

it("offers only the Gradle JVM when it is too new for the project's Gradle", () => {
  const off = registerAction({ id: DOWNLOAD_JDK_ACTION, title: "Download JDK", hidden: true, run: () => {} });
  const message =
    "This Gradle version does not support Java 21. " +
    "Choose an older Gradle JVM or use a newer Gradle version.\n" +
    "BUG! exception in phase 'semantic analysis' in source unit '_BuildScript_' Unsupported class file major version 65";
  const result = buildToolRecovery(message);
  off();
  expect(result.body).toBe(message);
  expect(result.actions.map((action) => action.label)).toEqual(["Choose Gradle JVM"]);
});

it("translates the hint about a Gradle JVM that is too new and leaves Gradle's output alone", async () => {
  await setLocale("zh");
  try {
    const { body } = buildToolRecovery(
      "This Gradle version does not support Java 21. Choose an older Gradle JVM or use a newer Gradle version.\nBUG! exception",
    );
    expect(body).toBe(
      "此 Gradle 版本不支持 Java 21。请选择较旧的 Gradle JVM，或使用较新的 Gradle 版本。\nBUG! exception",
    );
  } finally {
    await setLocale("en");
  }
});
