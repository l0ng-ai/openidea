import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import type { AndroidPreviewStatus, AndroidSdkStatus, ProjectInfo } from "@/platform/ipc";

const status = vi.hoisted(() => ({ current: null as unknown }));
const previewStatus = vi.hoisted(() => ({
  current: {
    engineInstalled: true,
    engineVersion: "17.1.1-32.5.3",
    engineDir: "/data/android-preview/engine/17.1.1-32.5.3",
    estimatedDownloadBytes: 188 * 1024 * 1024,
    jdkReady: true,
    jdkHome: "/jdks/temurin-21",
    jdkMajor: 21,
    jdkArch: "x64",
    jdkError: null,
    minJava: 21,
    requiredArch: "x64",
    windowsArm64: false,
    cacheFiles: 3,
    cacheBytes: 2048,
    workerRunning: false,
    trusted: true,
    defaultTheme: null,
    resDirs: [],
    modulePath: null,
    variant: null,
    hasComposePreview: false,
    hasUiTooling: null,
  } as AndroidPreviewStatus,
}));
const listeners = vi.hoisted(() => new Map<string, () => void>());
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    onIdeEvent: (type: string, listener: () => void) => {
      listeners.set(type, listener);
      return () => listeners.delete(type);
    },
    commands: {
      ...actual.commands,
      androidSdkStatus: vi.fn(async () => ({ status: "ok", data: status.current })),
      androidPreviewStatus: vi.fn(async () => ({ status: "ok", data: previewStatus.current })),
      androidPreviewClearCache: vi.fn(async () => {
        previewStatus.current = { ...previewStatus.current, cacheFiles: 0, cacheBytes: 0 };
        return { status: "ok", data: { files: 3, bytes: 2048 } };
      }),
    },
  };
});

import { PageContext } from "../components/context";
import { AndroidPage } from "../languages/AndroidPage";
import { DEFAULT_SETTINGS } from "../model/schema";
import { openSettings, useSettingsDialog } from "../model/staging";

const PAGE_CONTEXTS = {
  project: { pageId: "languages.android", scope: "project" },
  global: { pageId: "languages.android", scope: "global" },
} as const;

function renderPage(answer: AndroidSdkStatus, scope: "project" | "global" = "project") {
  status.current = answer;
  useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS), project: { root: "/p" } as ProjectInfo });
  openSettings("languages.android");
  render(
    <PageContext.Provider value={PAGE_CONTEXTS[scope]}>
      <AndroidPage />
    </PageContext.Provider>,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Android settings page", () => {
  it("shows the detected SDK, where it comes from, and the sdkmanager command for what it lacks", async () => {
    renderPage({
      path: "/opt/android-sdk",
      source: "localProperties",
      variable: null,
      applied: true,
      gradlePath: null,
      missing: ["platform-tools", "platforms;android-36"],
      installCommand: 'sdkmanager --sdk_root=/opt/android-sdk platform-tools "platforms;android-36"',
    });
    await waitFor(() => expect(screen.getByText("sdk.dir in local.properties")).toBeInTheDocument());
    expect(screen.getByRole("textbox", { name: "Android SDK location" })).toHaveAttribute(
      "placeholder",
      "/opt/android-sdk",
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The Android SDK lacks platform-tools, platforms;android-36. Install with:");
    expect(alert).toHaveTextContent('sdkmanager --sdk_root=/opt/android-sdk platform-tools "platforms;android-36"');
  });

  it("says so when no SDK is found", async () => {
    renderPage({
      path: null,
      source: null,
      variable: null,
      applied: true,
      gradlePath: null,
      missing: [],
      installCommand: null,
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("No Android SDK was found.");
    expect(screen.getByRole("textbox", { name: "Android SDK location" })).toHaveAttribute(
      "placeholder",
      "Detected automatically",
    );
  });

  it("checks again after the listed packages were installed", async () => {
    renderPage({
      path: "/opt/android-sdk",
      source: "localProperties",
      variable: null,
      applied: true,
      gradlePath: null,
      missing: ["platforms;android-36"],
      installCommand: 'sdkmanager "platforms;android-36"',
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("The Android SDK lacks platforms;android-36.");
    status.current = {
      path: "/opt/android-sdk",
      source: "localProperties",
      variable: null,
      applied: true,
      gradlePath: null,
      missing: [],
      installCommand: null,
    };
    fireEvent.click(screen.getByRole("button", { name: "Check Again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("names the environment variable the SDK came from", async () => {
    renderPage({
      path: "/opt/android-sdk",
      source: "environment",
      variable: "ANDROID_SDK_ROOT",
      applied: true,
      gradlePath: null,
      missing: [],
      installCommand: null,
    });
    expect(await screen.findByText("ANDROID_SDK_ROOT")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says when Gradle uses the sdk.dir of local.properties instead of the setting", async () => {
    renderPage({
      path: "/chosen",
      source: "setting",
      variable: null,
      applied: true,
      gradlePath: "/opt/other-sdk",
      missing: [],
      installCommand: null,
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Gradle uses the sdk.dir of local.properties instead: /opt/other-sdk",
    );
  });

  it("shows an SDK the project does not get as detected only", async () => {
    renderPage({
      path: "/opt/android-sdk",
      source: "default",
      variable: null,
      applied: false,
      gradlePath: null,
      missing: [],
      installCommand: null,
    });
    expect(await screen.findByText(/Detected SDK/)).toBeInTheDocument();
    expect(screen.getByText(/Not applied/)).toBeInTheDocument();
    expect(screen.queryByText(/SDK in use/)).toBeNull();
  });

  it("does not call the project's SDK the global setting's", async () => {
    const answer: AndroidSdkStatus = {
      path: "/project-sdk",
      source: "setting",
      variable: null,
      applied: true,
      gradlePath: null,
      missing: [],
      installCommand: null,
    };
    renderPage(answer, "global");
    expect(await screen.findByText("This setting")).toBeInTheDocument();
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.languages.android.sdk = "/project-sdk";
    act(() => useProject.setState({ settings }));
    expect(await screen.findByText("The project's own setting")).toBeInTheDocument();
  });

  it("looks again when its window gets the focus, keeping the last answer meanwhile", async () => {
    const answer: AndroidSdkStatus = {
      path: "/sdk-a",
      source: "default",
      variable: null,
      applied: true,
      gradlePath: null,
      missing: [],
      installCommand: null,
    };
    renderPage(answer);
    expect(await screen.findByText("/sdk-a")).toBeInTheDocument();
    status.current = { ...answer, path: "/sdk-b" };
    fireEvent.focus(window);
    expect(screen.getByText("/sdk-a")).toBeInTheDocument();
    expect(await screen.findByText("/sdk-b")).toBeInTheDocument();
  });

  it("shows the new SDK once Reload Environment applied it, also when it got the focus before", async () => {
    const answer: AndroidSdkStatus = {
      path: "/sdk-a",
      source: "environment",
      variable: "ANDROID_HOME",
      applied: true,
      gradlePath: null,
      missing: [],
      installCommand: null,
    };
    renderPage(answer);
    expect(await screen.findByText("/sdk-a")).toBeInTheDocument();
    fireEvent.focus(window);
    await act(async () => {});
    expect(screen.getByText("/sdk-a")).toBeInTheDocument();
    status.current = { ...answer, path: "/sdk-b" };
    act(() => listeners.get("androidSdkChanged")?.());
    expect(await screen.findByText("/sdk-b")).toBeInTheDocument();
  });

  it("tells a failed lookup from a missing SDK, and retries it", async () => {
    const lookup = vi.mocked((await import("@/platform/ipc")).commands.androidSdkStatus);
    lookup.mockResolvedValueOnce({
      status: "error",
      error: { kind: "unavailable", message: "x", data: null },
    } as never);
    renderPage({
      path: null,
      source: null,
      variable: null,
      applied: true,
      gradlePath: null,
      missing: [],
      installCommand: null,
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t look up the Android SDK.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("No Android SDK was found.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("No Android SDK was found."));
    expect(screen.queryByText("Couldn’t look up the Android SDK.")).toBeNull();
  });

  it("keeps this computer's adb always enabled and adds and removes SSH adb sources", async () => {
    renderPage({
      path: "/opt/android-sdk",
      source: "default",
      variable: null,
      applied: true,
      gradlePath: null,
      missing: [],
      installCommand: null,
    });
    const local = screen.getByRole("checkbox", { name: "This computer's adb" });
    expect(local).toBeChecked();
    expect(local).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Add SSH source" }));
    const address = await screen.findByRole("textbox", { name: "adb server address on the SSH host" });
    const port = screen.getByRole("textbox", { name: "adb server port on the SSH host" });
    expect(address).toHaveValue("127.0.0.1");
    expect(port).toHaveValue("5037");
    const enable = screen.getByRole("checkbox", { name: "Enable SSH adb source" });
    expect(enable).toBeChecked();
    fireEvent.click(enable);
    expect(enable).not.toBeChecked();
    expect(local).toBeChecked();
    expect(local).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(screen.queryByRole("textbox", { name: "adb server address on the SSH host" })).toBeNull(),
    );
    expect(local).toBeChecked();
  });

  it("shows Layout Preview engine, JDK 21+ status, cache clearing, and default device/theme controls", async () => {
    previewStatus.current = {
      ...previewStatus.current,
      engineInstalled: true,
      jdkReady: true,
      jdkMajor: 25,
      jdkArch: "x64",
      cacheFiles: 4,
      cacheBytes: 4096,
    };
    renderPage({
      path: "/opt/android-sdk",
      source: "default",
      variable: null,
      applied: true,
      gradlePath: null,
      missing: [],
      installCommand: null,
    });
    expect(await screen.findByText("Installed (17.1.1-32.5.3)")).toBeInTheDocument();
    expect(screen.getByText("JDK 25 (x64)")).toBeInTheDocument();
    expect(screen.getByText("4 files (4.0 KB)")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear Cache" }));
    expect(await screen.findByText("Empty")).toBeInTheDocument();
  });
});
