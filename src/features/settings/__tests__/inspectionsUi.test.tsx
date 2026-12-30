import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { commands, LanguageInfo_Serialize } from "@/platform/ipc";
import { deferred } from "@/test/deferred";
import { languageListChanged } from "@/platform/languageList";
import { useProject } from "@/platform/project";
import { ContextMenuHost, hideContextMenu } from "@/ui";
import { PageContext } from "../components/context";
import { DEFAULT_SETTINGS, validateSettings } from "../model/schema";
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

  it("includes custom profiles' stored overrides in the inspection tree", async () => {
    mocks.languages.mockResolvedValue([language("Python", ["ruff"])]);
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.inspections.profile = "ide:strict";
    settings.inspections.ideProfiles = {
      strict: {
        name: "Strict",
        overrides: { "lsp:ruff:E501": { enabled: false }, "lsp:custom-ls": { severity: "error" } },
      },
    };
    useProject.setState({ settings, project: null });
    openSettings("editor.inspections");
    renderPage();

    await screen.findByText("Python");
    expect(screen.getByText("Other")).toBeInTheDocument();
    // Searching expands the tree to reveal the custom profile's per-code override.
    fireEvent.change(screen.getByRole("textbox", { name: "Search inspections" }), { target: { value: "E501" } });
    expect(await screen.findByText("E501")).toBeInTheDocument();
  });

  it("shows a built-in inspection's default severity and clears the override when restored", async () => {
    renderPage();
    fireEvent.change(screen.getByRole("textbox", { name: "Search inspections" }), { target: { value: "Typo" } });
    fireEvent.mouseDown(await screen.findByRole("treeitem", { name: /Typo/ }));

    const severity = await screen.findByRole("button", { name: "Severity" });
    expect(severity).toHaveTextContent("Typo");

    fireEvent.click(severity);
    fireEvent.click(await screen.findByRole("option", { name: "Warning" }));
    expect(severity).toHaveTextContent("Warning");
    expect(stagedValue(useSettingsDialog.getState(), "global", "inspections.default")).toEqual({
      "builtin:spelling": { severity: "warning" },
    });

    fireEvent.click(severity);
    fireEvent.click(await screen.findByRole("option", { name: "Typo" }));
    expect(severity).toHaveTextContent("Typo");
    expect(stagedValue(useSettingsDialog.getState(), "global", "inspections.default")).toEqual({});
  });

  it("stages the active profile under global scope in Settings for New Projects", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.inspections.ideProfiles = { strict: { name: "Strict", overrides: {} } };
    useProject.setState({ settings, project: { root: "/proj" } as never });
    openSettings("editor.inspections", { newProjects: true, globalBase: validateSettings(settings) });
    renderPage();

    fireEvent.click(screen.getByRole("button", { name: "Inspection profile" }));
    fireEvent.click(await screen.findByRole("option", { name: /Strict/ }));

    expect(stagedValue(useSettingsDialog.getState(), "global", "inspections.profile")).toBe("ide:strict");
    expect(useSettingsDialog.getState().staged["project|inspections.profile"]).toBeUndefined();
  });
});
