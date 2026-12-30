import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./WindowControls", () => ({
  WindowControls: ({ side, dialog }: { side: string; dialog?: boolean }) => (
    <div data-captions={side} data-dialog={dialog ? "" : undefined} />
  ),
}));
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { registerActions } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { setLocale } from "@/platform/i18n";
import { commands, type ProjectInfo, type RemoteTarget, type Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { usePlatform } from "@/platform/platformInfo";
import { useRemote } from "@/platform/remote";
import { ContextMenuHost, hideContextMenu } from "@/ui";
import { provideProjectMenu } from "./contributions";
import { useThemeOverride } from "./theme";
import { customizeToolbarItems, gearMenuItems, TitleBar } from "./TitleBar";

let disposers: Array<() => void> = [];
afterEach(() => {
  disposers.forEach((d) => d());
  disposers = [];
  useThemeOverride.setState({ theme: null });
});

describe("title bar gear menu", () => {
  it("places mobile pairing after Plugins and before the quick switches", () => {
    const items = gearMenuItems("dark", "intellij-macos", ["Mine"]);
    expect(items.map((i) => ("action" in i ? i.action : "label" in i ? i.label : i.kind))).toEqual([
      "runAnything.show",
      "separator",
      "file.projectStructure",
      "file.settings",
      "plugins.settings",
      "mobile.pair",
      "separator",
      "Theme",
      "Keymap",
      "View Mode",
      "separator",
      "Customize Main Toolbar",
      "separator",
      "app.checkForUpdates",
    ]);
    type Sub = { submenu: Array<{ label?: string; checked?: boolean; action?: string }> };
    const theme = (items[7] as Sub).submenu;
    expect(theme.filter((i) => i.checked).map((i) => i.label)).toEqual(["Islands Dark"]);
    const keymap = (items[8] as Sub).submenu;
    expect(keymap.map((i) => i.label)).toContain("Mine");
    expect(keymap.filter((i) => i.checked).map((i) => i.label)).toEqual(["macOS"]);
    // View Mode only switches the existing modes.
    expect((items[9] as Sub).submenu.map((i) => i.action)).toEqual([
      "view.togglePresentationMode",
      "editor.toggleZen",
      "view.toggleZenMode",
      "window.toggleFullScreen",
    ]);
  });

  it("lists every widget with a checkbox in Customize Main Toolbar", () => {
    const toggled: string[] = [];
    let reset = 0;
    const items = customizeToolbarItems(
      { left: ["project", "vcs.branch"], right: ["action:navigate.searchEverywhere"] },
      ["run.widget"],
      new Map([
        ["run.widget", { id: "run.widget", align: "right", priority: 1, component: () => null, title: "Run Widget" }],
      ]),
      (id) => toggled.push(id),
      () => void reset++,
    );
    const rows = items.filter(
      (i): i is { id: string; label: string; checked: boolean; run: () => void } => "checked" in i,
    );
    expect(rows.map((r) => [r.label, r.checked])).toEqual([
      ["Project Widget", true],
      ["VCS Widget", true],
      ["navigate.searchEverywhere", true],
      ["Run Widget", false],
    ]);
    rows[3]!.run();
    expect(toggled).toEqual(["run.widget"]);
    (items.at(-1) as { run: () => void }).run();
    expect(reset).toBe(1);
  });

  it("opens a menu instead of Settings directly, and switches the theme", async () => {
    let opened = 0;
    disposers.push(
      registerActions([{ id: "file.settings", title: "Settings…", category: "File", run: () => void opened++ }]),
    );
    render(<TitleBar />);
    fireEvent.click(screen.getByRole("button", { name: "IDE and Project Settings" }));
    expect(opened).toBe(0);
    expect(await screen.findByText("Settings…")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Theme"));
    fireEvent.click(await screen.findByText("High Contrast"));
    expect(useThemeOverride.getState().theme).toBe("dark-hc");
  });
});

describe("project widget while a project opens", () => {
  it("names the opening project before it is open", () => {
    const saved = useProject.getState();
    useProject.setState({ project: null, openingPath: "/work/new-project" });
    try {
      render(<TitleBar />);
      const button = screen.getByRole("button", { name: "new-project" });
      expect(button).toBeInTheDocument();
      expect(button.querySelector("[data-project-widget-icon]")?.hasAttribute("data-remote-badge")).toBe(false);
    } finally {
      useProject.setState(saved);
    }
  });

  it("shows the remote corner badge while opening a remote project", () => {
    const savedProject = useProject.getState();
    const savedRemote = useRemote.getState();
    useProject.setState({ project: null, openingPath: "ssh://devbox/home/coder/git/openidea_all" });
    useRemote.setState({ session: null });
    try {
      render(<TitleBar />);
      const button = screen.getByRole("button", { name: "openidea_all" });
      const icon = button.querySelector("[data-project-widget-icon]")!;
      expect(icon).toHaveAttribute("data-remote-badge", "");
      expect(icon.querySelector("svg")).not.toBeNull();
      expect(button).toHaveAttribute("data-tooltip", "SSH: devbox — /home/coder/git/openidea_all");
    } finally {
      useProject.setState(savedProject);
      useRemote.setState(savedRemote);
    }
  });
});

describe("project widget remote badge", () => {
  const remoteProject = {
    root: "/home/coder/git/openidea_all",
    name: "openidea_all",
    displayName: "openidea_all",
    settings: {} as Settings,
  } as ProjectInfo;

  it.each<{ target: RemoteTarget; expectedTooltip: string }>([
    { target: { kind: "ssh", config: "devbox" }, expectedTooltip: "SSH: devbox — /home/coder/git/openidea_all" },
    {
      target: { kind: "wsl", distro: "Ubuntu-24.04" },
      expectedTooltip: "WSL: Ubuntu-24.04 — /home/coder/git/openidea_all",
    },
    {
      target: { kind: "devContainer", folder: "/work/app", config: "" },
      expectedTooltip: "Dev Container: /work/app — /home/coder/git/openidea_all",
    },
  ])(
    "shows the tooltip for an open $target.kind project, and the remote badge unless it is on this computer",
    ({ target, expectedTooltip }) => {
      const savedProject = useProject.getState();
      const savedRemote = useRemote.getState();
      useProject.setState({ project: remoteProject, openingPath: null });
      useRemote.setState({
        session: {
          target,
          root: remoteProject.root,
          host: "dev@devbox:22",
          os: "linux",
          commands: [],
          idlePolicy: null,
        },
      });
      try {
        render(<TitleBar />);
        const button = screen.getByRole("button", { name: "openidea_all" });
        const icon = button.querySelector("[data-project-widget-icon]")!;
        expect(icon.hasAttribute("data-remote-badge")).toBe(target.kind !== "wsl");
        expect(!!icon.querySelector("svg")).toBe(target.kind !== "wsl");
        expect(button).toHaveAttribute("data-tooltip", expectedTooltip);
      } finally {
        useProject.setState(savedProject);
        useRemote.setState(savedRemote);
      }
    },
  );

  it("omits the remote badge for a local project and when switching from remote to a local project", () => {
    const savedProject = useProject.getState();
    const savedRemote = useRemote.getState();
    useProject.setState({
      project: { ...remoteProject, root: "/Users/me/git/openidea_all" },
      openingPath: null,
    });
    useRemote.setState({ session: null });
    try {
      const { rerender } = render(<TitleBar />);
      let button = screen.getByRole("button", { name: "openidea_all" });
      expect(button.querySelector("[data-project-widget-icon]")?.hasAttribute("data-remote-badge")).toBe(false);
      expect(button.querySelector("[data-project-widget-icon] svg")).toBeNull();

      // While opening a local folder from a remote window, the local openingPath takes precedence.
      act(() => {
        useRemote.setState({
          session: {
            target: { kind: "ssh", config: "devbox" },
            root: remoteProject.root,
            host: "dev@devbox:22",
            os: "linux",
            commands: [],
            idlePolicy: null,
          },
        });
        useProject.setState({ project: remoteProject, openingPath: "/Users/me/git/local-repo" });
      });
      rerender(<TitleBar />);
      button = screen.getByRole("button", { name: "local-repo" });
      expect(button.querySelector("[data-project-widget-icon]")?.hasAttribute("data-remote-badge")).toBe(false);
    } finally {
      useProject.setState(savedProject);
      useRemote.setState(savedRemote);
    }
  });
});

describe("project widget context menu", () => {
  it("shows the project's menu on the widget and the toolbar's elsewhere", () => {
    const saved = useProject.getState();
    const root = "/Users/me/git/acme";
    useProject.setState({ project: { root, name: "acme", displayName: "acme" } as ProjectInfo, openingPath: null });
    disposers.push(
      hideContextMenu,
      () => useProject.setState(saved),
      provideProjectMenu(({ path, name }) => [{ label: `${name} at ${path}`, run: () => {} }]),
    );
    const { container } = render(
      <>
        <TitleBar />
        <ContextMenuHost />
      </>,
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: "acme" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([`acme at ${root}`]);

    act(() => hideContextMenu());
    fireEvent.contextMenu(container.querySelector("header")!);
    expect(screen.queryByText(`acme at ${root}`)).toBeNull();
    expect(screen.getByText("Restore Default Toolbar")).toBeInTheDocument();
  });
});

describe("title bar in Distraction Free Mode (bare)", () => {
  // The main menu is the way back out of a view mode that hides the toolbar:
  // the title bar's ☰ where the window is frameless (Windows), the OS menu bar elsewhere.
  it.each([
    { os: "windows", overlayTitleBar: false, framelessTitleBar: true, mainMenu: true },
    { os: "macos", overlayTitleBar: true, framelessTitleBar: false, mainMenu: false },
    { os: "linux", overlayTitleBar: false, framelessTitleBar: false, mainMenu: false },
  ])("$os: keeps the main menu button where there is no native menu bar", ({ mainMenu, ...platform }) => {
    const saved = usePlatform.getState();
    usePlatform.setState(platform);
    try {
      const { container } = render(<TitleBar bare />);
      expect(container.querySelector("header[data-titlebar='bare']")).not.toBeNull();
      expect(screen.queryByRole("button", { name: "IDE and Project Settings" })).toBeNull();
      expect(!!screen.queryByRole("button", { name: "Main Menu" })).toBe(mainMenu);
    } finally {
      usePlatform.setState(saved);
    }
  });
});

describe("expanded main menu in a frameless title bar", () => {
  it("hides the right-hand toolbar while the menu is expanded and restores it on close", async () => {
    const platform = usePlatform.getState();
    const project = useProject.getState();
    const menuModel = vi
      .spyOn(commands, "menuModel")
      .mockResolvedValue([{ kind: "submenu", id: "file", label: "File", children: [] }]);
    usePlatform.setState({ os: "windows", framelessTitleBar: true, overlayTitleBar: false });
    useProject.setState({ settings: { appearance: { mainMenuStyle: "hamburger" } } as Settings });
    try {
      render(<TitleBar />);
      await act(async () => {});
      const gear = () => screen.queryByRole("button", { name: "IDE and Project Settings" });
      expect(gear()).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Main Menu" }));
      await screen.findByRole("menu");
      expect(gear()).toBeNull();
      expect(screen.getByRole("menubar")).toBeInTheDocument();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await act(async () => {});
      expect(gear()).toBeInTheDocument();
    } finally {
      menuModel.mockRestore();
      usePlatform.setState(platform);
      useProject.setState(project);
    }
  });
});

describe("caption buttons in a frameless title bar", () => {
  it.each([false, true])("lead the bar on the left and close it on the right (dialog: %s)", async (dialog) => {
    const platform = usePlatform.getState();
    const menuModel = vi.spyOn(commands, "menuModel").mockResolvedValue([]);
    usePlatform.setState({ os: "linux", framelessTitleBar: true, overlayTitleBar: false });
    try {
      const { container } = render(dialog ? <TitleBar minimal dialog title="Settings" /> : <TitleBar />);
      await act(async () => {});
      const header = container.querySelector("header")!;
      expect(header.firstElementChild?.getAttribute("data-captions")).toBe("left");
      expect(header.lastElementChild?.getAttribute("data-captions")).toBe("right");
      expect(header.querySelectorAll("[data-dialog]")).toHaveLength(dialog ? 2 : 0);
      if (!dialog) {
        const menu = screen.getByRole("button", { name: "Main Menu" });
        expect(header.firstElementChild!.compareDocumentPosition(menu) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
    } finally {
      menuModel.mockRestore();
      usePlatform.setState(platform);
    }
  });
});

describe("merged title bar menu", () => {
  it.each(["windows", "linux", "macos"])(
    "%s keeps toolbar controls available and uses the menu only when frameless",
    async (os) => {
      const savedPlatform = usePlatform.getState();
      const savedProject = useProject.getState();
      const model = vi
        .spyOn(commands, "menuModel")
        .mockResolvedValue([{ kind: "submenu", id: "file", label: "File", children: [] }]);
      usePlatform.setState({ os, framelessTitleBar: os !== "macos", overlayTitleBar: os === "macos" });
      useProject.setState({ settings: { appearance: { mainMenuStyle: "merged" } } as Settings });
      try {
        render(<TitleBar />);
        await act(async () => {});
        expect(!!screen.queryByRole("menubar")).toBe(os !== "macos");
        expect(screen.queryByRole("button", { name: "Main Menu" })).toBeNull();
        if (os !== "macos") fireEvent.click(screen.getByRole("menuitem", { name: "File" }));
        expect(screen.getByRole("button", { name: "OpenIDEA" })).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "IDE and Project Settings" }));
        expect(await screen.findByRole("menu", { name: "IDE and Project Settings" })).toBeInTheDocument();
      } finally {
        usePlatform.setState(savedPlatform);
        useProject.setState(savedProject);
        model.mockRestore();
      }
    },
  );
});

it("puts the main menu in the window header above the toolbar with the Separate toolbar style", async () => {
  const savedPlatform = usePlatform.getState();
  const savedProject = useProject.getState();
  const model = vi
    .spyOn(commands, "menuModel")
    .mockResolvedValue([{ kind: "submenu", id: "file", label: "File", children: [] }]);
  usePlatform.setState({ os: "windows", framelessTitleBar: true, overlayTitleBar: false });
  useProject.setState({ settings: { appearance: { mainMenuStyle: "toolbar" } } as Settings });
  try {
    const { container } = render(<TitleBar />);
    await act(async () => {});
    const header = container.querySelector("header")!;
    const menubar = screen.getByRole("menubar");
    expect(header.contains(menubar)).toBe(false);
    const row = header.previousElementSibling!;
    expect(row.contains(menubar)).toBe(true);
    expect(screen.queryByRole("button", { name: "Main Menu" })).toBeNull();
    // The caption buttons stay in the window's top row.
    expect(row.lastElementChild?.getAttribute("data-captions")).toBe("right");
    expect(header.querySelector("[data-captions]")).toBeNull();
  } finally {
    usePlatform.setState(savedPlatform);
    useProject.setState(savedProject);
    model.mockRestore();
  }
});

describe("compact window header", () => {
  it("shows the window title and follows it, without toolbar widgets", async () => {
    document.title = "demo – src/main.rs";
    render(<TitleBar compact />);
    const bar = document.querySelector("header[data-titlebar='compact']")!;
    expect(bar.textContent).toBe("demo – src/main.rs");
    expect(bar.querySelector("button")).toBeNull();
    await act(async () => {
      document.title = "demo – Cargo.toml";
      await Promise.resolve();
    });
    expect(bar.textContent).toBe("demo – Cargo.toml");
  });

  it("prefers an explicit title (LightEdit)", () => {
    document.title = "ignored";
    render(<TitleBar compact lightEdit title="notes.txt" />);
    expect(document.querySelector("header[data-titlebar='compact']")!.textContent).toBe("notes.txt");
  });
});

describe("main toolbar action buttons", () => {
  it("keeps editor focus on click, and takes focus when a tool window has it", async () => {
    const savedProject = useProject.getState();
    const focused: (Element | null)[] = [];
    disposers.push(
      registerActions([
        {
          id: "code.foldAll",
          title: "Collapse All",
          category: "Folding",
          icon: "collapse-all",
          run: () => void focused.push(document.activeElement),
        },
      ]),
    );
    useProject.setState({
      settings: {
        appearance: {
          mainToolbar: { left: [], center: ["action:code.foldAll"], right: [], hidden: [] },
        },
      } as Settings,
    });
    try {
      render(
        <>
          <TitleBar />
          <textarea aria-label="Editor" />
        </>,
      );
      const editor = screen.getByRole("textbox", { name: "Editor" });
      const button = screen.getByRole("button", { name: "Collapse All" });
      editor.focus();
      await userEvent.click(button);
      expect(focused).toEqual([editor]);
      expect(editor).toHaveFocus();

      // Actions gated on `!toolWindowFocus` need the click to leave the tool window.
      setContext("toolWindowFocus", true);
      disposers.push(() => setContext("toolWindowFocus", false));
      await userEvent.click(button);
      expect(button).toHaveFocus();
    } finally {
      useProject.setState(savedProject);
    }
  });

  it("localizes toolbar menu accessible labels and preserves verbatim plugin action titles in Chinese", async () => {
    const savedProject = useProject.getState();
    disposers.push(
      registerActions([
        { id: "file.openProject", title: "Open…", category: "File", run: () => {} },
        { id: "file.closeProject", title: "Close Project", category: "File", run: () => {} },
        { id: "vcs.createRepository", title: "Create Git Repository…", category: "Git", run: () => {} },
        { id: "plugin.verbatim", title: "Widget", category: "Tools", verbatim: true, run: () => {} },
      ]),
    );
    useProject.setState({
      settings: {
        appearance: {
          mainToolbar: { left: ["project", "vcs.branch"], center: [], right: ["action:plugin.verbatim"], hidden: [] },
        },
      } as Settings,
    });
    await act(() => setLocale("zh"));
    try {
      render(<TitleBar />);
      fireEvent.click(screen.getByRole("button", { name: "OpenIDEA" }));
      expect(await screen.findByRole("menu", { name: "项目" })).toBeInTheDocument();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });

      fireEvent.click(screen.getByRole("button", { name: "版本控制" }));
      expect(await screen.findByRole("menu", { name: "版本控制" })).toBeInTheDocument();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });

      fireEvent.click(screen.getByRole("button", { name: "IDE 和项目设置" }));
      expect(await screen.findByRole("menu", { name: "IDE 和项目设置" })).toBeInTheDocument();
      fireEvent.click(screen.getByText("自定义主工具栏"));
      expect(await screen.findByText("项目微件")).toBeInTheDocument();
      expect(screen.getByText("Widget")).toBeInTheDocument();
    } finally {
      useProject.setState(savedProject);
      await act(() => setLocale("en"));
    }
  });
});
