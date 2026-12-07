import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { InputDialogsHost } from "@/workbench/inputDialogs";
import pickerStyles from "@/workbench/inputDialogs.module.css";
import listStyles from "@/ui/List.module.css";

const listIdes = vi.fn();
const importJetBrainsSettings = vi.fn();
const notify = vi.fn();
const importRecent = vi.fn();
const loadRecent = vi.fn();

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  call: <T,>(result: Promise<T>) => result,
  commands: {
    settingsListJetbrainsIdes: () => listIdes(),
    recentImportJetbrains: (path: string, dryRun: boolean) => importRecent(path, dryRun),
  },
}));
vi.mock("../jetbrainsSettings", async (original) => ({
  ...(await original<typeof import("../jetbrainsSettings")>()),
  importJetBrainsSettings: (path: string) => importJetBrainsSettings(path),
}));
vi.mock("@/features/welcome/recent", () => ({ loadRecent: () => loadRecent() }));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify }),
}));

const { importFromJetBrainsIde, importJetBrainsRecentProjects } = await import("../projectActions");

const idea = {
  ide: "IntelliJ IDEA 2025.2",
  path: "/Users/me/Library/Application Support/JetBrains/IntelliJIdea2025.2",
};
const studio = {
  ide: "Android Studio 2024.3",
  path: "/Users/me/Library/Application Support/Google/AndroidStudio2024.3",
};

beforeEach(() => {
  vi.clearAllMocks();
  render(<InputDialogsHost />);
});

describe("Manage IDE Settings › Import Settings from JetBrains IDE…", () => {
  it("offers each installed IDE and imports the folder of the one chosen", async () => {
    listIdes.mockResolvedValue([idea, studio]);
    let done!: Promise<void>;
    await act(async () => {
      done = importFromJetBrainsIde();
    });
    const list = screen.getByRole("listbox", { name: "Import Settings from JetBrains IDE" });
    expect(list).toHaveFocus();
    expect(screen.getByRole("option", { name: idea.ide })).toHaveAttribute("aria-selected", "true");
    await act(async () => {
      fireEvent.keyDown(list, { key: "ArrowDown" });
    });
    expect(screen.getByRole("option", { name: studio.ide })).toHaveAttribute("aria-selected", "true");
    await act(async () => {
      fireEvent.keyDown(list, { key: "Enter" });
      await done;
    });
    expect(importJetBrainsSettings).toHaveBeenCalledExactlyOnceWith(studio.path);
  });

  it("imports nothing when the dialog is cancelled", async () => {
    listIdes.mockResolvedValue([idea]);
    let done!: Promise<void>;
    await act(async () => {
      done = importFromJetBrainsIde();
    });
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
      await done;
    });
    expect(importJetBrainsSettings).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("says so, without a dialog, when no JetBrains IDE has settings on this computer", async () => {
    listIdes.mockResolvedValue([]);
    await importFromJetBrainsIde();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warning", title: "No JetBrains IDE settings were found on this computer" }),
    );
  });

  it("reports a failure to list or read the folders", async () => {
    listIdes.mockRejectedValue(new Error("denied"));
    await importFromJetBrainsIde();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", title: "Cannot import settings" }));
  });

  it("keeps many product versions in the shared scroll list and selects by keyboard", async () => {
    const ides = Array.from({ length: 60 }, (_, i) => ({
      ide: `IntelliJ IDEA 2025.${i}`,
      path: `/settings/idea${i}`,
    }));
    listIdes.mockResolvedValue(ides);
    let done!: Promise<void>;
    await act(async () => {
      done = importFromJetBrainsIde();
    });
    const list = screen.getByRole("listbox");
    expect(list).toHaveClass(pickerStyles.list!, listStyles.list!);
    // A 60-item pick gets the filter field, and it — not the list — holds focus (the pick
    // dialog's keyboard contract: arrows typed in the field move the list's selection).
    const field = screen.getByRole("textbox", { name: "Import Settings from JetBrains IDE" });
    expect(field).toHaveFocus();
    expect(screen.getAllByRole("option")[0]).toHaveAttribute("aria-setsize", "60");
    expect(screen.getAllByRole("button").length).toBeLessThan(6);
    // Narrow from 60 rows to the one wanted, then Enter takes the highlighted row.
    await act(async () => {
      fireEvent.change(field, { target: { value: "2025.59" } });
    });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    await act(async () => {
      fireEvent.keyDown(field, { key: "Enter" });
      await done;
    });
    expect(importJetBrainsSettings).toHaveBeenCalledExactlyOnceWith(ides[59]!.path);
  });
});

describe("Import Recent Projects from JetBrains IDE…", () => {
  async function pickFirst(run: () => Promise<void>) {
    let done!: Promise<void>;
    await act(async () => {
      done = run();
    });
    const list = screen.getByRole("listbox", { name: "Import Recent Projects from JetBrains IDE" });
    await act(async () => {
      fireEvent.keyDown(list, { key: "Enter" });
      await done;
    });
  }

  it("merges the chosen IDE's recent projects, refreshes the list and says what it did", async () => {
    listIdes.mockResolvedValue([idea, studio]);
    importRecent.mockResolvedValue({ imported: 3, missing: 2, groups: 1 });
    await pickFirst(importJetBrainsRecentProjects);
    expect(importRecent).toHaveBeenCalledExactlyOnceWith(idea.path, false);
    expect(loadRecent).toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "info",
        title: "Recent projects imported",
        body: "Imported 3 recent projects and 1 project groups, skipped 2 whose folder is missing.",
      }),
    );
  });

  it("warns when there is nothing new", async () => {
    listIdes.mockResolvedValue([idea]);
    importRecent.mockResolvedValue({ imported: 0, missing: 1, groups: 0 });
    await pickFirst(importJetBrainsRecentProjects);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warning", title: "No new recent projects to import" }),
    );
  });

  it("reports a failure", async () => {
    listIdes.mockResolvedValue([idea]);
    importRecent.mockRejectedValue(new Error("denied"));
    await pickFirst(importJetBrainsRecentProjects);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Cannot import recent projects" }),
    );
  });
});
