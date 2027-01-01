import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Action } from "@/platform/actions";
import { keymapReference, KeymapReferenceOverlay, showKeymapReference } from "../KeymapReference";
import { installWindowTitle, isLinkedWorktree, windowTitle } from "../title";
import type { Worktree } from "@/bindings";
import { useVcs, type RepoHead } from "@/features/vcs/store";
import { commands } from "@/platform/ipc";
import { setLocale } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { AboutOverlay, aboutRows, showAbout, useAbout } from "../AboutDialog";
import { generateReleaseArt } from "@/ui/releaseArt";
import { releaseArtSeed } from "@/ui/releaseArtSeed";
import * as host from "../host";
import { ask, MessagesHost as PromptOverlay } from "@/workbench/messages";
import { usePlatform } from "@/platform/platformInfo";

describe("window title", () => {
  it("is `<project> – <file>` like IDEA", () => {
    expect(windowTitle("openidea", "/p/openidea/src/main.rs")).toBe("openidea – main.rs");
    expect(windowTitle("openidea", null)).toBe("openidea");
    expect(windowTitle(null, null)).toBe("OpenIDEA");
  });
  it("names the host of a remote project", () => {
    expect(windowTitle("rproj", "/home/me/rproj/a.ts", false, "me@server")).toBe("rproj [me@server] – a.ts");
    expect(windowTitle("rproj", null, false, "me@server")).toBe("rproj [me@server]");
  });
  it("names the branch of a worktree window", () => {
    expect(windowTitle("openidea", "/w/fix-lexer/src/a.rs", false, null, "fix-lexer")).toBe(
      "openidea (fix-lexer) – a.rs",
    );
    expect(windowTitle("openidea", null, false, null, "fix-lexer")).toBe("openidea (fix-lexer)");
  });
  it("keeps the host of a remote worktree window", () => {
    expect(windowTitle("openidea", null, false, "me@server", "fix")).toBe("openidea [me@server] (fix)");
  });
  it("tells a linked worktree from the main checkout", () => {
    const tree = (path: string, main: boolean): Worktree => ({
      path,
      head: "abc123",
      branch: "b",
      main,
      locked: false,
      prunable: false,
    });
    const worktrees = [
      tree("/repo/openidea", true),
      tree("/data/worktrees/fix-lexer/", false),
      tree("C:\\w\\Fix", false),
    ];
    expect(isLinkedWorktree("/data/worktrees/fix-lexer", worktrees)).toBe(true);
    expect(isLinkedWorktree("c:/w/fix", worktrees)).toBe(true);
    expect(isLinkedWorktree("/repo/openidea", worktrees)).toBe(false);
    expect(isLinkedWorktree("/elsewhere", worktrees)).toBe(false);
  });
});

describe("window title of a linked worktree", () => {
  it("follows the branch in the VCS store and asks Git once", async () => {
    const root = "/data/worktrees/fix-lexer";
    const project = useProject.getState().project;
    const worktrees = vi.spyOn(commands, "vcsWorktrees").mockResolvedValue({
      status: "ok",
      data: [{ path: root, head: "a", branch: "agent/fix", main: false, locked: false, prunable: false }],
    });
    vi.stubGlobal("__TAURI_INTERNALS__", {
      invoke: async () => null,
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    });
    const branch = (head: string | null) =>
      useVcs.setState((s) => ({ version: s.version + 1, heads: { [root]: { head } as RepoHead } }));
    useProject.setState({ project: { root, name: "openidea" } as never });
    const off = installWindowTitle();
    try {
      expect(document.title).toBe("openidea");
      branch("agent/fix");
      await vi.waitFor(() => expect(document.title).toBe("openidea (agent/fix)"));
      branch("agent/renamed");
      expect(document.title).toBe("openidea (agent/renamed)");
      branch(null);
      expect(document.title).toBe("openidea");
      expect(worktrees).toHaveBeenCalledTimes(1);
    } finally {
      off();
      worktrees.mockRestore();
      vi.unstubAllGlobals();
      useVcs.setState({ heads: {} });
      useProject.setState({ project });
    }
  });
});

describe("keymap reference", () => {
  const actions = new Map<string, Action>([
    ["file.save", { id: "file.save", title: "Save All", category: "File", run: () => {} }],
    ["hidden.one", { id: "hidden.one", title: "Hidden", hidden: true, run: () => {} }],
  ]);
  const bindings: Array<[string, string]> = [
    ["Meta+S", "file.save"],
    ["Meta+O", "navigate.gotoClass"],
    ["Meta+-", "code.foldToggle"],
    ["Meta+=", "code.foldToggle"],
    ["Meta+H", "hidden.one"],
    ["Alt+X", "zzz.custom"],
  ];

  it("groups bound actions by category, unknown ones by id prefix", () => {
    const groups = keymapReference(actions, bindings);
    expect(groups.map((g) => g.category)).toEqual(["Code", "File", "Navigate", "Other"]);
    expect(groups.find((g) => g.category === "File")?.entries).toEqual([
      { id: "file.save", title: "Save All", shortcuts: ["⌘S"] },
    ]);
    expect(groups.find((g) => g.category === "Code")?.entries[0]).toMatchObject({
      title: "Fold Toggle",
      shortcuts: ["⌘-", "⌘="],
    });
    expect(groups.flatMap((g) => g.entries).some((e) => e.id === "hidden.one")).toBe(false);
  });

  it("filters by title, id or shortcut", () => {
    expect(keymapReference(actions, bindings, "save").flatMap((g) => g.entries.map((e) => e.id))).toEqual([
      "file.save",
    ]);
    expect(keymapReference(actions, bindings, "⌘O").flatMap((g) => g.entries.map((e) => e.id))).toEqual([
      "navigate.gotoClass",
    ]);
  });

  it("renders the overlay", async () => {
    render(<KeymapReferenceOverlay />);
    act(() => showKeymapReference());
    expect(await screen.findByRole("dialog", { name: "Keymap Reference" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Navigate" })).toBeInTheDocument();
  });
});

describe("about", () => {
  const build = {
    version: "0.1.0",
    build: "dev",
    profile: "debug",
    os: "macos",
    arch: "aarch64",
    tauri: "2.12.4",
    updates: false,
  };

  it("copies English diagnostics while keeping the dialog in Chinese", async () => {
    await setLocale("zh");
    const buildInfo = vi.spyOn(host, "buildInfo").mockResolvedValue({ ...build, os: "web" });
    let copied: string | undefined;
    vi.stubGlobal("__TAURI_INTERNALS__", {
      transformCallback: () => 1,
      invoke: async (cmd: string, args: { text: string }) => {
        if (cmd === "app_info") return { configDir: "/配置" };
        if (cmd === "clipboard_write_text") copied = args.text;
        return null;
      },
    });
    try {
      showAbout();
      render(<AboutOverlay />);
      await screen.findByText("浏览器 aarch64");
      await screen.findByText("/配置");
      await userEvent.setup().click(screen.getByRole("button", { name: "复制信息" }));
      expect(screen.getByRole("dialog", { name: "关于 OpenIDEA" })).toHaveTextContent("平台:");
      expect(screen.getByRole("button", { name: "已复制" })).toBeInTheDocument();
      expect(copied).toBe(
        [
          "About OpenIDEA",
          "Version: 0.1.0",
          "Build: dev (debug)",
          "Platform: Browser aarch64",
          "Runtime: Tauri 2.12.4",
          "Configuration: /配置",
        ].join("\n"),
      );
    } finally {
      act(() => useAbout.setState({ open: false }));
      buildInfo.mockRestore();
      vi.unstubAllGlobals();
      await setLocale("en");
    }
  });

  it("lists version, build and platform", () => {
    const rows = aboutRows(build, "/cfg");
    expect(rows).toEqual([
      ["Version", "0.1.0"],
      ["Build", "dev (debug)"],
      ["Platform", "macOS aarch64"],
      ["Runtime", "Tauri 2.12.4"],
      ["Configuration", "/cfg"],
    ]);
  });

  it("shows release art seeded by the build", async () => {
    const buildId = "99fed337097be4a73edf4b25b7280c8b8c3fc14c";
    const buildInfo = vi.spyOn(host, "buildInfo").mockResolvedValue({
      ...build,
      version: "0.1.64",
      build: buildId,
      profile: "release",
    });
    try {
      showAbout();
      render(<AboutOverlay />);
      await screen.findByText(`Build #${buildId} (release)`);
      expect(screen.getByText("Version 0.1.64")).toBeInTheDocument();
      const art = (await vi.waitFor(() => {
        const el = screen.getByRole("dialog").querySelector("[data-release-art]");
        expect(el).not.toBeNull();
        return el;
      }))!;
      expect(art).toHaveAttribute("viewBox", "0 0 520 160");
      expect(art).toHaveAttribute("aria-hidden", "true");
      const palette = generateReleaseArt(releaseArtSeed({ build: buildId, version: "0.1.64" })).palette;
      expect(art.innerHTML).toContain(palette.primary);
    } finally {
      act(() => useAbout.setState({ open: false }));
      buildInfo.mockRestore();
    }
  });
});

describe("prompt", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("resolves with the clicked button and checkbox", async () => {
    render(<PromptOverlay />);
    let result: Promise<{ button: string; checked: boolean }> | undefined;
    act(() => {
      result = ask({
        title: "Exit?",
        body: "Sure?",
        buttons: [{ id: "exit", label: "Exit", primary: true }],
        checkbox: "Don't ask",
      });
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Exit" }));
    await expect(result).resolves.toEqual({ button: "exit", checked: true });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("Escape cancels", async () => {
    render(<PromptOverlay />);
    let result: Promise<{ button: string }> | undefined;
    act(() => {
      result = ask({ title: "Q", body: "B", buttons: [{ id: "ok", label: "OK" }] });
    });
    await screen.findByRole("dialog");
    await userEvent.setup().keyboard("{Escape}");
    await expect(result).resolves.toMatchObject({ button: "cancel" });
  });

  it("orders buttons like macOS IDEA, adds one Cancel, and Enter picks the default", async () => {
    const os = usePlatform.getState().os;
    usePlatform.setState({ os: "macos" });
    render(<PromptOverlay />);
    let result: Promise<{ button: string }> | undefined;
    act(() => {
      result = ask({
        title: "Open Project",
        body: "Where?",
        buttons: [
          { id: "same", label: "This Window" },
          { id: "new", label: "New Window", primary: true },
          { id: "cancel", label: "Cancel" },
        ],
      });
    });
    const dialog = await screen.findByRole("dialog");
    const footer = dialog.querySelector("[data-dialog-footer]") as HTMLElement;
    expect([...footer.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
      "Cancel",
      "This Window",
      "New Window",
    ]);
    await userEvent.setup().keyboard("{Enter}");
    await expect(result).resolves.toMatchObject({ button: "new" });
    usePlatform.setState({ os });
  });
});
