import { cleanup, render, screen, waitFor } from "@testing-library/react";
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
    renderPage({ path: null, source: null, missing: [], installCommand: null });
    expect(await screen.findByRole("alert")).toHaveTextContent("No Android SDK was found.");
    expect(screen.getByRole("textbox", { name: "Android SDK location" })).toHaveAttribute(
      "placeholder",
      "Detected automatically",
    );
  });
});
