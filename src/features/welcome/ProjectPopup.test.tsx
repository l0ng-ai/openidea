import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { OpenProject, RecentProject, RecentProjectGroup } from "@/platform/ipc";
import { remoteLocation } from "@/platform/remote";

const wsl = { kind: "wsl", distro: "Ubuntu-24.04" } as const;
let open: OpenProject[] = [];
let recent: RecentProject[] = [];
let groups: RecentProjectGroup[] = [];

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

import { ProjectPopup } from "./ProjectPopup";

const project = (name: string, at: number): RecentProject => ({
  path: `/w/${name}`,
  name,
  openedAtMs: at,
  branch: null,
});

beforeEach(() => {
  openRecent.mockClear();
});

describe("ProjectPopup", () => {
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
    expect(remoteRow.querySelector("[data-remote-badge]")).not.toBeNull();
    expect(remoteRow.querySelector('[data-remote-kind="wsl"]')?.textContent).toContain("WSL");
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
    expect(rows[0]!.querySelector('[data-remote-kind="ssh"]')?.textContent).toContain("SSH");
    expect(rows[1]!.querySelector("[data-remote-badge]")).toBeNull();
    expect(rows[1]!.querySelector("[data-remote-kind]")).toBeNull();
  });

  it("lists recent projects under the Welcome screen's groups, collapsed or not, then the ungrouped ones", async () => {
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
    await screen.findByText("Frontend");
    const text = screen.getByRole("listbox").textContent ?? "";
    const order = ["Recent Projects", "Frontend", "example-web", "Backend", "example-api", "loose"];
    expect(order.map((t) => text.indexOf(t))).toEqual([...order.map((t) => text.indexOf(t))].sort((a, b) => a - b));
    expect(order.every((t) => text.includes(t))).toBe(true);
    // The open project stays under Open Projects only.
    expect(within(screen.getByRole("listbox")).getAllByText("current")).toHaveLength(1);
    expect(screen.getAllByRole("option").map((o) => o.textContent)).not.toContain("Frontend");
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

  it("groups Recent Projects by host in MRU order while keeping Open Projects flat", async () => {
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
      "SSH·devbox",
      "/srv/openidea_all",
      "/srv/gocommon",
      "Local",
      "~/git/gocommon",
      "~/git/superpowers",
      "SSH·mbp",
      "/Users/dev/gocommon",
    ];
    expect(order.every((t) => text.includes(t))).toBe(true);
    expect(order.map((t) => text.indexOf(t))).toEqual([...order.map((t) => text.indexOf(t))].sort((a, b) => a - b));
    // Rows inside a host group omit the duplicate per-row host pill; typing to filter flattens and restores it.
    const groupedRemote = within(list).getByText("/srv/openidea_all").closest('[role="option"]')!;
    expect(groupedRemote.querySelector('[data-remote-kind="ssh"]')).toBeNull();
    fireEvent.keyDown(list, { key: "g" });
    const searchedRemote = within(list).getByText("/srv/gocommon").closest('[role="option"]')!;
    expect(searchedRemote.querySelector('[data-remote-kind="ssh"]')?.textContent).toContain("devbox");
  });
});
