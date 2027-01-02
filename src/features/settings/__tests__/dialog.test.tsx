import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { DEFAULT_SSH_CONFIG } from "@/platform/remoteSettings";
import { commands, type Settings } from "@/platform/ipc";
import * as sound from "@/platform/sound";

const settingsSet = vi.fn();
const settingsGet = vi.fn();
const settingsGetGlobal = vi.fn();

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      settingsSet: (...a: unknown[]) => settingsSet(...a),
      settingsGet: () => settingsGet(),
      settingsGetGlobal: () => settingsGetGlobal(),
    },
  };
});

vi.mock("@/platform/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/clipboard")>()),
  writeClipboardText: vi.fn(async () => {}),
}));

import { getAction, registerAction, executeAction } from "@/platform/actions";
import { writeClipboardText } from "@/platform/clipboard";
import { setLocale } from "@/platform/i18n";
import { usePlatform } from "@/platform/platformInfo";
import { setMachineRoute } from "@/platform/tauriCore";
import { useProject } from "@/platform/project";
import { useKeymap } from "@/platform/keymap";
import { abbreviationsFor } from "@/platform/actionAbbreviations";
import { ContextMenuHost, hideContextMenu, useContextMenuStore } from "@/ui";
import { PageContext, useSetting } from "../components/context";
import { DEFAULT_SETTINGS, setAt, validateSettings } from "../model/schema";
import { closeSettings, openSettings, selectPage, stage, useSettingsDialog } from "../model/staging";
import { SettingsDialog } from "../dialog/SettingsDialog";
import { ProjectStructureDialog } from "../languages/ProjectStructurePage";
import { SettingsWindow } from "../window/SettingsWindow";
import dialogStyles from "../dialog/SettingsDialog.module.css";
import { activate } from "..";
import { copySettingsPath } from "../actions";
import { MessagesHost } from "@/workbench/messages";
import { registerRunConfigType } from "@/workbench/contributions";
import { resolveActionId } from "@/features/vim/rc";

let current: Settings;
let dispose: () => void = () => {};
const HTTP_PROXY_CONTEXT = { pageId: "general.httpProxy", scope: "global" } as const;

beforeEach(() => {
  vi.mocked(writeClipboardText).mockClear();
  current = structuredClone(DEFAULT_SETTINGS) as Settings;
  settingsSet.mockReset().mockImplementation(async (_scope: string, key: string, json: string) => {
    current = setAt(current, key, JSON.parse(json));
    return { status: "ok", data: current };
  });
  settingsGet.mockReset().mockImplementation(async () => current);
  settingsGetGlobal.mockReset().mockImplementation(async () => current);
  useProject.setState({ settings: current, project: null });
  dispose = activate();
});

afterEach(() => {
  act(() => {
    closeSettings();
    useSettingsDialog.setState({ projectStructureOpen: false });
  });
  act(hideContextMenu);
  dispose();
});

async function openDialog(page?: string) {
  render(
    <>
      <SettingsDialog />
      <MessagesHost />
    </>,
  );
  await act(async () => {
    await executeAction("file.settings", page);
  });
  return screen.getByRole("dialog", { name: "Settings" });
}

describe("Settings dialog", () => {
  it("previews the staged terminal bell volume and only saves it on Apply", async () => {
    const play = vi.spyOn(sound, "playTerminalBell").mockImplementation(() => {});
    try {
      const dialog = within(await openDialog("tools.terminal"));
      fireEvent.change(dialog.getByRole("slider", { name: "Bell volume" }), { target: { value: "75" } });
      fireEvent.click(dialog.getByRole("button", { name: "Preview bell" }));
      expect(play).toHaveBeenCalledExactlyOnceWith(75);
      expect(settingsSet).not.toHaveBeenCalled();
      await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Apply" })));
      expect(settingsSet).toHaveBeenCalledExactlyOnceWith("global", "terminal.bellVolume", "75");
    } finally {
      play.mockRestore();
    }
  });

  it("previews the staged notification volume and only saves it on Apply", async () => {
    const play = vi.spyOn(sound, "playSound").mockImplementation(() => {});
    try {
      const dialog = within(await openDialog("notifications"));
      const slider = dialog.getByRole("slider", { name: "Notification volume" });
      expect(slider).toHaveValue("50");
      // Play sound stays off: the volume can still be adjusted and previewed.
      expect(dialog.getByRole("checkbox", { name: "Play sound" })).not.toBeChecked();
      fireEvent.change(slider, { target: { value: "75" } });
      fireEvent.click(dialog.getByRole("button", { name: "Preview notification sound" }));
      expect(play).toHaveBeenCalledExactlyOnceWith("chime", 75);
      fireEvent.change(slider, { target: { value: "0" } });
      expect(dialog.getByRole("button", { name: "Preview notification sound" })).toBeDisabled();
      expect(settingsSet).not.toHaveBeenCalled();
      fireEvent.change(slider, { target: { value: "75" } });
      await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Apply" })));
      expect(settingsSet).toHaveBeenCalledExactlyOnceWith("global", "notifications.volume", "75");
    } finally {
      play.mockRestore();
    }
  });

  it("links from Notifications to the separate audible bell in Tools › Terminal", async () => {
    const dialog = await openDialog("notifications");
    fireEvent.click(within(dialog).getByRole("button", { name: "Audible bell in Tools › Terminal" }));
    expect(useSettingsDialog.getState().pageId).toBe("tools.terminal");
    expect(useSettingsDialog.getState().query).toBe("Audible bell");
  });

  it("previews an agent tone at the draft notification volume", async () => {
    const play = vi.spyOn(sound, "playSound").mockImplementation(() => {});
    try {
      const dialog = within(await openDialog("notifications"));
      fireEvent.change(dialog.getByRole("slider", { name: "Notification volume" }), { target: { value: "60" } });
      fireEvent.click(dialog.getByRole("button", { name: "Sound when an agent finishes" }));
      fireEvent.click(screen.getByRole("option", { name: "Chime" }));
      expect(play).toHaveBeenCalledExactlyOnceWith("chime", 60);
      expect(settingsSet).not.toHaveBeenCalled();
    } finally {
      play.mockRestore();
    }
  });

  it("keeps automatic run configuration detection on by default and stages the global switch", async () => {
    const dialog = await openDialog("build.run");
    const toggle = within(dialog).getByRole("checkbox", { name: "Automatically detect run configurations" });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(settingsSet).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    expect(settingsSet).toHaveBeenCalledExactlyOnceWith("global", "run.autoDetectConfigurations", "false");
  });

  it("offers detector kinds even without a configuration form", async () => {
    const dialog = await openDialog("build.run");
    fireEvent.click(within(dialog).getByRole("button", { name: "Excluded types" }));
    for (const name of [
      "Make",
      "Just",
      "Plugin",
      "Zig",
      "Zig Application",
      "SwiftPM",
      "Rebar3",
      "Mix",
      "Gleam",
      "sbt",
      "Deno",
      "Composer",
      "PHP",
      "Xcode Test",
    ])
      expect(screen.getByRole("option", { name })).toBeVisible();
  });

  it("edits run detection exclusions by name without losing unavailable types or changing the other scope", async () => {
    const register = (id: string, label: string) =>
      registerRunConfigType({ id, label, icon: "file-python", fields: [], commandLine: () => null });
    const dispose = [register("pytest", "pytest"), register("unittest", "Python unittest")];
    settingsGetGlobal.mockResolvedValue(current);
    current = setAt(current, "run.excludedConfigurationTypes", ["missing-plugin"]);
    useProject.setState({
      settings: current,
      project: { root: "/synthetic", name: "synthetic", settings: current } as never,
    });
    try {
      const dialog = await openDialog("build.run");
      const button = (name: string) => within(dialog).getByRole("button", { name });
      fireEvent.click(within(dialog).getByRole("radio", { name: "This project" }));
      for (const name of ["pytest", "Python unittest"]) {
        fireEvent.click(button("Excluded types"));
        fireEvent.click(screen.getByRole("option", { name }));
      }
      const toggle = within(dialog).getByRole("checkbox", { name: "Automatically detect run configurations" });
      fireEvent.click(toggle);
      expect(button("Remove pytest")).toBeDisabled();
      fireEvent.click(toggle);
      expect(button("Remove pytest")).toBeEnabled();
      fireEvent.click(within(dialog).getByRole("radio", { name: "Global" }));
      expect(within(dialog).queryByText("Python unittest")).not.toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("radio", { name: "This project" }));
      await act(async () => fireEvent.click(button("Apply")));
      expect(settingsSet).toHaveBeenCalledExactlyOnceWith(
        "project",
        "run.excludedConfigurationTypes",
        '["missing-plugin","pytest","unittest"]',
      );
      fireEvent.click(button("Remove pytest"));
      expect(button("Remove Python unittest")).toBeInTheDocument();
      fireEvent.click(button("Clear"));
      await act(async () => fireEvent.click(button("Apply")));
      expect(settingsSet).toHaveBeenLastCalledWith("project", "run.excludedConfigurationTypes", "[]");
    } finally {
      act(() => dispose.forEach((off) => off()));
    }
  });

  it("rejects partial heap values and applies or clears a javac limit", async () => {
    const dialog = await openDialog("build.compiler");
    const heap = within(dialog).getByLabelText("Java build process heap size (MB)");
    const apply = within(dialog).getByRole("button", { name: "Apply" });
    expect(heap).toHaveValue("");
    for (const invalid of ["0", "4g", "4.5", "-1", "4294967296"]) {
      fireEvent.change(heap, { target: { value: "4" } });
      fireEvent.change(heap, { target: { value: invalid } });
      expect(heap).toHaveAttribute("aria-invalid", "true");
      fireEvent.blur(heap);
      expect(heap).toHaveValue("");
      expect(apply).toBeDisabled();
    }
    fireEvent.change(heap, { target: { value: "4096" } });
    fireEvent.blur(heap);
    expect(settingsSet).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(apply));
    expect(settingsSet).toHaveBeenCalledWith("global", "build.javacHeapMb", "4096");
    fireEvent.change(heap, { target: { value: "" } });
    fireEvent.blur(heap);
    await act(async () => fireEvent.click(apply));
    expect(settingsSet).toHaveBeenLastCalledWith("global", "build.javacHeapMb", "null");
  });

  it("keeps the project javac limit separate from the global limit", async () => {
    const global = setAt(current, "build.javacHeapMb", 2048);
    settingsGetGlobal.mockResolvedValue(global);
    current = setAt(current, "build.javacHeapMb", 3072);
    useProject.setState({
      settings: current,
      project: { root: "/synthetic", name: "synthetic", settings: current } as never,
    });
    const dialog = await openDialog("build.compiler");
    const heap = () => within(dialog).getByLabelText("Java build process heap size (MB)");
    fireEvent.click(within(dialog).getByRole("radio", { name: "This project" }));
    expect(heap()).toHaveValue("3072");
    fireEvent.change(heap(), { target: { value: "4096" } });
    fireEvent.blur(heap());
    fireEvent.click(within(dialog).getByRole("radio", { name: "Global" }));
    expect(heap()).toHaveValue("2048");
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    expect(settingsSet).toHaveBeenCalledExactlyOnceWith("project", "build.javacHeapMb", "4096");
  });

  it("applies a whole-number code insight file size limit from Editor General", async () => {
    const dialog = await openDialog("editor.general");
    const limit = within(dialog).getByLabelText("Maximum file size for code insight");
    const apply = within(dialog).getByRole("button", { name: "Apply" });
    expect(limit).toHaveValue("5");
    expect(within(dialog).getByText("Reopen files to apply the new limit.")).toBeInTheDocument();

    for (const invalid of ["0", "51", "2.5"]) {
      fireEvent.change(limit, { target: { value: invalid } });
      expect(limit).toHaveAttribute("aria-invalid", "true");
      fireEvent.blur(limit);
      expect(limit).toHaveValue("5");
      expect(apply).toBeDisabled();
    }
    fireEvent.change(limit, { target: { value: "10" } });
    expect(settingsSet).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(apply));
    expect(settingsSet).toHaveBeenCalledWith("global", "editor.maxCodeInsightFileSizeMb", "10");
    expect(validateSettings(useProject.getState().settings).editor.maxCodeInsightFileSizeMb).toBe(10);
  });

  it("copies the current Settings page path through the IDEA action", async () => {
    expect(getAction("settings.copyPath")).toMatchObject({
      title: "Copy Settings Path",
      description: "Copy the relative path to the selected configurable option",
      category: "Settings",
      when: "settingsOpen",
    });
    expect(resolveActionId("CopySettingsPath")).toBe("settings.copyPath");
    expect(await executeAction("settings.copyPath")).toBe(false);
    expect(writeClipboardText).not.toHaveBeenCalled();

    await openDialog("editor.font");
    await act(async () => expect(await executeAction("settings.copyPath")).toBe(true));
    expect(writeClipboardText).toHaveBeenCalledWith("Settings | Editor | Font");
    expect(await copySettingsPath("missing.page")).toBe(false);
    expect(writeClipboardText).toHaveBeenCalledTimes(1);
  });

  it("offers Copy Settings Path in the page tree context menu", async () => {
    const dialog = await openDialog("editor.font");
    render(<ContextMenuHost />);
    fireEvent.contextMenu(within(dialog).getByRole("treeitem", { name: "Font" }), { button: 2 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy Settings Path" }));
    await vi.waitFor(() => expect(writeClipboardText).toHaveBeenCalledWith("Settings | Editor | Font"));
  });

  it("offers new window, current window, a new tab and ask, but not attach", async () => {
    current = setAt(current, "general.openProjectIn", "attach");
    const dialog = await openDialog("general");
    const group = within(dialog).getByRole("radiogroup", { name: "Open project in" });
    expect(
      within(group)
        .getAllByRole("radio")
        .map((r) => r.closest("label")?.textContent),
    ).toEqual(["New window", "Current window", "New tab in current window", "Ask"]);
    expect(within(group).getByRole("radio", { name: "Ask" })).toBeChecked();
    expect(within(group).queryByRole("radio", { name: "Attach" })).not.toBeInTheDocument();
  });

  it("stages properties conversion through its action and applies the checkbox", async () => {
    const dialog = await openDialog("editor.fileEncodings");
    const checkbox = within(dialog).getByRole("checkbox", { name: "Transparent native-to-ascii conversion" });
    expect(checkbox).not.toBeChecked();
    await act(async () => fireEvent.click(checkbox));
    expect(checkbox).toBeChecked();
    expect(settingsSet).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    expect(settingsSet).toHaveBeenCalledWith("global", "editor.encodings.nativeToAscii", "true");
  });

  it("toggles properties conversion through its stable action", async () => {
    await executeAction("editor.encodings.toggleNativeToAscii");
    expect(settingsSet).toHaveBeenCalledWith("global", "editor.encodings.nativeToAscii", "true");
    await executeAction("editor.encodings.toggleNativeToAscii");
    expect(settingsSet).toHaveBeenLastCalledWith("global", "editor.encodings.nativeToAscii", "false");
  });

  it("edits CMake profiles in project settings and persists them on Apply", async () => {
    useProject.setState({ project: { root: "/project" } as never });
    const dialog = await openDialog("build.cmake");
    expect(within(dialog).getByRole("option", { name: "Debug" })).toBeInTheDocument();
    fireEvent.click(
      within(within(dialog).getByRole("toolbar", { name: "CMake profile actions" })).getByRole("button", {
        name: "Add",
      }),
    );
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Release" } });
    fireEvent.change(within(dialog).getByLabelText("Build type"), { target: { value: "Release" } });
    fireEvent.change(within(dialog).getByLabelText("Generator"), { target: { value: "Ninja" } });
    fireEvent.change(within(dialog).getByLabelText("Build options"), { target: { value: "-j 8" } });
    expect(settingsSet).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    const write = settingsSet.mock.calls.find((c) => c[1] === "cmake.profiles")!;
    expect(write[0]).toBe("project");
    expect(JSON.parse(write[2])).toEqual([
      expect.objectContaining({ name: "Debug", buildType: "Debug" }),
      expect.objectContaining({ name: "Release", buildType: "Release", generator: "Ninja", buildArgs: ["-j", "8"] }),
    ]);
  });

  it("finds Gradle JVM and applies project Gradle settings", async () => {
    useProject.setState({ project: { root: "/project" } as never });
    const dialog = await openDialog("build.gradle");
    fireEvent.change(within(dialog).getByLabelText("Search settings"), { target: { value: "Gradle JVM" } });
    expect(within(dialog).getByRole("tree", { name: "Settings pages" }).textContent).toContain("Gradle");
    expect(within(dialog).getByLabelText("Gradle JVM")).toBeInTheDocument();
    await act(async () => stage("build.gradle", "project", "languages.java.gradle.jvm", "/jdk21"));
    await act(async () => stage("build.gradle", "project", "languages.java.gradle.distribution", "local"));
    expect(within(dialog).getByPlaceholderText("Gradle installation directory")).toBeInTheDocument();
    await act(async () => stage("build.gradle", "project", "languages.java.gradle.home", "/gradle"));
    await act(async () => stage("build.gradle", "project", "languages.java.gradle.userHome", "/gradle-cache"));
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    expect(settingsSet.mock.calls).toEqual(
      expect.arrayContaining([
        ["project", "languages.java.gradle.jvm", '"/jdk21"'],
        ["project", "languages.java.gradle.distribution", '"local"'],
        ["project", "languages.java.gradle.home", '"/gradle"'],
        ["project", "languages.java.gradle.userHome", '"/gradle-cache"'],
      ]),
    );
  });

  it("persists Maven toolchains and profiles in project settings", async () => {
    useProject.setState({ project: { root: "/project" } as never });
    const dialog = await openDialog("build.maven");
    fireEvent.change(within(dialog).getByLabelText("Toolchains file"), {
      target: { value: "config files/toolchains.xml" },
    });
    fireEvent.change(within(dialog).getByLabelText("Active profiles"), { target: { value: "a, b,!c" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    expect(settingsSet.mock.calls).toEqual(
      expect.arrayContaining([
        ["project", "languages.java.maven.toolchains", '"config files/toolchains.xml"'],
        ["project", "languages.java.maven.activeProfiles", '"a, b,!c"'],
      ]),
    );
  });

  it("finds the Maven active profiles setting", async () => {
    useProject.setState({ project: { root: "/project" } as never });
    const dialog = await openDialog("build.maven");
    fireEvent.change(within(dialog).getByLabelText("Search settings"), { target: { value: "Active profiles" } });
    expect(within(dialog).getByLabelText("Active profiles")).toBeInTheDocument();
  });

  it("finds the Maven toolchains setting", async () => {
    useProject.setState({ project: { root: "/project" } as never });
    const dialog = await openDialog("build.maven");
    // "Toolchains" alone names the Build › Toolchains page.
    fireEvent.change(within(dialog).getByLabelText("Search settings"), { target: { value: "Toolchains file" } });
    expect(within(dialog).getByLabelText("Toolchains file")).toBeInTheDocument();
  });

  it("selects the page a search names over pages that mention it", async () => {
    const dialog = await openDialog("appearance");
    fireEvent.change(within(dialog).getByLabelText("Search settings"), { target: { value: "Font" } });
    const tree = within(dialog).getByRole("tree", { name: "Settings pages" });
    expect(within(tree).getAllByRole("treeitem").length).toBeGreaterThan(1);
    expect(within(tree).getByRole("treeitem", { selected: true }).textContent).toBe("Font");
  });

  it("searches pages and highlights matching option labels", async () => {
    const dialog = await openDialog("appearance");
    fireEvent.change(within(dialog).getByLabelText("Search settings"), { target: { value: "soft wrap" } });
    const tree = within(dialog).getByRole("tree", { name: "Settings pages" });
    expect(within(tree).getByText("General")).toBeInTheDocument();
    expect(within(tree).queryByText("Keymap")).toBeNull();
    // The matching page is selected and its option label is highlighted.
    const option = within(dialog).getByRole("checkbox", { name: /Soft-wrap files/ });
    expect(option.closest("[data-search-match]")).not.toBeNull();
    expect(dialog.querySelectorAll("mark").length).toBeGreaterThan(0);
  });

  it("spots matching options while searching, scrolls to the first one and clears on an empty search", async () => {
    const scrollIntoView = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      const dialog = await openDialog("appearance");
      expect(dialog.querySelector("[data-search-scrim]")).toBeNull();
      const search = within(dialog).getByLabelText("Search settings");
      fireEvent.change(search, { target: { value: "soft wrap" } });
      expect(dialog.querySelector("[data-search-scrim]")).not.toBeNull();
      const match = within(dialog)
        .getByRole("checkbox", { name: /Soft-wrap files/ })
        .closest("[data-search-match]");
      expect(match).not.toBeNull();
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", inline: "nearest", behavior: "smooth" });
      expect(scrollIntoView.mock.contexts.at(-1)).toBe(match);

      // Editing an option re-renders the page but does not scroll again.
      scrollIntoView.mockClear();
      fireEvent.click(within(dialog).getByRole("checkbox", { name: /Soft-wrap files/ }));
      expect(scrollIntoView).not.toHaveBeenCalled();

      fireEvent.change(screen.getByLabelText("Search settings"), { target: { value: "" } });
      expect(dialog.querySelector("[data-search-scrim]")).toBeNull();
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("scrolls the first matching option into view again when another page is selected", async () => {
    const scrollIntoView = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      const dialog = await openDialog("editor.general");
      fireEvent.change(within(dialog).getByLabelText("Search settings"), { target: { value: "line height" } });
      scrollIntoView.mockClear();
      await act(async () => selectPage("tools.terminal"));
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", inline: "nearest", behavior: "smooth" });
      const match = dialog.querySelector("[data-search-match]");
      expect(match).not.toBeNull();
      expect(scrollIntoView.mock.contexts.at(-1)).toBe(match);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("jumps to the match when motion is reduced", async () => {
    const scrollIntoView = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    document.documentElement.dataset.reduceMotion = "";
    try {
      const dialog = await openDialog("appearance");
      fireEvent.change(within(dialog).getByLabelText("Search settings"), { target: { value: "soft wrap" } });
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", inline: "nearest", behavior: "auto" });
    } finally {
      delete document.documentElement.dataset.reduceMotion;
      Element.prototype.scrollIntoView = original;
    }
  });

  it("Esc in the search field clears the filter first; ↓ selects the next page keeping the focus", async () => {
    const dialog = await openDialog("appearance");
    const search = within(dialog).getByLabelText("Search settings");
    fireEvent.change(search, { target: { value: "soft wrap" } });
    fireEvent.keyDown(search, { key: "Escape" });
    expect((search as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeInTheDocument();
    const before = useSettingsDialog.getState().pageId;
    search.focus();
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(useSettingsDialog.getState().pageId).not.toBe(before);
    expect(document.activeElement).toBe(search);
  });

  it("stages edits and writes them on Apply", async () => {
    const dialog = await openDialog("editor.general");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Soft-wrap files/ }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Reformat code on save/ }));
    expect(settingsSet).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    });
    expect(settingsSet.mock.calls).toEqual([
      ["global", "editor.formatOnSave", "true"],
      ["global", "editor.softWrap", "false"],
    ]);
    expect(settingsGet).toHaveBeenCalled();
    expect(useProject.getState().settings?.editor?.softWrap).toBe(false);
    expect(within(dialog).getByRole("button", { name: "Apply" })).toBeDisabled();
  });

  it("keeps Ruff safe fixes on save separate from formatting", async () => {
    useProject.setState({ project: { root: "/project" } as never });
    const dialog = await openDialog("python.ruff");
    const format = within(dialog).getByRole("checkbox", { name: "Format on save" });
    const fix = within(dialog).getByRole("checkbox", { name: "Fix safe lint issues on save" });
    expect(format).not.toBeChecked();
    expect(fix).not.toBeChecked();
    expect(within(dialog).getByText(/ruff check --fix-only/)).toBeInTheDocument();
    fireEvent.click(fix);
    expect(format).not.toBeChecked();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    expect(settingsSet).toHaveBeenCalledExactlyOnceWith("project", "languages.ruff.fixOnSave", "true");
  });

  it("notes on both pages that a selected Black wins when Ruff is selected too", async () => {
    useProject.setState({ project: { root: "/project" } as never });
    useProject.setState({
      settings: setAt(setAt(current, "languages.ruff.prefer", true), "languages.black.prefer", true),
    });
    // The Ruff page names Black as the winner and the way out.
    const ruff = await openDialog("python.ruff");
    expect(within(ruff).getByRole("note")).toHaveTextContent(
      /Black is selected on its page too\. When both are selected, Black formats Python; switch Black's formatting provider back to Automatic/,
    );
    // The Black page states the same outcome without the switch instruction.
    cleanup();
    const black = await openDialog("python.black");
    expect(within(black).getByRole("note")).toHaveTextContent(
      /Black is selected here and Ruff is selected on its page too\. When both are selected, Black formats Python\./,
    );
  });

  it("shows no overlap note while only one of the tools is selected", async () => {
    useProject.setState({ project: { root: "/project" } as never });
    useProject.setState({ settings: setAt(current, "languages.ruff.prefer", true) });
    const ruff = await openDialog("python.ruff");
    expect(within(ruff).queryByRole("note")).not.toBeInTheDocument();
    // An unrelated formatter page never grows the note, even with both Python tools selected.
    useProject.setState({
      settings: setAt(setAt(current, "languages.ruff.prefer", true), "languages.black.prefer", true),
    });
    cleanup();
    const prettier = await openDialog("languages.prettier");
    expect(within(prettier).queryByRole("note")).not.toBeInTheDocument();
  });

  it("offers Ruff safe fixes as a distinct before-commit modification", async () => {
    const dialog = await openDialog("vcs.commit");
    const fix = within(dialog).getByRole("checkbox", { name: "Fix Ruff safe lint issues" });
    const reformat = within(dialog).getByRole("checkbox", { name: "Reformat code" });
    expect(fix).not.toBeChecked();
    expect(reformat).not.toBeChecked();
    fireEvent.click(fix);
    expect(reformat).not.toBeChecked();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    expect(settingsSet).toHaveBeenCalledWith("global", "vcs.commit.fixOnCommit", "true");
  });

  it("offers go fix as a before-commit modification", async () => {
    const dialog = await openDialog("vcs.commit");
    const fix = within(dialog).getByRole("checkbox", { name: "Run go fix" });
    expect(fix).not.toBeChecked();
    fireEvent.click(fix);
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    expect(settingsSet).toHaveBeenCalledWith("global", "vcs.commit.goFix", "true");
  });

  it("stages manual editor and proportional CJK fallback names and applies them", async () => {
    const dialog = await openDialog("editor.font");
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Font" }), { target: { value: "Maple Mono NF" } });
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Fallback font" }), {
      target: { value: "思源宋体" },
    });
    expect(settingsSet).not.toHaveBeenCalled();
    expect(within(dialog).getByLabelText("Font preview").style.fontFamily).toContain("思源宋体");
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    expect(settingsSet.mock.calls).toEqual([
      ["global", "editor.fallbackFont", '"思源宋体"'],
      ["global", "editor.fontFamily", '"Maple Mono NF"'],
    ]);
  });

  it("cancels manual font edits without changing saved preferences", async () => {
    const dialog = await openDialog("editor.font");
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Font" }), { target: { value: "Unsaved Font" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(settingsSet).not.toHaveBeenCalled();
    expect(useSettingsDialog.getState().open).toBe(false);
    expect(useProject.getState().settings?.editor?.fontFamily).toBe("JetBrains Mono");
  });

  it("keeps global and project font edits separate when switching scope", async () => {
    useSettingsDialog.setState({ scopes: {} });
    const global = setAt(structuredClone(DEFAULT_SETTINGS) as Settings, "editor.fontFamily", "Global Font");
    current = setAt(global, "editor.fontFamily", "Project Font");
    settingsGetGlobal.mockResolvedValue(global);
    useProject.setState({
      settings: current,
      project: { root: "/synthetic", name: "synthetic", settings: current } as never,
    });
    const dialog = await openDialog("editor.font");
    const font = () => within(dialog).getByRole("combobox", { name: "Font" });
    fireEvent.click(within(dialog).getByRole("radio", { name: "This project" }));
    expect(font()).toHaveValue("Project Font");
    fireEvent.change(font(), { target: { value: "Project Maple" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: "Global" }));
    expect(font()).toHaveValue("Global Font");
    fireEvent.change(font(), { target: { value: "Global Maple" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: "This project" }));
    expect(font()).toHaveValue("Project Maple");
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    expect(settingsSet.mock.calls).toEqual(
      expect.arrayContaining([
        ["project", "editor.fontFamily", '"Project Maple"'],
        ["global", "editor.fontFamily", '"Global Maple"'],
      ]),
    );
  });

  it("Typography Settings weights preview live and apply as editor settings", async () => {
    const dialog = await openDialog("editor.font");
    expect(within(dialog).getByRole("button", { name: "Main font weight" })).toHaveTextContent("Regular");
    expect(within(dialog).getByRole("button", { name: "Bold font weight" })).toHaveTextContent("Bold");
    act(() => {
      stage("editor.font", "global", "editor.fontWeight", 300);
      stage("editor.font", "global", "editor.boldFontWeight", 600);
    });
    expect(within(dialog).getByRole("button", { name: "Main font weight" })).toHaveTextContent("Light");
    const preview = within(dialog).getByLabelText("Font preview");
    expect(preview.style.getPropertyValue("--fw-code")).toBe("300");
    expect(preview.style.getPropertyValue("--fw-code-bold")).toBe("600");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    });
    expect(settingsSet.mock.calls).toEqual([
      ["global", "editor.boldFontWeight", "600"],
      ["global", "editor.fontWeight", "300"],
    ]);
  });

  it("enables, saves and clears the custom UI fallback font", async () => {
    const dialog = await openDialog("appearance");
    const fallback = within(dialog).getByRole("combobox", { name: "UI fallback font" });
    const custom = within(dialog).getByRole("checkbox", { name: "Use custom font:" });
    expect(fallback).toBeDisabled();
    fireEvent.click(custom);
    expect(fallback).toBeEnabled();
    fireEvent.change(fallback, { target: { value: "Songti SC" } });
    expect(settingsSet).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    expect(settingsSet).toHaveBeenCalledWith("global", "appearance.uiFontFallback", JSON.stringify("Songti SC"));
    fireEvent.change(fallback, { target: { value: "" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    expect(settingsSet).toHaveBeenCalledWith("global", "appearance.uiFontFallback", JSON.stringify(""));
    fireEvent.click(custom);
    expect(fallback).toBeDisabled();
  });

  it("edits and saves independent custom font weights", async () => {
    const dialog = await openDialog("editor.font");
    for (const [label, value] of [
      ["Main font weight", "449"],
      ["Bold font weight", "650"],
    ]) {
      fireEvent.click(within(dialog).getByRole("button", { name: label }));
      fireEvent.click(screen.getByRole("option", { name: "Custom" }));
      fireEvent.change(within(dialog).getByLabelText(`${label} custom value`), { target: { value } });
    }
    const preview = within(dialog).getByLabelText("Font preview");
    expect(preview.style.getPropertyValue("--fw-code")).toBe("450");
    expect(preview.style.getPropertyValue("--fw-code-bold")).toBe("650");
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    expect(settingsSet.mock.calls).toEqual([
      ["global", "editor.boldFontWeight", "650"],
      ["global", "editor.fontWeight", "450"],
    ]);
  });

  it("enables Apply and Reset for a secret-only edit, and Reset discards it", async () => {
    current = setAt(current, "ssh.configs", [{ ...DEFAULT_SSH_CONFIG, id: "ssh-dialog", auth: "password" }]);
    useProject.setState({ settings: current });
    const needsSecret = vi.spyOn(commands, "sshNeedsSecret").mockResolvedValue({ status: "ok", data: true });
    const setSecret = vi.spyOn(commands, "sshSetSecret").mockResolvedValue();
    try {
      const dialog = await openDialog("tools.sshConfigurations");
      const apply = within(dialog).getByRole("button", { name: "Apply" });
      expect(apply).toBeDisabled();
      fireEvent.change(within(dialog).getByLabelText("Password"), { target: { value: crypto.randomUUID() } });
      expect(apply).toBeEnabled();
      fireEvent.click(within(dialog).getByRole("button", { name: "Reset" }));
      expect(within(dialog).getByLabelText("Password")).toHaveValue("");
      expect(apply).toBeDisabled();
      expect(setSecret).not.toHaveBeenCalled();
      expect(settingsSet).not.toHaveBeenCalled();
    } finally {
      needsSecret.mockRestore();
      setSecret.mockRestore();
    }
  });

  it("Cancel discards staged edits", async () => {
    const dialog = await openDialog("editor.codeStyle.other");
    fireEvent.change(within(dialog).getByLabelText("Tab size"), { target: { value: "2" } });
    expect(Object.keys(useSettingsDialog.getState().staged)).toEqual(["global|editor.tabSize"]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(settingsSet).not.toHaveBeenCalled();
    expect(useSettingsDialog.getState().open).toBe(false);
  });

  it("records a shortcut, shows conflicts and applies it to the keymap on OK", async () => {
    registerAction({
      id: "code.duplicateLine",
      title: "Duplicate Line",
      category: "Code",
      when: "editorFocus",
      run: () => {},
    });
    registerAction({ id: "t.mine", title: "My Action", category: "Code", when: "editorFocus", run: () => {} });
    const dialog = await openDialog("keymap");
    render(<ContextMenuHost />);
    const row = within(dialog).getByText("My Action");
    fireEvent.doubleClick(row);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add Keyboard Shortcut" }));
    const recorder = await screen.findByRole("dialog", { name: /Keyboard Shortcut: My Action/ });
    const first = within(recorder).getByRole("textbox", { name: "First stroke" });
    fireEvent.keyDown(first, { code: "KeyD", key: "d", metaKey: true });
    expect(within(recorder).getByText("Duplicate Line")).toBeInTheDocument();
    fireEvent.click(within(recorder).getByRole("button", { name: "OK" }));
    const warning = await screen.findByRole("dialog", { name: "Warning" });
    expect(within(warning).getByText(/already assigned to other actions/)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(warning).getByRole("button", { name: "Leave" }));
    });
    expect(useSettingsDialog.getState().staged["global|keymapOverrides"]?.value).toEqual({ "t.mine": ["Meta+D"] });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "OK" }));
    });
    expect(settingsSet).toHaveBeenCalledWith("global", "keymapOverrides", '{"t.mine":["Meta+D"]}');
    expect(useKeymap.getState().overrides).toEqual({ "t.mine": ["Meta+D"] });
    expect(useSettingsDialog.getState().open).toBe(false);
  });

  it.each(["double-click", "Enter"])(
    "opens the shortcut menu on %s and clears mouse recording mode",
    async (activation) => {
      render(<ContextMenuHost />);
      registerAction({ id: "t.activate", title: "Activation Target", category: "Code", run: () => {} });
      const dialog = await openDialog("keymap");
      const row = within(dialog).getByText("Activation Target").closest('[role="treeitem"]')!;
      const tree = within(dialog).getByRole("tree", { name: "Actions" });
      const rect = vi.spyOn(row, "getBoundingClientRect").mockReturnValue({
        left: 100,
        bottom: 150,
        top: 126,
        right: 500,
        width: 400,
        height: 24,
        x: 100,
        y: 126,
        toJSON: () => ({}),
      });
      const activateRow = () => {
        fireEvent.mouseDown(row, { button: 0 });
        if (activation === "double-click") fireEvent.doubleClick(row, { clientX: 220, clientY: 138 });
        else fireEvent.keyDown(tree, { key: "Enter" });
      };
      activateRow();
      expect(useContextMenuStore.getState().menu).toMatchObject(
        activation === "double-click" ? { x: 220, y: 138 } : { x: 100, y: 150 },
      );
      expect(screen.queryByRole("dialog", { name: /Shortcut: Activation Target/ })).not.toBeInTheDocument();
      const keyboard = await screen.findByRole("menuitem", { name: "Add Keyboard Shortcut" });
      expect(keyboard).toHaveFocus();
      fireEvent.keyDown(keyboard, { key: "ArrowDown" });
      const mouse = screen.getByRole("menuitem", { name: "Add Mouse Shortcut" });
      expect(mouse).toHaveFocus();
      fireEvent.keyDown(mouse, { key: "Enter" });
      const recorder = await screen.findByRole("dialog", { name: "Mouse Shortcut: Activation Target" });
      fireEvent.mouseDown(within(recorder).getByRole("textbox", { name: "Mouse shortcut" }), {
        button: 0,
        altKey: true,
      });
      fireEvent.click(within(recorder).getByRole("button", { name: "OK" }));
      const overrides = useSettingsDialog.getState().staged["global|keymapOverrides"]?.value;
      expect(overrides).toEqual({ "t.activate": ["Alt+Button1"] });
      activateRow();
      fireEvent.click(await screen.findByRole("menuitem", { name: "Add Keyboard Shortcut" }));
      const keys = await screen.findByRole("dialog", { name: "Keyboard Shortcut: Activation Target" });
      expect(within(keys).getByRole("textbox", { name: "First stroke" })).toBeInTheDocument();
      fireEvent.click(within(keys).getByRole("button", { name: "Cancel" }));
      fireEvent.contextMenu(row);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Add Mouse Shortcut" }));
      fireEvent.click(
        within(await screen.findByRole("dialog", { name: "Mouse Shortcut: Activation Target" })).getByRole("button", {
          name: "Cancel",
        }),
      );
      fireEvent.click(within(dialog).getByRole("button", { name: "Add Keyboard Shortcut" }));
      expect(await screen.findByRole("dialog", { name: "Keyboard Shortcut: Activation Target" })).toBeInTheDocument();
      rect.mockRestore();
    },
  );

  it("adds, lists and removes action abbreviations and applies them on OK", async () => {
    registerAction({ id: "t.abbr", title: "Abbreviated Action", category: "Code", run: () => {} });
    render(<ContextMenuHost />);
    const dialog = await openDialog("keymap");
    const actionRow = () => within(dialog).getByText("Abbreviated Action").closest<HTMLElement>('[role="treeitem"]')!;
    const stagedAbbreviations = () =>
      useSettingsDialog.getState().staged["global|actionAbbreviations"]?.value as Record<string, string[]> | undefined;

    fireEvent.doubleClick(actionRow());
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .slice(0, 3)
        .map((item) => item.textContent),
    ).toEqual(["Add Keyboard Shortcut", "Add Mouse Shortcut", "Add Abbreviation"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Add Abbreviation" }));
    const first = await screen.findByRole("dialog", { name: "Abbreviation" });
    expect(within(first).getByText("Enter new abbreviation:")).toBeInTheDocument();
    const firstInput = within(first).getByRole("textbox");
    expect(within(first).getByRole("button", { name: "OK" })).toBeDisabled();
    fireEvent.change(firstInput, { target: { value: "  aa  " } });
    expect(within(first).getByRole("button", { name: "OK" })).toBeEnabled();
    fireEvent.click(within(first).getByRole("button", { name: "OK" }));
    expect(stagedAbbreviations()).toEqual({ "t.abbr": ["aa"] });
    expect(within(actionRow()).getByText("aa")).toBeInTheDocument();

    fireEvent.doubleClick(actionRow());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add Abbreviation" }));
    const second = await screen.findByRole("dialog", { name: "Abbreviation" });
    const secondInput = within(second).getByRole("textbox");
    fireEvent.change(secondInput, { target: { value: "cp" } });
    fireEvent.keyDown(secondInput, { key: "Enter" });
    expect(stagedAbbreviations()).toEqual({ "t.abbr": ["aa", "cp"] });
    expect(within(actionRow()).getByText("cp")).toBeInTheDocument();

    fireEvent.doubleClick(actionRow());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add Abbreviation" }));
    const duplicate = await screen.findByRole("dialog", { name: "Abbreviation" });
    const duplicateInput = within(duplicate).getByRole("textbox");
    fireEvent.change(duplicateInput, { target: { value: "cp" } });
    expect(within(duplicate).getByText("The action already has this abbreviation")).toBeInTheDocument();
    expect(within(duplicate).getByRole("button", { name: "OK" })).toBeDisabled();
    fireEvent.keyDown(duplicateInput, { key: "Enter" });
    expect(stagedAbbreviations()).toEqual({ "t.abbr": ["aa", "cp"] });
    fireEvent.click(within(duplicate).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Abbreviation" })).not.toBeInTheDocument();

    fireEvent.doubleClick(actionRow());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove Abbreviation 'aa'" }));
    expect(stagedAbbreviations()).toEqual({ "t.abbr": ["cp"] });
    expect(within(actionRow()).queryByText("aa")).not.toBeInTheDocument();
    expect(within(actionRow()).getByText("cp")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "OK" }));
    });
    expect(settingsSet).toHaveBeenCalledWith("global", "actionAbbreviations", '{"t.abbr":["cp"]}');
    expect(abbreviationsFor("t.abbr")).toEqual(["cp"]);
  });

  it("duplicates the keymap from the gear menu and edits the copy", async () => {
    render(<ContextMenuHost />);
    registerAction({ id: "t.dup", title: "Dup Target", category: "Code", run: () => {} });
    const dialog = await openDialog("keymap");
    fireEvent.click(within(dialog).getByRole("button", { name: "Show Scheme Actions" }));
    fireEvent.click(await screen.findByText("Duplicate…"));
    const named = await screen.findByRole("dialog", { name: "Duplicate Keymap" });
    expect(within(named).getByRole("textbox")).toHaveValue("macOS copy");
    fireEvent.click(within(named).getByRole("button", { name: "OK" }));
    const staged = useSettingsDialog.getState().staged;
    expect(staged["global|keymap"]?.value).toBe("custom.macos-copy");
    expect(staged["global|customKeymaps"]?.value).toEqual({
      "custom.macos-copy": { name: "macOS copy", parent: "intellij-macos", overrides: {} },
    });
    fireEvent.doubleClick(within(dialog).getByText("Dup Target"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add Keyboard Shortcut" }));
    const recorder = await screen.findByRole("dialog", { name: /Keyboard Shortcut: Dup Target/ });
    fireEvent.keyDown(within(recorder).getByRole("textbox", { name: "First stroke" }), {
      code: "F9",
      key: "F9",
      shiftKey: true,
      altKey: true,
      metaKey: true,
      ctrlKey: true,
    });
    fireEvent.click(within(recorder).getByRole("button", { name: "OK" }));
    const after = useSettingsDialog.getState().staged;
    expect(after["global|customKeymaps"]?.value).toEqual({
      "custom.macos-copy": {
        name: "macOS copy",
        parent: "intellij-macos",
        overrides: { "t.dup": ["Ctrl+Alt+Shift+Meta+F9"] },
      },
    });
    expect(after["global|keymapOverrides"]).toBeUndefined();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "OK" }));
    });
    expect(useKeymap.getState().preset).toBe("intellij-macos");
    expect(useKeymap.getState().overrides).toEqual({ "t.dup": ["Ctrl+Alt+Shift+Meta+F9"] });
  });

  describe("toolchain settings with a project open", () => {
    let global: Settings;
    beforeEach(() => {
      // Global layer: -Xmx1g; the project overrides it with -Xmx4g.
      global = setAt(structuredClone(DEFAULT_SETTINGS) as Settings, "languages.java.jdtlsVmArgs", "-Xmx1g");
      current = setAt(global, "languages.java.jdtlsVmArgs", "-Xmx4g");
      settingsGetGlobal.mockImplementation(async () => global);
      useProject.setState({
        settings: current,
        project: { root: "/p", name: "p", settings: current } as never,
      });
    });

    it("edit the project first; Global shows and writes the global layer", async () => {
      const dialog = await openDialog("languages.java");
      expect(within(dialog).getByRole("radio", { name: "This project" })).toHaveAttribute("aria-checked", "true");
      expect(within(dialog).getByLabelText("JVM options")).toHaveValue("-Xmx4g");

      fireEvent.click(within(dialog).getByRole("radio", { name: "Global" }));
      expect(within(dialog).getByLabelText("JVM options")).toHaveValue("-Xmx1g");
      expect(within(dialog).getByText(/used by new projects/)).toBeInTheDocument();

      fireEvent.change(within(dialog).getByLabelText("JVM options"), { target: { value: "-Xmx2g" } });
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
      });
      expect(settingsSet.mock.calls).toEqual([["global", "languages.java.jdtlsVmArgs", '"-Xmx2g"']]);
    });

    it("stages shared JDT LS in the project and writes it on Apply", async () => {
      const dialog = await openDialog("languages.java");
      fireEvent.click(within(dialog).getByRole("radio", { name: "This project" }));
      const checkbox = within(dialog).getByRole("checkbox", { name: "Share JDT LS across builds" });
      expect(checkbox).not.toBeChecked();
      fireEvent.click(checkbox);
      expect(checkbox).toBeChecked();
      expect(settingsSet).not.toHaveBeenCalled();
      await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
      expect(settingsSet.mock.calls).toEqual([["project", "languages.java.jdtlsShared", "true"]]);
    });

    it("keeps the global shared JDT LS preference separate from the project's override", async () => {
      global = setAt(global, "languages.java.jdtlsShared", true);
      current = setAt(global, "languages.java.jdtlsShared", false);
      useProject.setState({ settings: current });
      const dialog = await openDialog("languages.java");
      fireEvent.click(within(dialog).getByRole("radio", { name: "This project" }));
      expect(within(dialog).getByRole("checkbox", { name: "Share JDT LS across builds" })).not.toBeChecked();
      fireEvent.click(within(dialog).getByRole("radio", { name: "Global" }));
      const checkbox = within(dialog).getByRole("checkbox", { name: "Share JDT LS across builds" });
      expect(checkbox).toBeChecked();
      fireEvent.click(checkbox);
      await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
      expect(settingsSet.mock.calls).toEqual([["global", "languages.java.jdtlsShared", "false"]]);
    });

    it("discards a shared JDT LS toggle on Cancel", async () => {
      const dialog = await openDialog("languages.java");
      fireEvent.click(within(dialog).getByRole("radio", { name: "This project" }));
      fireEvent.click(within(dialog).getByRole("checkbox", { name: "Share JDT LS across builds" }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(settingsSet).not.toHaveBeenCalled();
      expect(current.languages?.java?.jdtlsShared).toBe(false);
    });

    it("disables shared JDT LS only in a native Workspace's project scope", async () => {
      useProject.setState((s) => ({
        project: { ...s.project!, workspace: { version: 1, name: "Workspace", projects: ["/p/member"] } },
      }));
      const dialog = await openDialog("languages.java");
      fireEvent.click(within(dialog).getByRole("radio", { name: "This project" }));
      expect(within(dialog).getByRole("checkbox", { name: "Share JDT LS across builds" })).toBeDisabled();
      expect(within(dialog).getByText(/Open a workspace member as a project/)).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("radio", { name: "Global" }));
      const checkbox = within(dialog).getByRole("checkbox", { name: "Share JDT LS across builds" });
      expect(checkbox).toBeEnabled();
      fireEvent.click(checkbox);
      await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
      expect(settingsSet.mock.calls).toEqual([["global", "languages.java.jdtlsShared", "true"]]);
    });

    it("Settings for New Projects edits the global layer on every page", async () => {
      render(<SettingsDialog />);
      await act(async () => {
        await executeAction("file.newProjectsSettings");
      });
      const dialog = screen.getByRole("dialog", { name: "Settings for New Projects" });
      expect(within(dialog).queryByRole("radiogroup", { name: "Settings scope" })).toBeNull();
      expect(within(dialog).getByLabelText("JVM options")).toHaveValue("-Xmx1g");
      expect(within(dialog).getByLabelText("Language server JDK")).toBeInTheDocument();
      expect(within(dialog).getByText(/used by new projects/)).toBeInTheDocument();
    });
  });

  it("keeps object settings stable when child keys are staged (HTTP Proxy)", async () => {
    const seen: Array<{ mode: string; host: string }> = [];
    function Probe() {
      const [proxy] = useSetting<{ mode: string; host: string }>("proxy", "global");
      seen.push(proxy);
      return <output data-testid="proxy">{`${proxy.mode}:${proxy.host}`}</output>;
    }
    openSettings("general.httpProxy");
    const view = render(
      <PageContext.Provider value={HTTP_PROXY_CONTEXT}>
        <Probe />
      </PageContext.Provider>,
    );
    expect(screen.getByTestId("proxy")).toHaveTextContent("auto:");
    act(() => {
      stage("general.httpProxy", "global", "proxy.mode", "manual");
      stage("general.httpProxy", "global", "proxy.host", "127.0.0.1");
    });
    expect(screen.getByTestId("proxy")).toHaveTextContent("manual:127.0.0.1");
    expect(seen.at(-1)).toMatchObject({ mode: "manual", host: "127.0.0.1" });
    view.unmount();

    const dialog = await openDialog("general.httpProxy");
    fireEvent.click(within(dialog).getByRole("radio", { name: "Manual proxy configuration" }));
    expect(within(dialog).getByRole("radio", { name: "Manual proxy configuration" })).toBeChecked();
    fireEvent.change(within(dialog).getByLabelText("Host name"), { target: { value: "127.0.0.1" } });
    expect(within(dialog).getByLabelText("Host name")).toHaveValue("127.0.0.1");
    fireEvent.click(within(dialog).getByRole("radio", { name: "No proxy" }));
    expect(within(dialog).getByRole("radio", { name: "No proxy" })).toBeChecked();
  });

  it("survives invalid settings values", async () => {
    act(() =>
      useProject.setState({
        settings: { appearance: { theme: 42, uiFontSize: "x" }, keymapOverrides: { a: "b" } } as unknown as Settings,
      }),
    );
    const dialog = await openDialog("appearance");
    expect(within(dialog).getByRole("button", { name: "Theme" })).toHaveTextContent("Islands Light");
    expect(within(dialog).getByLabelText("UI font size")).toHaveValue("13");
  });

  it("keeps Project Structure out of the Settings page tree", async () => {
    useProject.setState({ project: { name: "demo", root: "/project" } as never });
    const dialog = await openDialog("appearance");
    const tree = within(dialog).getByRole("tree", { name: "Settings pages" });
    expect(within(tree).queryByText("Project Structure")).toBeNull();
  });

  it("navigates the page history from breadcrumb links and the Back / Forward buttons", async () => {
    const dialog = await openDialog("editor.font");
    // Font sits under the Editor group: its breadcrumb links back up.
    fireEvent.click(within(dialog).getByRole("button", { name: "Editor" }));
    expect(useSettingsDialog.getState().pageId).toBe("group:Editor");
    expect(within(dialog).queryByRole("button", { name: "Editor" })).toBeNull();
    // Back returns to Font; Forward becomes available again.
    fireEvent.click(within(dialog).getByRole("button", { name: "Back" }));
    expect(useSettingsDialog.getState().pageId).toBe("editor.font");
    expect(within(dialog).getByRole("button", { name: "Forward" })).toBeEnabled();
    // Forward walks to the Editor group; visiting a new page truncates ahead of it.
    fireEvent.click(within(dialog).getByRole("button", { name: "Forward" }));
    expect(useSettingsDialog.getState().pageId).toBe("group:Editor");
    fireEvent.click(within(dialog).getByRole("button", { name: "General" }));
    expect(useSettingsDialog.getState().pageId).toBe("editor.general");
    expect(within(dialog).getByRole("button", { name: "Forward" })).toBeDisabled();
  });

  it("routes navigate.back / navigate.forward to the page history while Settings is open", async () => {
    await openDialog("appearance");
    selectPage("keymap");
    expect(useSettingsDialog.getState().pageId).toBe("keymap");
    await act(async () => {
      await executeAction("navigate.back");
    });
    expect(useSettingsDialog.getState().pageId).toBe("appearance");
    await act(async () => {
      await executeAction("navigate.forward");
    });
    expect(useSettingsDialog.getState().pageId).toBe("keymap");
    await act(async () => {
      await executeAction("navigate.back");
    });
    expect(useSettingsDialog.getState().pageId).toBe("appearance");
    // Closing hands the actions back: with the dialog shut there is nothing to navigate.
    await act(async () => {
      await closeSettings();
    });
  });

  it("restores the previous navigate.back / navigate.forward actions on close", async () => {
    const editorBack = vi.fn();
    const editorForward = vi.fn();
    const remove = registerAction({ id: "navigate.back", title: "Back", run: editorBack });
    const removeForward = registerAction({ id: "navigate.forward", title: "Forward", run: editorForward });
    try {
      await openDialog("appearance");
      selectPage("keymap");
      await act(async () => {
        await executeAction("navigate.back");
      });
      expect(useSettingsDialog.getState().pageId).toBe("appearance");
      expect(editorBack).not.toHaveBeenCalled();
      await act(async () => {
        await closeSettings();
      });
      await act(async () => {
        await executeAction("navigate.back");
      });
      expect(editorBack).toHaveBeenCalledOnce();
    } finally {
      remove();
      removeForward();
    }
  });

  it("opens Project Structure as its own standalone IDEA-style dialog instead of Settings", async () => {
    useProject.setState({ project: { name: "demo", root: "/project" } as never });
    render(
      <>
        <SettingsDialog />
        <ProjectStructureDialog />
        <MessagesHost />
      </>,
    );
    await act(async () => {
      await executeAction("file.projectStructure");
    });
    expect(useSettingsDialog.getState().open).toBe(false);
    expect(useSettingsDialog.getState().projectStructureOpen).toBe(true);
    const psDialog = screen.getByRole("dialog", { name: "Project Structure" });
    const nav = within(psDialog).getByRole("navigation", { name: "Project Structure sections" });
    expect(within(nav).getByText("Project Settings")).toBeInTheDocument();
    expect(within(nav).getByText("Platform Settings")).toBeInTheDocument();
    const navIcons = within(nav)
      .getAllByRole("button")
      .map((button) => button.querySelector("svg")!);
    expect(navIcons).toHaveLength(7);
    for (const icon of navIcons) {
      expect(icon).toHaveAttribute("width", "14");
      expect(icon).toHaveAttribute("height", "14");
      expect(icon.innerHTML).toContain("currentColor");
      expect(icon.innerHTML).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }
    expect(new Set(navIcons.map((icon) => icon.innerHTML)).size).toBe(navIcons.length);
    expect(within(nav).getByRole("button", { name: "Project" })).toHaveAttribute("aria-current", "page");
    await act(async () => {
      fireEvent.click(within(nav).getByRole("button", { name: "Modules" }));
    });
    expect(within(nav).getByRole("button", { name: "Modules" })).toHaveAttribute("aria-current", "page");
    expect(within(psDialog).getByRole("tab", { name: "Sources" })).toBeInTheDocument();
    expect(within(psDialog).getByRole("tab", { name: "Paths" })).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(nav).getByRole("button", { name: "Dependencies" }));
    });
    expect(within(nav).getByRole("button", { name: "Dependencies" })).toHaveAttribute("aria-current", "page");
    expect(within(psDialog).getByRole("group", { name: "The project depends on these projects" })).toBeInTheDocument();
  });

  it("preserves pending Project Structure edits when its shortcut is invoked again", async () => {
    useProject.setState({ project: { name: "demo", root: "/project" } as never });
    render(<ProjectStructureDialog />);
    await act(async () => executeAction("file.projectStructure"));
    fireEvent.change(screen.getByLabelText("Compiler output"), { target: { value: "out/classes" } });
    await act(async () => executeAction("file.projectStructure"));
    expect(screen.getByLabelText("Compiler output")).toHaveValue("out/classes");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
    expect(settingsSet).toHaveBeenCalledWith("project", "projectStructure.compilerOutput", '"out/classes"');
  });

  it("searches Project Structure settings, opens the matching module tab and keeps a draft", async () => {
    useProject.setState({ project: { name: "demo", root: "/project" } as never });
    render(<ProjectStructureDialog />);
    await act(async () => executeAction("file.projectStructure"));

    fireEvent.change(screen.getByLabelText("Compiler output"), { target: { value: "out/classes" } });
    const nav = screen.getByRole("navigation", { name: "Project Structure sections" });
    const search = within(nav).getByRole("textbox", { name: "Search settings" });
    fireEvent.change(search, { target: { value: "test output path" } });
    expect(within(nav).getByRole("button", { name: "Modules" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("tab", { name: "Paths" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("Test output path").closest("[data-search-match]")).toBeInTheDocument();
    expect(within(nav).queryByRole("button", { name: "Project" })).toBeNull();

    fireEvent.keyDown(search, { key: "Enter" });
    expect(settingsSet).not.toHaveBeenCalled();
    await act(async () => search.focus());
    fireEvent.change(search, { target: { value: "jdk" } });
    expect(within(nav).getByRole("button", { name: "Project" })).toHaveAttribute("aria-current", "page");
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(within(nav).getByRole("button", { name: "SDKs" })).toHaveAttribute("aria-current", "page");
    expect(search).toHaveFocus();

    fireEvent.change(search, { target: { value: "missing setting" } });
    expect(within(nav).getByText("No matches")).toBeInTheDocument();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveValue("");

    fireEvent.click(within(nav).getByRole("button", { name: "Project" }));
    expect(screen.getByLabelText("Compiler output")).toHaveValue("out/classes");
  });

  it("matches translated Project Structure labels and clears the filter for a direct navigation", async () => {
    try {
      await act(async () => setLocale("zh"));
      useProject.setState({ project: { name: "demo", root: "/project" } as never });
      render(<ProjectStructureDialog />);
      await act(async () => executeAction("file.projectStructure"));

      const nav = screen.getByRole("navigation", { name: "项目结构分区" });
      const search = within(nav).getByRole("textbox", { name: "搜索设置" });
      fireEvent.change(search, { target: { value: "测试输出路径" } });
      expect(within(nav).getByRole("button", { name: "模块" })).toHaveAttribute("aria-current", "page");
      expect(screen.getByRole("tab", { name: "路径" })).toHaveAttribute("aria-selected", "true");
      expect(screen.getByLabelText("测试输出路径").closest("[data-search-match]")).toBeInTheDocument();

      await act(async () => executeAction("file.projectStructure", "project"));
      expect(search).toHaveValue("");
      expect(within(nav).getByRole("button", { name: "项目" })).toHaveAttribute("aria-current", "page");
    } finally {
      await act(async () => setLocale("en"));
    }
  });

  it("disables Project Structure controls whose settings have no execution support", async () => {
    useProject.setState({ project: { name: "demo", root: "/project" } as never });
    render(<ProjectStructureDialog />);
    await act(async () => executeAction("file.projectStructure", "modules"));
    fireEvent.click(screen.getByRole("tab", { name: "Paths" }));
    // Without Maven or Gradle, the IDE compiles against the module's custom output and test output paths.
    expect(screen.getByLabelText("Output path")).toBeEnabled();
    expect(screen.getByLabelText("Test output path")).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Dependencies" }));
    // Project dependencies are supported: the checklist is live, no disabled placeholder.
    expect(screen.getByRole("group", { name: "The project depends on these projects" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add Project…" })).toBeEnabled();
    // Without a build tool the IDE packs artifacts itself (Build Artifacts, Tomcat deployment).
    fireEvent.click(screen.getByRole("button", { name: "Artifacts" }));
    expect(screen.getByRole("button", { name: "JAR" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "WAR" })).toBeEnabled();
    expect(screen.queryByText(/built by Maven or Gradle/)).toBeNull();
  });

  it("shows the selected module's source tree", async () => {
    current = setAt(current, "projectStructure.modules", {
      service: { jdk: "", languageLevel: "", compilerOutput: "", testCompilerOutput: "", dependencies: [] },
    });
    useProject.setState({ settings: current, project: { name: "demo", root: "/project" } as never });
    render(<ProjectStructureDialog />);
    await act(async () => executeAction("file.projectStructure", "modules"));
    fireEvent.click(screen.getByRole("button", { name: /service\s*custom/ }));
    const tree = screen.getByRole("tree", { name: "Content root" });
    expect(within(tree).getByRole("treeitem")).toHaveTextContent("service");
    expect(within(tree).queryByText("demo")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Paths" }));
    expect(screen.getByLabelText("Module language level")).toBeDisabled();
    expect(screen.getByLabelText("Output path")).toBeDisabled();
    expect(screen.getByLabelText("Test output path")).toBeDisabled();
  });

  it.each([
    { os: "windows", modifier: { ctrlKey: true } },
    { os: "macos", modifier: { metaKey: true } },
  ] as const)("marks and unmarks multiple selected module folders on $os", async ({ os, modifier }) => {
    current = setAt(current, "projectStructure.sourceRoots", ["alpha", "beta"]);
    useProject.setState({ settings: current, project: { name: "demo", root: "/project" } as never });
    const platform = usePlatform.getState();
    usePlatform.setState({ os });
    const readDir = vi.spyOn(commands, "fsReadDir").mockResolvedValue({
      status: "ok",
      data: ["alpha", "beta", "gamma"].map((name) => ({
        name,
        path: `/project/${name}`,
        kind: "dir",
        size: 0,
        mtimeMs: null,
        ignored: false,
        excluded: false,
        hidden: false,
      })),
    });
    try {
      render(<ProjectStructureDialog />);
      await act(async () => executeAction("file.projectStructure", "modules"));
      const tree = within(screen.getByRole("tree", { name: "Content root" }));
      const alpha = await tree.findByRole("treeitem", { name: "alpha" });
      const beta = tree.getByRole("treeitem", { name: "beta" });
      const gamma = tree.getByRole("treeitem", { name: "gamma" });
      fireEvent.mouseDown(alpha);
      fireEvent.mouseDown(gamma, { shiftKey: true });
      expect(beta).toHaveAttribute("aria-selected", "true");
      fireEvent.mouseDown(beta, modifier);
      expect(beta).toHaveAttribute("aria-selected", "false");

      const mark = within(screen.getByRole("toolbar", { name: "Mark as" })).getByRole("button", { name: "Sources" });
      const marked = within(screen.getByRole("region", { name: "Marked folders" }));
      expect(mark).toHaveAttribute("aria-pressed", "false");
      fireEvent.click(mark);
      expect(mark).toHaveAttribute("aria-pressed", "true");
      expect(marked.getByText("gamma")).toBeInTheDocument();
      fireEvent.click(mark);
      expect(marked.queryByText("alpha")).toBeNull();
      expect(marked.queryByText("gamma")).toBeNull();
      expect(marked.getByText("beta")).toBeInTheDocument();
      expect(settingsSet).not.toHaveBeenCalled();

      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
      expect(settingsSet).toHaveBeenCalledWith("project", "projectStructure.sourceRoots", '["beta"]');
    } finally {
      readDir.mockRestore();
      act(() => usePlatform.setState(platform));
    }
  });
});

describe("native Settings window root", () => {
  it("marks the window edge on Linux, whose frameless windows get no compositor shadow", () => {
    const saved = usePlatform.getState();
    usePlatform.setState({ os: "linux" });
    let view = render(<SettingsWindow />);
    let root = document.querySelector(`.${dialogStyles.window}`);
    expect(root).toHaveClass(dialogStyles.windowEdge!);
    view.unmount();
    usePlatform.setState({ os: "windows" });
    view = render(<SettingsWindow />);
    root = document.querySelector(`.${dialogStyles.window}`);
    expect(root).not.toHaveClass(dialogStyles.windowEdge!);
    view.unmount();
    usePlatform.setState(saved);
  });
});

describe("native Settings window background", () => {
  it.each([
    ["a hex frame", "#26282c", "", "#26282c"],
    ["an hsl() frame", "hsl(220, 13%, 15%)", "rgb(33, 37, 43)", "#21252b"],
    [
      "a translucent color-mix() frame",
      "color-mix(in srgb, #8040bf 80%, transparent)",
      "color(srgb 0.5 0.25 0.75 / 0.8)",
      "#8040bfcc",
    ],
  ])("sends %s as hex, the colour format the window command parses", async (_name, token, resolved, hex) => {
    const native = vi.spyOn(commands, "windowOpenSettings").mockResolvedValue({ status: "ok", data: null });
    const computed = vi
      .spyOn(globalThis, "getComputedStyle")
      .mockReturnValue({ getPropertyValue: () => token, color: resolved } as unknown as CSSStyleDeclaration);
    try {
      await executeAction("file.settings", "appearance");
      expect(native).toHaveBeenCalledWith("appearance", false, hex);
      expect(useSettingsDialog.getState().open).toBe(false);
    } finally {
      computed.mockRestore();
      native.mockRestore();
    }
  });
});

describe("Open Settings in a separate window (#3797)", () => {
  it("a phone opens Settings in its own page even when separate windows are enabled", async () => {
    const native = vi.spyOn(commands, "windowOpenSettings").mockResolvedValue({ status: "ok", data: null });
    setMachineRoute(() => null);
    try {
      await act(async () => executeAction("file.settings"));
      expect(native).not.toHaveBeenCalled();
      expect(useSettingsDialog.getState().open).toBe(true);
    } finally {
      setMachineRoute(null);
      native.mockRestore();
    }
  });

  // Action, its argument, the page it shows, Settings for New Projects.
  const actions: Array<[string, string | undefined, string | null, boolean]> = [
    ["file.settings", undefined, null, false],
    ["file.settings", "editor.inlayHints", "editor.inlayHints", false],
    ["settings.keymap", undefined, "keymap", false],
    ["settings.appearance", undefined, "appearance", false],
    ["file.newProjectsSettings", undefined, "languages.java", true],
  ];

  it.each(actions)("off: %s %s opens the in-page dialog, with no new window", async (id, arg, page, newProjects) => {
    current = setAt(current, "appearance.settingsInSeparateWindow", false);
    useProject.setState({ settings: current });
    const native = vi.spyOn(commands, "windowOpenSettings").mockResolvedValue({ status: "ok", data: null });
    try {
      await act(async () => executeAction(id, arg));
      expect(native).not.toHaveBeenCalled();
      const s = useSettingsDialog.getState();
      expect(s.open).toBe(true);
      if (page) expect(s.pageId).toBe(page);
      expect(s.newProjects).toBe(newProjects);
    } finally {
      native.mockRestore();
    }
  });

  it.each(actions)("on (default): %s %s opens the native window", async (id, arg, page, newProjects) => {
    expect(validateSettings(current).appearance.settingsInSeparateWindow).toBe(true);
    const native = vi.spyOn(commands, "windowOpenSettings").mockResolvedValue({ status: "ok", data: null });
    try {
      await act(async () => executeAction(id, arg));
      expect(native).toHaveBeenCalledWith(page, newProjects, null);
      expect(useSettingsDialog.getState().open).toBe(false);
    } finally {
      native.mockRestore();
    }
  });

  it("a link into the open dialog goes to its page and keeps the edits, as in the window", async () => {
    current = setAt(current, "appearance.settingsInSeparateWindow", false);
    useProject.setState({ settings: current });
    await openDialog("appearance");
    act(() => {
      stage("appearance", "global", "appearance.compactMode", true);
      useSettingsDialog.setState({ query: "compact" });
    });
    await act(async () => executeAction("file.settings", "tools.sshConfigurations"));
    const s = useSettingsDialog.getState();
    expect(s.pageId).toBe("tools.sshConfigurations");
    expect(s.query).toBe("");
    expect(Object.values(s.staged)).toEqual([expect.objectContaining({ key: "appearance.compactMode", value: true })]);
  });

  it("is a toggle under Appearance › UI Options", async () => {
    current = setAt(current, "appearance.settingsInSeparateWindow", false);
    useProject.setState({ settings: current });
    const dialog = await openDialog("appearance");
    const toggle = within(dialog).getByRole("checkbox", { name: /Open Settings in a separate window/ });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Apply" })));
    expect(settingsSet).toHaveBeenCalledWith("global", "appearance.settingsInSeparateWindow", "true");
  });
});

it("uses the attached primary name for run-target paths", async () => {
  useProject.setState({ project: { name: "primary", displayName: "primary, other", root: "/primary" } as never });
  await openDialog("build.runTargets");
  fireEvent.click(
    within(screen.getByRole("toolbar", { name: "Run targets actions" })).getByRole("button", { name: "Add" }),
  );
  expect(screen.getByPlaceholderText("~/primary")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Type" }));
  fireEvent.click(screen.getByRole("option", { name: "Docker" }));
  expect(screen.getByPlaceholderText("/workspaces/primary")).toBeInTheDocument();
});

it("uses the primary name for module labels and artifact defaults", async () => {
  useProject.setState({ project: { name: "primary", displayName: "primary, other", root: "/primary" } as never });
  render(<ProjectStructureDialog />);
  await act(async () => executeAction("file.projectStructure", "modules"));
  expect(screen.getByRole("button", { name: /primary\s*custom/ })).toBeInTheDocument();
  expect(screen.getByRole("tree", { name: "Content root" })).toHaveTextContent("primary");
  fireEvent.click(screen.getByRole("button", { name: "Artifacts" }));
  // Packaging is pending, but its default generator must still use the primary name.
  screen.getByRole("button", { name: "JAR" }).closest("fieldset")!.removeAttribute("disabled");
  fireEvent.click(screen.getByRole("button", { name: "JAR" }));
  expect(screen.getByLabelText("Name")).toHaveValue("primary:jar");
  expect(screen.getByLabelText("Output directory")).toHaveValue("out/artifacts/primary_jar");
});
