import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import type { AndroidSdkStatus, ProjectInfo } from "@/platform/ipc";

const status = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      androidSdkStatus: vi.fn(async () => ({ status: "ok", data: status.current })),
    },
  };
});

import { PageContext } from "../components/context";
import { AndroidPage } from "../languages/AndroidPage";
import { DEFAULT_SETTINGS } from "../model/schema";
import { openSettings } from "../model/staging";

const PAGE_CONTEXT = { pageId: "languages.android", scope: "project" } as const;

function renderPage(answer: AndroidSdkStatus) {
  status.current = answer;
  useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS), project: { root: "/p" } as ProjectInfo });
  openSettings("languages.android");
  render(
    <PageContext.Provider value={PAGE_CONTEXT}>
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
    renderPage({ path: null, source: null, variable: null, gradlePath: null, missing: [], installCommand: null });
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
      gradlePath: null,
      missing: ["platforms;android-36"],
      installCommand: 'sdkmanager "platforms;android-36"',
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("The Android SDK lacks platforms;android-36.");
    status.current = {
      path: "/opt/android-sdk",
      source: "localProperties",
      variable: null,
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
      gradlePath: "/opt/other-sdk",
      missing: [],
      installCommand: null,
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Gradle uses the sdk.dir of local.properties instead: /opt/other-sdk",
    );
  });

  it("tells a failed lookup from a missing SDK, and retries it", async () => {
    const lookup = vi.mocked((await import("@/platform/ipc")).commands.androidSdkStatus);
    lookup.mockResolvedValueOnce({
      status: "error",
      error: { kind: "unavailable", message: "x", data: null },
    } as never);
    renderPage({ path: null, source: null, variable: null, gradlePath: null, missing: [], installCommand: null });
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t look up the Android SDK.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("No Android SDK was found.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("No Android SDK was found."));
    expect(screen.queryByText("Couldn’t look up the Android SDK.")).toBeNull();
  });
});
