import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { commands, LanguageInfo_Serialize } from "@/platform/ipc";
import { deferred } from "@/test/deferred";
import { languageListChanged } from "@/platform/languageList";
import { useProject } from "@/platform/project";
import { ContextMenuHost, hideContextMenu } from "@/ui";
import { PageContext } from "../components/context";
import { DEFAULT_SETTINGS } from "../model/schema";
import { openSettings, stagedValue, useSettingsDialog } from "../model/staging";
import { InspectionsPage } from "../pages/editor/InspectionsBody";

const mocks = vi.hoisted(() => ({ languages: vi.fn<typeof commands.languages>() }));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, languages: mocks.languages } };
});

const language = (name: string, servers: string[] = []): LanguageInfo_Serialize => ({
  id: name.toLowerCase(),
  name,
  extensions: [],
  uiMode: "code",
  lineComment: null,
  blockComment: null,
  indent: null,
  languageServers: servers,
});

const PAGE_CONTEXT = { pageId: "editor.inspections", scope: "global" as const };

function renderPage() {
  return render(
    <>
      <PageContext.Provider value={PAGE_CONTEXT}>
        <InspectionsPage />
      </PageContext.Provider>
      <ContextMenuHost />
    </>,
  );
}

function openGearMenu() {
  fireEvent.click(screen.getByRole("button", { name: "Profile Actions" }));
}

beforeEach(() => {
  localStorage.clear();
  hideContextMenu();
  mocks.languages.mockReset();
  mocks.languages.mockResolvedValue([]);
  languageListChanged();
  useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS), project: null });
  openSettings("editor.inspections");
});

afterEach(() => {
  cleanup();
  hideContextMenu();
});

describe("Inspections profile menu", () => {
  it("waits for the language-server list before resetting to empty", async () => {
    const pending = deferred<LanguageInfo_Serialize[]>();
    mocks.languages.mockReturnValue(pending.promise);
    renderPage();
    openGearMenu();
    const loading = await screen.findByRole("menuitem", { name: "Reset to Empty" });
    expect(loading).toHaveAttribute("aria-disabled", "true");
    act(() => hideContextMenu());

    await act(async () => {
      pending.resolve([language("Rust", ["rust-analyzer"])]);
      await pending.promise;
    });
    await screen.findByText("Rust");
    openGearMenu();
    const reset = await screen.findByRole("menuitem", { name: "Reset to Empty" });
    expect(reset).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(reset);
    expect(stagedValue(useSettingsDialog.getState(), "global", "inspections.default")).toMatchObject({
      "lsp:rust-analyzer": { enabled: false },
      "builtin:spelling": { enabled: false },
    });
  });

  it("clears the group filter when the chosen group disappears", async () => {
    mocks.languages.mockResolvedValue([language("Rust", ["rust-analyzer"])]);
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.inspections.default = { "lsp:custom-ls": { severity: "error" } };
    useProject.setState({ settings, project: null });
    openSettings("editor.inspections");
    renderPage();
    await screen.findByText("Rust");

    fireEvent.click(screen.getByRole("button", { name: "Group filter" }));
    fireEvent.click(await screen.findByRole("option", { name: "Other" }));
    expect(screen.getByRole("button", { name: "Group filter" })).toHaveTextContent("Other");
    expect(screen.queryByText("Rust")).toBeNull();

    openGearMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Restore Defaults" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Group filter" })).toHaveTextContent("All groups"));
    expect(screen.getByText("Rust")).toBeInTheDocument();
  });
});
