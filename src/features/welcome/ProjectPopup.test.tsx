import { beforeEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { OpenProject, RecentProject, RecentProjectGroup } from "@/platform/ipc";
import { remoteLocation } from "@/platform/remote";

const writeClipboardText = vi.fn(async (_text: string) => {});
vi.mock("@/platform/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/clipboard")>()),
  writeClipboardText: (text: string) => writeClipboardText(text),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));

const wsl = { kind: "wsl", distro: "Ubuntu-24.04" } as const;
let open: OpenProject[] = [];
let recent: RecentProject[] = [];
let groups: RecentProjectGroup[] = [];

let refreshPhoneProjects: (() => void) | undefined;
vi.mock("@/phone/project", () => ({
  onPhoneProjectsChanged: (refresh: () => void) => {
    refreshPhoneProjects = refresh;
    return () => {
      refreshPhoneProjects = undefined;
    };
  },
}));

vi.mock("@/phone/route", () => ({
  phoneServes: () => true,
  phoneLink: async () => null,
}));

const openRecent = vi.fn();
vi.mock("./recent", async (importOriginal) => {
  const real = await importOriginal<typeof import("./recent")>();
  return { ...real, openRecent: (...a: unknown[]) => openRecent(...a) };
});

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      recentProjects: async () => recent,
      recentProjectGroups: async () => groups,
      windowOpenProjects: async () => ({ status: "ok", data: open }),
    },
  };
});
vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "/Users/me" }));

import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { usePlatform } from "@/platform/platformInfo";
import { ContextMenuHost, hideContextMenu } from "@/ui";
import { ProjectPopup } from "./ProjectPopup";

const project = (name: string, at: number): RecentProject => ({
  path: `/w/${name}`,
  name,
  openedAtMs: at,
  branch: null,
});

beforeEach(() => {
  openRecent.mockClear();
  writeClipboardText.mockClear();
  vi.mocked(revealItemInDir).mockClear();
});

describe("ProjectPopup", () => {
  it("refreshes an open phone picker when the desktop opens an SSH project", async () => {
    vi.stubEnv("VITE_OPENIDEA_PHONE", "1");
    open = [];
    recent = [project("local", 1)];
    const anchor = createRef<HTMLButtonElement>();
    const view = render(
      <>
        <button ref={anchor} />
        <ProjectPopup anchor={anchor} onClose={() => {}} />
      </>,
    );
    try {
      await screen.findByText("local");
      open = [{ name: "tauri", root: "/srv/tauri", current: false, remote: { kind: "ssh", config: "box" } }];
      recent = [...recent, { ...project("tauri", 2), path: "ssh://box/srv/tauri" }];
      await act(async () => refreshPhoneProjects?.());
      await screen.findByText("Open Projects");
      expect(screen.getAllByText("tauri")).toHaveLength(1);
      const user = userEvent.setup();
      const list = screen.getByRole("listbox");
      list.focus();
      await user.tab();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close Project" }));
      await user.tab({ shift: true });
      expect(document.activeElement).toBe(list);
      open = [];
      await act(async () => refreshPhoneProjects?.());
      expect(screen.queryByText("Open Projects")).toBeNull();
      fireEvent.click(await screen.findByText("tauri"));
      expect(openRecent).toHaveBeenCalledWith(recent[1], null);
    } finally {
      view.unmount();
      vi.unstubAllEnvs();
    }
  });

  it("lists remote windows under Open Projects, not again under Recent Projects", async () => {
    open = [
      { name: "FastAPIProject", root: "/root/projetos/FastAPIProject", current: true, remote: wsl },
      { name: "datahub-front", root: "/root/projetos/datahub-front", current: false, remote: wsl },
    ];
    recent = [
      {
        path: remoteLocation(wsl, "/root/projetos/FastAPIProject"),
        name: "FastAPIProject",
        openedAtMs: 2,
        branch: null,
      },
      { path: remoteLocation(wsl, "/root/projetos/datahub-front"), name: "datahub-front", openedAtMs: 1, branch: null },
      { path: remoteLocation(wsl, "/root/projetos/other"), name: "other", openedAtMs: 0, branch: null },
    ];
    const anchor = createRef<HTMLButtonElement>();
    render(
      <>
        <button ref={anchor} />
        <ProjectPopup anchor={anchor} onClose={() => {}} />
      </>,
    );
    await screen.findByText("Open Projects");
    const list = screen.getByRole("listbox");
    const text = list.textContent ?? "";
    expect(text.indexOf("Open Projects")).toBeLessThan(text.indexOf("FastAPIProject"));
    expect(text.indexOf("datahub-front")).toBeLessThan(text.indexOf("Recent Projects"));
    expect(text.indexOf("Recent Projects")).toBeLessThan(text.indexOf("other"));
    expect(within(list).getAllByText("FastAPIProject")).toHaveLength(1);
    const remoteRow = within(list).getByText("FastAPIProject").closest('[role="option"]')!;
    // WSL runs on this computer: its tag says it, not the remote badge.
    expect(remoteRow.querySelector("[data-remote-badge]")).toBeNull();
    expect(within(remoteRow as HTMLElement).getByText("WSL")).toBeInTheDocument();
    expect(remoteRow.textContent).toContain("Ubuntu-24.04:/root/projetos/FastAPIProject");
  });

  it("names the repository a worktree belongs to, next to its branch", async () => {
    open = [{ name: "tmp-a1b2", root: "/Users/me/tmp-a1b2", current: true, remote: null }];
    recent = [
      { path: "/Users/me/tmp-a1b2", name: "tmp-a1b2", openedAtMs: 2, branch: "fix", worktreeOf: "shop" },
      { path: "/Users/me/shop", name: "shop", openedAtMs: 1, branch: "main", worktreeOf: null },
    ];
    const anchor = createRef<HTMLButtonElement>();
    render(
      <>
        <button ref={anchor} />
        <ProjectPopup anchor={anchor} onClose={() => {}} />
      </>,
    );
    const worktree = (await screen.findByText("tmp-a1b2")).closest('[role="option"]')!;
    expect(worktree.textContent).toContain("fixWorktree of shop");
    expect(screen.getByText("main").closest('[role="option"]')!.textContent).not.toContain("Worktree of");
  });

  it("leaves local project avatars and rows free of remote badges", async () => {
    open = [
      { name: "same-name", root: "/home/me/same-name", current: false, remote: { kind: "ssh", config: "devbox" } },
      { name: "same-name", root: "/Users/me/same-name", current: true, remote: null },
    ];
    groups = [];
    recent = [];
    const anchor = createRef<HTMLButtonElement>();
    render(
      <>
        <button ref={anchor} />
        <ProjectPopup anchor={anchor} onClose={() => {}} />
      </>,
    );
    await screen.findByText("Open Projects");
    const rows = screen.getAllByRole("option").filter((r) => r.textContent?.includes("same-name"));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector("[data-remote-badge]")).not.toBeNull();
    expect(rows[0]!.textContent).toContain("devbox:/home/me/same-name");
    expect(rows[1]!.querySelector("[data-remote-badge]")).toBeNull();
  });

  it("lists recent projects in recency order regardless of Welcome groups", async () => {
    open = [{ name: "current", root: "/w/current", current: true, remote: null }];
    recent = [project("current", 9), project("example-web", 5), project("loose", 4), project("example-api", 3)];
    groups = [
      { name: "Frontend", paths: ["/w/example-web"], expanded: true },
      { name: "Backend", paths: ["/w/example-api", "/w/current"], expanded: false },
    ];
    const anchor = createRef<HTMLButtonElement>();
    render(
      <>
        <button ref={anchor} />
        <ProjectPopup anchor={anchor} onClose={() => {}} />
      </>,
    );
    await screen.findByText("Open Projects");
    await screen.findByText("Recent Projects");
    const text = screen.getByRole("listbox").textContent ?? "";
    const order = ["Recent Projects", "example-web", "loose", "example-api"];
    expect(order.map((t) => text.indexOf(t))).toEqual([...order.map((t) => text.indexOf(t))].sort((a, b) => a - b));
    expect(order.every((t) => text.includes(t))).toBe(true);
    // The open project stays under Open Projects only.
    expect(within(screen.getByRole("listbox")).getAllByText("current")).toHaveLength(1);
    expect(text).not.toContain("Frontend");
    expect(text).not.toContain("Backend");
  });

  it("opens a recent project in a new window with Shift or Ctrl, in this one with Alt", async () => {
    open = [{ name: "current", root: "/w/current", current: true, remote: null }];
    groups = [];
    recent = [project("current", 9), project("example-web", 5)];
    const anchor = createRef<HTMLButtonElement>();
    render(
      <>
        <button ref={anchor} />
        <ProjectPopup anchor={anchor} onClose={() => {}} />
      </>,
    );
    await screen.findByText("Recent Projects");
    const row = within(screen.getByRole("listbox")).getByText("example-web").closest('[role="option"]')!;
    const exampleWeb = expect.objectContaining({ path: "/w/example-web" });
    fireEvent.click(row, { shiftKey: true });
    expect(openRecent).toHaveBeenLastCalledWith(exampleWeb, "new");
    fireEvent.click(row, { ctrlKey: true });
    expect(openRecent).toHaveBeenLastCalledWith(exampleWeb, "new");
    fireEvent.click(row, { altKey: true });
    expect(openRecent).toHaveBeenLastCalledWith(exampleWeb, "same");
    // A plain click follows "Open project in".
    fireEvent.click(row);
    expect(openRecent).toHaveBeenLastCalledWith(exampleWeb, null);
  });

  it("gives the selected recent project the same choice with Enter", async () => {
    open = [{ name: "current", root: "/w/current", current: true, remote: null }];
    groups = [];
    recent = [project("current", 9), project("example-web", 5)];
    const anchor = createRef<HTMLButtonElement>();
    render(
      <>
        <button ref={anchor} />
        <ProjectPopup anchor={anchor} onClose={() => {}} />
      </>,
    );
    await screen.findByText("Recent Projects");
    const list = screen.getByRole("listbox");
    fireEvent.mouseMove(within(list).getByText("example-web").closest('[role="option"]')!);
    const exampleWeb = expect.objectContaining({ path: "/w/example-web" });
    fireEvent.keyDown(list, { key: "Enter", ctrlKey: true });
    expect(openRecent).toHaveBeenLastCalledWith(exampleWeb, "new");
    fireEvent.keyDown(list, { key: "Enter", altKey: true });
    expect(openRecent).toHaveBeenLastCalledWith(exampleWeb, "same");
    fireEvent.keyDown(list, { key: "Enter" });
    expect(openRecent).toHaveBeenLastCalledWith(exampleWeb, null);
  });

  it("keeps local and remote projects in a flat recency-ordered list with remote badges", async () => {
    const sshA = { kind: "ssh", config: "devbox" } as const;
    const sshB = { kind: "ssh", config: "mbp" } as const;
    open = [{ name: "openidea_all", root: "/Users/me/git/openidea_all", current: true, remote: null }];
    groups = [];
    recent = [
      { path: remoteLocation(sshA, "/srv/openidea_all"), name: "openidea_all", openedAtMs: 90, branch: null },
      { path: "/Users/me/git/gocommon", name: "gocommon", openedAtMs: 80, branch: "main" },
      { path: remoteLocation(sshB, "/Users/dev/gocommon"), name: "gocommon", openedAtMs: 70, branch: null },
      { path: remoteLocation(sshA, "/srv/gocommon"), name: "gocommon", openedAtMs: 60, branch: null },
      { path: "/Users/me/git/superpowers", name: "superpowers", openedAtMs: 50, branch: null },
    ];
    const anchor = createRef<HTMLButtonElement>();
    render(
      <>
        <button ref={anchor} />
        <ProjectPopup anchor={anchor} onClose={() => {}} />
      </>,
    );
    await screen.findByText("Recent Projects");
    const list = screen.getByRole("listbox");
    const text = list.textContent ?? "";
    const order = [
      "Open Projects",
      "Recent Projects",
      "devbox:/srv/openidea_all",
      "~/git/gocommon",
      "mbp:/Users/dev/gocommon",
      "devbox:/srv/gocommon",
      "~/git/superpowers",
    ];
    expect(order.every((t) => text.includes(t))).toBe(true);
    expect(order.map((t) => text.indexOf(t))).toEqual([...order.map((t) => text.indexOf(t))].sort((a, b) => a - b));
    expect(text).not.toContain("Local");
    const remoteRow = within(list).getByText("devbox:/srv/openidea_all").closest('[role="option"]')!;
    expect(remoteRow.querySelector("[data-remote-badge]")).not.toBeNull();
    const localRow = within(list).getByText("~/git/gocommon").closest('[role="option"]')!;
    expect(localRow.querySelector("[data-remote-badge]")).toBeNull();
    for (const key of "devbox") fireEvent.keyDown(list, { key });
    const matches = within(list).getAllByRole("option");
    expect(matches).toHaveLength(2);
    for (const row of matches) {
      expect(row.querySelector("[data-remote-badge]")).not.toBeNull();
      expect(row.querySelector("mark")?.textContent).toBe("devbox");
    }
  });

  it("gives an open project's menu its folder actions, colour and icon", async () => {
    open = [{ name: "acme", root: "/w/acme", current: true, remote: null }];
    recent = [];
    groups = [];
    const previous = usePlatform.getState().os;
    usePlatform.setState({ os: "windows" });
    const anchor = createRef<HTMLButtonElement>();
    render(
      <>
        <button ref={anchor} />
        <ProjectPopup anchor={anchor} onClose={() => {}} />
        <ContextMenuHost />
      </>,
    );
    try {
      await screen.findByText("Open Projects");
      const row = within(screen.getByRole("listbox")).getByText("acme").closest('[role="option"]')!;
      fireEvent.contextMenu(row, { clientX: 10, clientY: 10 });
      const menu = await screen.findByRole("menu");
      const labels = within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent);
      expect(labels).toEqual(["Show in Explorer", "Copy Path", "Change Project Color…", "Change Project Icon…"]);

      fireEvent.click(within(menu).getByRole("menuitem", { name: "Show in Explorer" }));
      await vi.waitFor(() => expect(revealItemInDir).toHaveBeenCalledExactlyOnceWith("/w/acme"));

      fireEvent.contextMenu(row, { clientX: 10, clientY: 10 });
      const reopened = await screen.findByRole("menu");
      fireEvent.click(within(reopened).getByRole("menuitem", { name: "Copy Path" }));
      expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith("/w/acme");
    } finally {
      hideContextMenu();
      usePlatform.setState({ os: previous });
    }
  });

  it("copies a remote open project's path without offering the local file manager or icon", async () => {
    open = [{ name: "remote", root: "/srv/remote", current: true, remote: { kind: "ssh", config: "box" } }];
    recent = [];
    groups = [];
    const anchor = createRef<HTMLButtonElement>();
    render(
      <>
        <button ref={anchor} />
        <ProjectPopup anchor={anchor} onClose={() => {}} />
        <ContextMenuHost />
      </>,
    );
    try {
      await screen.findByText("Open Projects");
      const row = within(screen.getByRole("listbox")).getByText("remote").closest('[role="option"]')!;
      fireEvent.contextMenu(row, { clientX: 10, clientY: 10 });
      const menu = await screen.findByRole("menu");
      const labels = within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent);
      expect(labels).toEqual(["Copy Path", "Change Project Color…"]);
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Copy Path" }));
      expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith("ssh://box/srv/remote");
    } finally {
      hideContextMenu();
    }
  });
});
