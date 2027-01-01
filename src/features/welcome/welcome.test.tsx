import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { RecentProject, RemoteTarget, Settings } from "@/platform/ipc";

const settingsSet = vi.fn();
const removeRecentProject = vi.fn();
const openProject = vi.fn();
let recent: RecentProject[] = [];

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      recentProjects: async () => recent,
      appInfo: async () => ({ version: "1.2.3" }),
      removeRecentProject: (path: string) => removeRecentProject(path),
      windowOpenProject: async () => ({ status: "ok", data: { kind: "current" } }),
      settingsSet: (...a: unknown[]) => settingsSet(...a),
    },
  };
});
vi.mock("@/platform/project", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/project")>();
  return { ...real, openProject: (path: string) => openProject(path) };
});
vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "/Users/me" }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));

import { setLocale } from "@/platform/i18n";
import { registerActions } from "@/platform/actions";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { remoteLocation, useRemote } from "@/platform/remote";
import { ContextMenuHost, resolveMenuItems } from "@/ui";
import { registerSettingsPage } from "@/workbench/contributions";
import { MessagesHost } from "@/workbench/messages";
import { projectInitials } from "@/workbench/projectColor";
import { handleListKey } from "./ProjectsPage";
import { customizeView } from "./CustomizePage";
import { askRemoveMissing, RecentList, recentMenu } from "./RecentList";
import { filterRecent, useRecent } from "./recent";
import { WelcomeView } from "./WelcomeView";

const p = (name: string, path: string, branch: string | null = null): RecentProject => ({
  name,
  path,
  branch,
  openedAtMs: null,
});

async function renderWelcome() {
  const view = render(
    <>
      <WelcomeView />
      <ContextMenuHost />
      <MessagesHost />
    </>,
  );
  await act(async () => {});
  return view;
}

const selectedName = () =>
  screen
    .getAllByRole("option")
    .find((o) => o.getAttribute("aria-selected") === "true")
    ?.querySelector("span span")?.textContent;

beforeEach(() => {
  recent = [
    p("acme-api", "/Users/me/repo/acme-api", "dev"),
    p("delta", "/Users/me/repo/delta"),
    p("py-demo", "/tmp/py-demo"),
  ];
  settingsSet.mockReset().mockImplementation(async () => ({ status: "ok", data: { appearance: {} } as Settings }));
  removeRecentProject.mockReset().mockResolvedValue({ status: "ok", data: null });
  openProject.mockReset().mockResolvedValue({});
  useRecent.setState({ projects: [], loaded: false, home: null, version: null, opening: null });
  useProject.setState({ project: null, settings: { appearance: { theme: "light" } } as Settings, opening: false });
});

afterEach(() => {
  localStorage.clear();
});

describe("Welcome › Projects", () => {
  it("shows brand, version and project rows with badges, ~ paths and branches", async () => {
    await renderWelcome();
    expect(screen.getByText("OpenIDEA")).toBeTruthy();
    expect(screen.getByText("1.2.3")).toBeTruthy();
    const rows = screen.getAllByRole("option");
    expect(rows).toHaveLength(3);
    expect(within(rows[0]!).getByText(projectInitials("acme-api"))).toBeTruthy();
    expect(within(rows[0]!).getByText("~/repo/acme-api")).toBeTruthy();
    expect(within(rows[0]!).getByText("dev")).toBeTruthy();
    expect(within(rows[2]!).getByText("/tmp/py-demo")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
  });

  it("creates or opens a workspace from More Actions", async () => {
    const create = vi.fn();
    const dispose = registerActions([
      { id: "workspace.create", title: "New Workspace…", run: create },
      { id: "workspace.open", title: "Open Workspace…", run: () => {} },
    ]);
    try {
      await renderWelcome();
      fireEvent.click(screen.getByRole("button", { name: "More Actions" }));
      expect(screen.getByRole("menuitem", { name: "Open Workspace…" })).toBeTruthy();
      fireEvent.click(screen.getByRole("menuitem", { name: "New Workspace…" }));
      await act(async () => {});
      expect(create).toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("shows a project whose folder is gone as unavailable", async () => {
    recent = [
      p("acme-api", "/Users/me/repo/acme-api", "dev"),
      { ...p("gone", "/Users/me/worktrees/gone"), missing: true },
    ];
    await renderWelcome();
    const [live, gone] = screen.getAllByRole("option");
    expect(live!.title).toBe("/Users/me/repo/acme-api");
    expect(gone!.title).toBe("/Users/me/worktrees/gone (unavailable)");
    expect(within(gone!).getByText("gone").className).toMatch(/unavailable/);
  });

  it("moves with arrows, filters by typing, opens with Enter and removes with Delete", async () => {
    await renderWelcome();
    const search = screen.getByLabelText("Search projects") as HTMLInputElement;
    expect(selectedName()).toBe("acme-api");
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(selectedName()).toBe("delta");
    fireEvent.keyDown(search, { key: "Enter" });
    await act(async () => {});
    expect(openProject).toHaveBeenCalledWith("/Users/me/repo/delta");

    fireEvent.keyDown(search, { key: "Delete" });
    const ask = screen.getByRole("dialog", { name: "Remove Recent Project" });
    expect(removeRecentProject).not.toHaveBeenCalled();
    fireEvent.click(within(ask).getByRole("button", { name: "Remove" }));
    await act(async () => {});
    expect(removeRecentProject).toHaveBeenCalledWith("/Users/me/repo/delta");
    expect(screen.getAllByRole("option")).toHaveLength(2);

    fireEvent.change(search, { target: { value: "py" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(selectedName()).toBe("py-demo");
  });

  it("leaves Delete to the search text while the caret has text after it", async () => {
    await renderWelcome();
    const search = screen.getByLabelText("Search projects") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "acme" } });
    search.setSelectionRange(1, 1);
    fireEvent.keyDown(search, { key: "Delete" });
    expect(screen.queryByRole("dialog", { name: "Remove Recent Project" })).toBeNull();
    search.setSelectionRange(4, 4);
    fireEvent.keyDown(search, { key: "Delete" });
    expect(screen.getByRole("dialog", { name: "Remove Recent Project" })).toBeTruthy();
  });

  it("removes every project whose folder is gone, after listing them", async () => {
    const remote = p("srv", remoteLocation({ kind: "ssh", config: "box" }, "/srv/app"));
    expect(resolveMenuItems(recentMenu(recent[0]!)).map((i) => i.key)).not.toContain("removeMissing");
    recent = [recent[0]!, ...["one", "two"].map((n) => ({ ...p(n, `/Users/me/wt/${n}`), missing: true })), remote];
    await renderWelcome();
    const remove = async (answer: string) => {
      const item = resolveMenuItems(recentMenu(recent[0]!)).find((i) => i.key === "removeMissing")!;
      await act(async () => item.run!());
      const dialog = screen.getByRole("dialog", { name: "Remove Missing Projects" });
      expect(dialog).toHaveTextContent(/~\/wt\/one\s+~\/wt\/two/);
      expect(dialog).not.toHaveTextContent("acme-api");
      await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: answer })));
    };
    await remove("Cancel");
    expect(removeRecentProject).not.toHaveBeenCalled();
    await remove("Remove");
    expect(removeRecentProject.mock.calls).toEqual([["/Users/me/wt/one"], ["/Users/me/wt/two"]]);
    expect(useRecent.getState().projects.map((project) => project.name)).toEqual(["acme-api", "srv"]);
  });

  it("leaves the list alone when the folders are back", async () => {
    const back = p("one", "/Volumes/disk/one");
    recent = [back];
    useRecent.setState({ projects: [{ ...back, missing: true }] });
    await act(() => askRemoveMissing());
    expect(removeRecentProject).not.toHaveBeenCalled();
    expect(useRecent.getState().projects).toHaveLength(1);
  });

  it("offers Open in New Window in the row menu when the action exists", async () => {
    const dispose = registerActions([{ id: "file.openInNewWindow", title: "Open in New Window", run: () => {} }]);
    await renderWelcome();
    fireEvent.click(within(screen.getAllByRole("option")[0]!).getByRole("button", { name: "Project actions" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText("Open in New Window")).toBeTruthy();
    expect(within(menu).getByText("Remove from Recent Projects…")).toBeTruthy();
    dispose();
  });

  it("opens in a new window with Shift or Ctrl, in this one with Alt, over 'Open project in'", async () => {
    const chosen: unknown[] = [];
    const dispose = registerActions([
      { id: "file.openRecentProject", title: "Open Recent Project", run: (c) => void chosen.push(c.arg) },
    ]);
    await renderWelcome();
    const acme = { path: "/Users/me/repo/acme-api" };
    const row = () => screen.getAllByRole("option")[0]!;
    const search = screen.getByLabelText("Search projects");
    for (const mod of [{ shiftKey: true }, { ctrlKey: true }]) {
      fireEvent.click(row(), mod);
      // oxlint-disable-next-line no-await-in-loop -- each modifier's result is asserted before the next one is exercised
      await act(async () => {});
      expect(chosen.at(-1)).toEqual({ ...acme, window: "new" });
      fireEvent.keyDown(search, { key: "Enter", ...mod });
      // oxlint-disable-next-line no-await-in-loop -- the Enter result is asserted before the next modifier is exercised
      await act(async () => {});
      expect(chosen.at(-1)).toEqual({ ...acme, window: "new" });
    }
    fireEvent.click(row(), { altKey: true });
    await act(async () => {});
    expect(chosen.at(-1)).toEqual({ ...acme, window: "same" });
    fireEvent.keyDown(search, { key: "Enter", altKey: true });
    await act(async () => {});
    expect(chosen.at(-1)).toEqual({ ...acme, window: "same" });
    expect(openProject).not.toHaveBeenCalled();
    dispose();
  });

  it("gives File › Open Recent the same modifier keys", async () => {
    const chosen: unknown[] = [];
    const dispose = registerActions([
      { id: "file.openRecentProject", title: "Open Recent Project", run: (c) => void chosen.push(c.arg) },
    ]);
    useRecent.setState({ projects: recent, loaded: true });
    const view = render(<RecentList compact autoFocus />);
    const delta = { path: "/Users/me/repo/delta" };
    const row = screen.getAllByRole("option")[1]!;
    // As with a real click, the press selects the row and the release opens it.
    fireEvent.mouseDown(row);
    fireEvent.click(row, { ctrlKey: true });
    await act(async () => {});
    expect(chosen.at(-1)).toEqual({ ...delta, window: "new" });
    fireEvent.keyDown(screen.getByLabelText("Search recent projects"), { key: "Enter", altKey: true });
    await act(async () => {});
    expect(chosen.at(-1)).toEqual({ ...delta, window: "same" });
    view.unmount();
    dispose();
  });

  // Regression: the welcome menus are shared by the projects page and the two
  // recent-project popups, and used to hardcode "Show in Finder" on every OS.
  it("names the platform's file manager for the reveal action", () => {
    const previous = usePlatform.getState().os;
    const revealLabel = () => {
      const items = recentMenu(p("acme-api", "/Users/me/repo/acme-api"));
      return (items.find((i) => "id" in i && i.id === "reveal") as { label?: string } | undefined)?.label;
    };
    try {
      usePlatform.setState({ os: "windows" });
      expect(revealLabel()).toBe("Show in Explorer");
      usePlatform.setState({ os: "linux" });
      expect(revealLabel()).toBe("Show in Files");
      usePlatform.setState({ os: "macos" });
      expect(revealLabel()).toBe("Show in Finder");
    } finally {
      usePlatform.setState({ os: previous });
    }
  });

  it.each<{ entry: string; target: RemoteTarget | null; shown: boolean }>([
    { entry: "a local project", target: null, shown: true },
    { entry: "an SSH project", target: { kind: "ssh", config: "box" }, shown: false },
    {
      entry: "a dev-container project",
      target: { kind: "devContainer", folder: "/Users/me/app", config: "" },
      shown: false,
    },
  ])("offers the file manager for $entry only when this desktop has its folder", ({ target, shown }) => {
    const path = target ? remoteLocation(target, "/home/me/app") : "/Users/me/app";
    const items = resolveMenuItems(recentMenu(p("app", path)));
    expect(items.some((i) => i.key === "reveal")).toBe(shown);
  });

  it("changes any recent project's colour, and a local one's icon", async () => {
    const { useTabColorPicker } = await import("@/workbench/TabColorPicker");
    const local = resolveMenuItems(recentMenu(p("app", "/Users/me/app")));
    expect(local.map((i) => i.key)).toEqual(expect.arrayContaining(["color", "icon"]));
    // Nothing to reset until the project shows an icon set here.
    expect(local.some((i) => i.key === "resetIcon")).toBe(false);
    local.find((i) => i.key === "color")!.run!();
    expect(useTabColorPicker.getState().target).toMatchObject({ root: "/Users/me/app", name: "app" });
    useTabColorPicker.setState({ target: null });
    const remote = resolveMenuItems(recentMenu(p("app", remoteLocation({ kind: "ssh", config: "box" }, "/srv/app"))));
    expect(remote.map((i) => i.key)).toContain("color");
    expect(remote.map((i) => i.key)).not.toContain("icon");
  });

  it("reveals a local recent project from an SSH window's project switcher", async () => {
    useRemote.setState({
      session: { target: { kind: "ssh", config: "box" }, root: "/srv/app", host: "box", os: "linux", commands: [] },
    });
    try {
      resolveMenuItems(recentMenu(p("app", "/Users/me/app"))).find((i) => i.key === "reveal")!.run!();
      await act(async () => {});
      expect(revealItemInDir).toHaveBeenCalledExactlyOnceWith("/Users/me/app");
    } finally {
      useRemote.setState({ session: null });
    }
  });

  it("shows the landing page without recent projects", async () => {
    recent = [];
    await renderWelcome();
    expect(screen.getByText("Welcome to OpenIDEA")).toBeTruthy();
    expect(screen.queryByLabelText("Search projects")).toBeNull();
  });

  it("shows local and remote projects in one MRU list, ignoring old collapsed hosts", async () => {
    recent = [
      { name: "gocommon", path: "/Users/me/git/gocommon", branch: "main", openedAtMs: 70 },
      { name: "openidea_all", path: "/Users/me/git/openidea_all", branch: null, openedAtMs: 40 },
    ];
    localStorage.setItem(
      "openidea.remote.recent",
      JSON.stringify([
        {
          target: { kind: "ssh", config: "devbox" },
          path: "/home/coder/git/openidea_all",
          name: "openidea_all",
          host: "dev@devbox:22",
          openedAtMs: 100,
        },
        {
          target: { kind: "ssh", config: "devbox" },
          path: "/home/coder/git/gocommon",
          name: "gocommon",
          host: "dev@devbox:22",
          openedAtMs: 50,
        },
        {
          target: { kind: "wsl", distro: "Ubuntu" },
          path: "/home/me/git/openidea_all",
          name: "openidea_all",
          host: "Ubuntu",
          openedAtMs: 30,
        },
      ]),
    );
    // Previously collapsed hosts must not hide any projects in the flat list.
    localStorage.setItem("openidea.recent.collapsedHosts", JSON.stringify(["local", "ssh:dev@devbox:22"]));
    await renderWelcome();
    const options = () => screen.getAllByRole("option");
    expect(options().map((o) => o.textContent)).toEqual([
      expect.stringContaining("openidea_allSSHdev@devbox:22:/home/coder/git/openidea_all"),
      expect.stringContaining("gocommon~/git/gocommonmain"),
      expect.stringContaining("gocommonSSHdev@devbox:22:/home/coder/git/gocommon"),
      expect.stringContaining("openidea_all~/git/openidea_all"),
      expect.stringContaining("openidea_allWSLUbuntu:/home/me/git/openidea_all"),
    ]);
    expect(options().map((o) => !!o.querySelector("[data-remote-badge]"))).toEqual([true, false, true, false, false]);
    expect(options().every((o) => !o.hasAttribute("aria-expanded"))).toBe(true);

    const search = screen.getByLabelText("Search projects");
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(options()[1]!.getAttribute("aria-selected")).toBe("true");
    fireEvent.change(search, { target: { value: "devbox" } });
    expect(options()).toHaveLength(2);
    expect(options()[0]!.textContent).toContain("dev@devbox:22:/home/coder/git/openidea_all");
    fireEvent.change(search, { target: { value: "" } });
    expect(options()).toHaveLength(5);
  });

  it("excludes only the active remote location in RecentProjectsPopup, not a local folder at the same path", async () => {
    const { RecentProjectsPopup, showRecentProjectsPopup, useRecentPopup } = await import("./RecentProjectsPopup");
    recent = [{ name: "openidea_all", path: "/Users/me/git/openidea_all", branch: null, openedAtMs: 50 }];
    const target: RemoteTarget = { kind: "ssh", config: "mbp" };
    localStorage.setItem(
      "openidea.remote.recent",
      JSON.stringify([
        {
          target,
          path: "/Users/me/git/openidea_all",
          name: "openidea_all",
          host: "mbp.local",
          openedAtMs: 100,
        },
        {
          target,
          path: "/Users/me/git/gocommon",
          name: "gocommon",
          host: "mbp.local",
          openedAtMs: 80,
        },
      ]),
    );
    useProject.setState({
      project: { root: "/Users/me/git/openidea_all", name: "openidea_all", trusted: true, isGit: false, settings: {} },
    });
    useRemote.setState({
      session: { target, root: "/Users/me/git/openidea_all", host: "mbp.local", os: "macos", commands: [] },
    });
    try {
      render(<RecentProjectsPopup />);
      act(() => showRecentProjectsPopup());
      await act(async () => {});
      const list = screen.getByRole("listbox", { name: "Recent projects" });
      const texts = within(list)
        .getAllByRole("option")
        .map((o) => o.textContent);
      expect(texts).toEqual([
        expect.stringContaining("gocommonSSHmbp.local:/Users/me/git/gocommon"),
        expect.stringContaining("openidea_all~/git/openidea_all"),
      ]);
    } finally {
      useRecentPopup.setState({ open: false });
      useRemote.setState({ session: null });
    }
  });

  it("differentiates SSH and P2P entries for the same project with transport tags and avatar kinds", async () => {
    recent = [];
    localStorage.setItem(
      "openidea.remote.recent",
      JSON.stringify([
        {
          target: { kind: "ssh", config: "workstation" },
          path: "/home/dev/git/openidea_all",
          name: "openidea_all",
          host: "dev@dev-workstation.local",
          openedAtMs: 200,
        },
        {
          target: { kind: "iroh", host: "abcd1234" },
          path: "/home/dev/git/openidea_all",
          name: "openidea_all",
          host: "dev-workstation",
          openedAtMs: 100,
        },
      ]),
    );
    await renderWelcome();
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0]!.querySelector('[data-remote-badge][data-remote-kind="ssh"]')).not.toBeNull();
    expect(within(options[0]!).getByText("SSH")).toBeTruthy();
    expect(options[1]!.querySelector('[data-remote-badge][data-remote-kind="iroh"]')).not.toBeNull();
    expect(within(options[1]!).getByText("P2P")).toBeTruthy();

    const search = screen.getByLabelText("Search projects");
    fireEvent.change(search, { target: { value: "p2p" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(within(screen.getAllByRole("option")[0]!).getByText("P2P")).toBeTruthy();
  });
});

describe("Welcome › navigation", () => {
  it("lists Plugins only when the plugins settings page is contributed, and embeds it", async () => {
    await renderWelcome();
    expect(screen.queryByRole("button", { name: "Plugins" })).toBeNull();
    const dispose = registerSettingsPage({ id: "plugins", title: "Plugins", component: () => <div>plugin page</div> });
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Plugins" }));
    expect(screen.getByText("plugin page")).toBeTruthy();
    act(() => dispose());
    expect(screen.getByRole("button", { name: "Projects" }).getAttribute("aria-current")).toBe("page");
  });

  it("updates the navigation and selected page name when the language changes", async () => {
    const dispose = registerSettingsPage({ id: "plugins", title: "Plugins", component: () => null });
    try {
      await renderWelcome();
      const nav = screen.getByRole("navigation", { name: "Welcome" });
      expect(within(nav).getByRole("button", { name: "Projects" })).toBeVisible();
      await act(() => setLocale("zh"));
      for (const name of ["项目", "自定义", "插件"]) {
        const button = within(nav).getByRole("button", { name });
        fireEvent.click(button);
        expect(button).toHaveAttribute("aria-current", "page");
        expect(screen.getByRole("region", { name })).toBeVisible();
      }
    } finally {
      act(() => dispose());
      await act(() => setLocale("en"));
    }
  });

  it("Customize writes the global settings keys", async () => {
    await renderWelcome();
    fireEvent.click(screen.getByRole("button", { name: "Customize" }));
    fireEvent.click(screen.getByRole("radio", { name: "Purple" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Sync with OS" }));
    await act(async () => {});
    expect(settingsSet).toHaveBeenCalledWith("global", "appearance.accent", '"#955ae0"');
    expect(settingsSet).toHaveBeenCalledWith("global", "appearance.syncWithOs", "true");
  });
});

describe("helpers", () => {
  it("maps list keys", () => {
    const items = filterRecent([p("a", "/a"), p("b", "/b")], "");
    expect(
      handleListKey({ key: "ArrowDown", metaKey: false, shiftKey: false }, { items, current: 0, caretAtEnd: true }),
    ).toEqual({
      kind: "move",
      index: 1,
    });
    expect(
      handleListKey({ key: "Delete", metaKey: false, shiftKey: false }, { items, current: 1, caretAtEnd: false }),
    ).toBeNull();
    expect(
      handleListKey({ key: "Delete", metaKey: false, shiftKey: false }, { items, current: 1, caretAtEnd: true }),
    ).toMatchObject({
      kind: "remove",
      match: { project: { path: "/b" } },
    });
    expect(
      handleListKey({ key: "Enter", metaKey: false, shiftKey: false }, { items: [], current: 0, caretAtEnd: true }),
    ).toBeNull();
  });

  it("derives the Customize view from partial settings", () => {
    expect(customizeView(null)).toMatchObject({
      theme: "light",
      syncWithOs: false,
      fontSize: 13,
      keymap: "intellij-macos",
    });
    expect(
      customizeView({
        appearance: { theme: "system", useCustomFont: true, uiFontSize: 15 },
        keymap: "vscode-macos",
      } as Settings),
    ).toMatchObject({ theme: "light", syncWithOs: true, fontSize: 15, keymap: "vscode-macos" });
    expect(customizeView({ appearance: { uiFontSize: 15 } } as Settings).fontSize).toBe(13);
  });
});
