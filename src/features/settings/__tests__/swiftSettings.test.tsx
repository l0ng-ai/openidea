import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import type { Sdk } from "@/platform/ipc";

const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });
const xcode = (path: string, name: string): Sdk => ({
  path,
  name,
  version: null,
  source: "system",
  home: `${path}/Contents/Developer`,
  extra: null,
});
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      sdkDetect: (kind: string) =>
        ok(
          kind === "xcode"
            ? [xcode("/Applications/Xcode.app", "Xcode 26.1"), xcode("/Applications/Xcode-beta.app", "Xcode-beta 26.2")]
            : [],
        ),
    },
  };
});

import { PageContext } from "../components/context";
import { SwiftPage } from "../languages/LanguagePages";
import { DEFAULT_SETTINGS } from "../model/schema";
import { openSettings } from "../model/staging";

const PAGE_CONTEXT = { pageId: "languages.swift", scope: "project" } as const;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Swift settings page", () => {
  it("lists the installed Xcodes after the xcode-select default", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.languages.swift.xcode = "/Applications/Xcode-beta.app";
    useProject.setState({ settings, project: null });
    openSettings("languages.swift");
    render(
      <PageContext.Provider value={PAGE_CONTEXT}>
        <SwiftPage />
      </PageContext.Provider>,
    );
    const combo = screen.getByRole("button", { name: "Xcode" });
    await waitFor(() => expect(combo).toHaveTextContent("Xcode-beta 26.2"));
    fireEvent.click(combo);
    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining("xcode-select"),
      expect.stringContaining("Xcode 26.1"),
      expect.stringContaining("Xcode-beta 26.2"),
    ]);
  });
});
