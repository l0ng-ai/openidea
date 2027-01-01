import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useContext } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { executeAction } from "@/platform/actions";
import { usePairedHost } from "@/platform/hostCommands";
import { provideLeaveProjectGuard, useProject } from "@/platform/project";
import { projectLocation, remoteIconKey } from "@/platform/remote";
import { bootPhone } from "./boot";
import {
  canonicalizeWorkspaces,
  emptyCatalog,
  loadCatalog,
  projectAt,
  refreshProjects,
  rememberOpen,
  routeEntry,
  saveCatalog,
  visibleProjects,
  withHosts,
} from "./catalog";
import { lastPhoneProject } from "./project";
import { invokeOn, phoneConnect, phoneStatus, reopenOnPhone, type PhoneSession } from "./route";
import { useActiveWorkspace } from "@/platform/phoneWorkspace";
import { PhoneControls } from "@/workbench/mobile/store";
import { useApplyTheme } from "@/workbench/theme";
import { mountWindowRoot } from "../windowBoot";

vi.mock("../windowBoot", () => ({ mountWindowRoot: vi.fn() }));
vi.mock("../workbenchBoot", () => ({ initializeWorkbenchWindow: vi.fn(async () => Workbench) }));
vi.mock("./route", async (original) => ({
  ...(await original<typeof import("./route")>()),
  phoneStatus: vi.fn(),
  phoneConnect: vi.fn(),
  reopenOnPhone: vi.fn(),
  invokeOn: vi.fn(),
  releaseChannels: vi.fn(async () => null),
  cancelPhoneConnect: vi.fn(async () => null),
  routeToDesktop: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/event")>()),
  listen: async () => () => {},
}));

function Workbench() {
  useApplyTheme();
  const controls = useContext(PhoneControls)!;
  return (
    <>
      {controls.project}
      {controls.notices}
      <input aria-label="Draft" />
    </>
  );
}

const studio = { id: "one", name: "Studio", host: false, transport: "iroh" as const, link: null, connection: null };
const orbit = { ...studio, id: "two", name: "Orbit", host: true };
const path = "/work/app";
const data = { name: "app", root: path, displayName: "app", trusted: true, isGit: false, settings: {} as never };
const session = (id: string): PhoneSession => ({
  id,
  desktop: id === "one" ? "Studio" : "Orbit",
  connection: id === "one" ? 1 : 2,
  transport: "iroh",
  host: id === "two",
  commands: ["recent_projects", "open_project", "project_current"],
  home: "/",
  os: "linux",
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  useProject.setState({ project: null, settings: null });
  useActiveWorkspace.setState(useActiveWorkspace.getInitialState(), true);
  usePairedHost.setState(null, true);
});

async function launch(images?: (cmd: string, args: { path: string }) => Promise<string | undefined>) {
  const catalog = rememberOpen(emptyCatalog(), projectAt(studio, path));
  catalog.entries.push(projectAt(orbit, path));
  if (images) {
    catalog.entries.push(projectAt(studio, "/work/gone"));
    localStorage.setItem(remoteIconKey("iroh://one/work/gone"), "data:image/png;base64,AA==");
  }
  saveCatalog(catalog);
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [studio], hosts: [orbit], connected: false });
  vi.mocked(phoneConnect).mockImplementation(async (id) => {
    const connected = session(id);
    return images
      ? { ...connected, commands: [...connected.commands, "fs_read_image", "mobile_host_names"] }
      : connected;
  });
  vi.mocked(reopenOnPhone).mockResolvedValue(data);
  vi.mocked(invokeOn).mockImplementation(async (_session, cmd, args) => {
    if (cmd === "recent_projects") return [{ name: "app", path, openedAtMs: 1, branch: null }];
    return (await images?.(cmd, args as { path: string })) ?? data;
  });
  bootPhone();
  const App = vi.mocked(mountWindowRoot).mock.lastCall![0];
  render(<App />);
  const appBtn = await screen.findByRole("button", { name: /Open app on Studio/ });
  fireEvent.click(appBtn);
  const draft = await screen.findByLabelText("Draft");
  fireEvent.change(draft, { target: { value: "Not sent" } });
  return draft;
}

async function switchToOrbit() {
  await act(async () => {
    await executeAction("phone.projectsAndConnections");
  });
  const destination = await screen.findByRole("button", { name: /Open app on Orbit/ });
  expect(lastPhoneProject()).toBe(path);
  fireEvent.click(destination);
}

it("keeps the current project on failure, cancellation, late success and a declined leave guard", async () => {
  const draft = await launch();
  const guard = vi.fn().mockResolvedValue(false);
  const dispose = provideLeaveProjectGuard(guard);
  try {
    vi.mocked(reopenOnPhone).mockRejectedValueOnce(new Error("Orbit offline"));
    await switchToOrbit();
    await screen.findByText("Orbit offline");
    expect(guard).not.toHaveBeenCalled();
    expect(draft).toHaveValue("Not sent");
    let finish!: () => void;
    vi.mocked(reopenOnPhone).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(data);
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(reopenOnPhone).toHaveBeenCalledTimes(3));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => finish());
    expect(invokeOn).toHaveBeenCalledWith(expect.objectContaining({ connection: 2 }), "close_project");
    expect(guard).not.toHaveBeenCalled();
    await switchToOrbit();
    await waitFor(() => expect(guard).toHaveBeenCalledOnce());
    expect(useActiveWorkspace.getState().current?.hostName).toBe("Studio");
    expect(screen.getByLabelText("Draft")).toBe(draft);
    expect(draft).toHaveValue("Not sent");
    expect(lastPhoneProject()).toBe(path);
  } finally {
    dispose();
  }
});

it("shows a project's icon from its computer and forgets the icon of a project that is gone", async () => {
  const icon = "data:image/svg+xml;base64,PHN2Zy8+";
  const draft = await launch(async (cmd, args) => {
    if (cmd !== "fs_read_image") return undefined;
    if (args.path === `${path}/.idea/icon.svg`) return icon;
    throw { kind: "notFound", message: "missing", data: null };
  });
  await waitFor(() => expect(document.querySelector(`img[src="${icon}"]`)).not.toBeNull());
  expect(draft).toHaveValue("Not sent");
  expect(localStorage.getItem(remoteIconKey(`iroh://one${path}`))).toBe(icon);
  expect(localStorage.getItem(remoteIconKey("iroh://one/work/gone"))).toBeNull();
});

it("shows cached destinations during refresh and separates identical paths before switching back", async () => {
  await launch();
  const original = projectLocation(path);
  await switchToOrbit();
  await waitFor(() => expect(useActiveWorkspace.getState().current?.hostId).toBe("two"));
  expect(projectLocation(path)).not.toBe(original);
  expect(useActiveWorkspace.getState().previous?.hostId).toBe("one");
  await act(async () => {
    await executeAction("phone.previousWorkspace");
  });
  await waitFor(() => expect(useActiveWorkspace.getState().current?.hostId).toBe("one"));
  expect(projectLocation(path)).toBe(original);
  expect(reopenOnPhone).toHaveBeenCalledTimes(2);
  expect(invokeOn).toHaveBeenCalledWith(expect.objectContaining({ connection: 1 }), "project_current");
});

it("hides legacy endpoint IDs offline and picks up the desktop alias on Resume without changing routes", async () => {
  const peer = "ab".repeat(32);
  const remote = `iroh://${peer}${path}`;
  const cached = { ...projectAt(studio, remote), hostName: peer };
  saveCatalog(rememberOpen(emptyCatalog(), cached));
  const desktop = session(studio.id);
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [studio], hosts: [], connected: false });
  vi.mocked(phoneConnect).mockResolvedValue({ ...desktop, commands: [...desktop.commands, "mobile_host_names"] });
  vi.mocked(reopenOnPhone).mockResolvedValue(data);
  vi.mocked(invokeOn).mockImplementation(async (_, cmd) => {
    if (cmd === "recent_projects") return [{ name: "app", path: remote, openedAtMs: 1, branch: null }];
    if (cmd === "mobile_host_names") return { ssh: {}, iroh: { [peer]: "lab-dell" } };
    throw new Error(`Unexpected command: ${cmd}`);
  });
  bootPhone();
  const App = vi.mocked(mountWindowRoot).mock.lastCall![0];
  render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: /Open app/ }));
  expect(await screen.findByLabelText("Draft")).toBeVisible();
  expect(reopenOnPhone).toHaveBeenCalledWith(expect.objectContaining({ id: studio.id }), remote);
  await waitFor(() =>
    expect(loadCatalog().entries[0]).toMatchObject({ hostName: "lab-dell", key: cached.key, path: remote }),
  );
  const saved = loadCatalog();
  expect(saved.entries[0]).toMatchObject({ hostName: "lab-dell", key: cached.key, path: remote });
  const older = refreshProjects(saved, desktop, [projectAt(studio, remote)], new Set());
  expect(older.entries[0]?.hostName).toBe("lab-dell");
});

it("allows retry after workbench startup fails without treating a partially opened view as the current one", async () => {
  const { initializeWorkbenchWindow } = await import("../workbenchBoot");
  vi.mocked(initializeWorkbenchWindow).mockRejectedValueOnce(new Error("Workbench load failed"));
  saveCatalog(rememberOpen(emptyCatalog(), projectAt(studio, path)));
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [studio], hosts: [], connected: false });
  vi.mocked(phoneConnect).mockResolvedValue(session("one"));
  vi.mocked(reopenOnPhone).mockResolvedValue(data);
  vi.mocked(invokeOn).mockImplementation(async (_session, cmd) =>
    cmd === "recent_projects" ? [{ name: "app", path, openedAtMs: 1, branch: null }] : null,
  );
  bootPhone();
  const App = vi.mocked(mountWindowRoot).mock.lastCall![0];
  render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: /Open app on Studio/ }));
  await screen.findByText("Workbench load failed");
  expect(useActiveWorkspace.getState().current).toBeNull();
  expect(useProject.getState().project).toBeNull();
  expect(invokeOn).toHaveBeenCalledWith(expect.objectContaining({ connection: 1 }), "close_project");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByLabelText("Draft")).toBeVisible();
  expect(reopenOnPhone).toHaveBeenCalledTimes(2);
});

it("groups only verified alternate routes, including after reopening a folder and after the host changes", () => {
  const direct = { ...projectAt(orbit, path), pinned: true };
  const via = projectAt(studio, `ssh://vm${path}`);
  const first = rememberOpen(emptyCatalog(), routeEntry(emptyCatalog(), direct, "original"));
  const both = rememberOpen(first, routeEntry(first, via, "original"));
  saveCatalog(both);
  const saved = loadCatalog();
  expect(visibleProjects(saved)).toMatchObject([{ hostId: studio.id, pinned: true }]);
  expect(routeEntry(saved, projectAt(studio, via.path), "original").key).toBe(direct.key);
  const moved = rememberOpen(saved, routeEntry(saved, via, "different"));
  expect(visibleProjects(moved)).toHaveLength(2);
  expect(visibleProjects(moved).find((w) => w.hostId === orbit.id)?.key).toBe(direct.key);
});

it("drops retired desktop SSH routes and never resumes a relay from a direct server", () => {
  const retired = { ...studio, id: "ssh:old", transport: "ssh" as const };
  const direct = { ...orbit, id: "ssh:server", transport: "ssh" as const };
  const remote = `ssh://build${path}`;
  const cached = [
    projectAt(retired, path),
    projectAt(retired, remote),
    projectAt(direct, remote),
    projectAt(orbit, `iroh://build${path}`),
    projectAt(studio, remote),
    projectAt(direct, path),
  ];
  const catalog = withHosts(
    { ...emptyCatalog(), entries: cached },
    { desktops: [retired, studio], hosts: [orbit, direct], connected: false },
  );
  expect(catalog.hosts.map((h) => h.id)).toEqual([studio.id, orbit.id, direct.id]);
  expect(catalog.entries.map((entry) => [entry.hostId, entry.path])).toEqual([
    [studio.id, remote],
    [direct.id, path],
  ]);
});

it("keeps the light theme across connection switches and cold relaunch while the OS prefers dark", async () => {
  const light = { ...data, settings: { appearance: { theme: "light" } } as never };
  const catalog = rememberOpen(emptyCatalog(), projectAt(studio, path));
  catalog.entries.push(projectAt(orbit, path));
  saveCatalog(catalog);
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [studio], hosts: [orbit], connected: false });
  vi.mocked(phoneConnect).mockImplementation(async (id) => session(id));
  vi.mocked(reopenOnPhone).mockResolvedValue(light);
  vi.mocked(invokeOn).mockImplementation((_session, cmd) =>
    cmd === "recent_projects"
      ? Promise.resolve([{ name: "app", path, openedAtMs: 1, branch: null }])
      : Promise.resolve(light),
  );
  bootPhone();
  const App = vi.mocked(mountWindowRoot).mock.lastCall![0];
  const first = render(<App />);
  // Fresh install with no saved startup theme follows the OS dark preference.
  expect(document.documentElement.dataset.theme).toBe("dark");
  fireEvent.click(await screen.findByRole("button", { name: /Open app on Studio/ }));
  await screen.findByLabelText("Draft");
  await waitFor(() => expect(document.documentElement.dataset.theme).toBe("light"));
  await switchToOrbit();
  await waitFor(() => expect(useActiveWorkspace.getState().current?.hostId).toBe("two"));
  expect(document.documentElement.dataset.theme).toBe("light");
  await act(async () => {
    await executeAction("phone.previousWorkspace");
  });
  await waitFor(() => expect(useActiveWorkspace.getState().current?.hostId).toBe("one"));
  expect(document.documentElement.dataset.theme).toBe("light");

  // Simulate closing and reopening the app: public/boot.js restores the saved light theme
  // from localStorage before bootPhone() runs, and the home screen must keep it.
  first.unmount();
  useProject.setState({ project: null, settings: null });
  useActiveWorkspace.setState(useActiveWorkspace.getInitialState(), true);
  bootPhone();
  const Relaunched = vi.mocked(mountWindowRoot).mock.lastCall![0];
  render(<Relaunched />);
  await screen.findByRole("button", { name: /Open app on Studio/ });
  expect(document.documentElement.dataset.theme).toBe("light");
});

it("deduplicates direct and bridged P2P routes by cryptographic endpoint ID without merging unverified SSH aliases", () => {
  const peerId = "cd".repeat(32);
  const directPeer = { id: peerId, name: "Orbit", host: true, transport: "iroh" as const };
  const sshPeer = { id: "ssh:box", name: "box", host: true, transport: "ssh" as const };
  const bridgedP2p = {
    ...projectAt(studio, `iroh://${peerId}/work/checkout-api`),
    hostName: "Orbit",
    open: true,
    pinned: true,
  };
  const directP2p = {
    ...projectAt(directPeer, "/work/checkout-api/", {
      name: "checkout-api",
      path: "/work/checkout-api/",
      branch: "main",
      openedAtMs: null,
    }),
    open: false,
  };
  const bridgedSsh = projectAt(studio, "ssh://box/work/api");
  const directSsh = projectAt(sshPeer, "/work/api");
  const hosts = [studio, directPeer, sshPeer];

  const collapsed = canonicalizeWorkspaces([bridgedP2p, directP2p, bridgedSsh, directSsh], hosts);
  expect(collapsed).toHaveLength(3);
  const p2pGroup = collapsed.find((g) => g.primary.name === "checkout-api")!;
  expect(p2pGroup.primary).toMatchObject({ hostId: peerId, via: undefined, open: true, pinned: true, branch: "main" });
  expect(p2pGroup.alternates).toEqual([bridgedP2p]);
  expect(p2pGroup.openTarget).toBe(bridgedP2p);

  const activeBridged = canonicalizeWorkspaces([bridgedP2p, directP2p], hosts, bridgedP2p);
  expect(activeBridged).toHaveLength(1);
  expect(activeBridged[0]!.primary).toMatchObject({ hostId: studio.id, via: "Studio" });
  expect(activeBridged[0]!.alternates).toEqual([directP2p]);
});

it("supports quick switching to the previous project via the workbench pill context menu", async () => {
  await launch();
  await switchToOrbit();
  await waitFor(() => expect(useActiveWorkspace.getState().current?.hostId).toBe("two"));
  const orbitPill = screen.getByRole("button", { name: /app · Orbit · P2P/ });
  fireEvent.contextMenu(orbitPill);
  const quickMenu = await screen.findByRole("dialog", { name: "app" });
  expect(quickMenu).toBeVisible();
  fireEvent.click(screen.getByRole("menuitem", { name: "Switch to app" }));
  await waitFor(() => expect(useActiveWorkspace.getState().current?.hostId).toBe("one"));
});
