import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useProject } from "@/platform/project";
import { commands } from "@/platform/ipc";
import { forgetPhoneProject } from "./project";
import { PhoneGate } from "./PhoneGate";
import { allowHost, phoneConnect, phoneDisconnect, phoneHostConnect, phoneHostForget, phoneStatus } from "./route";

const events = vi.hoisted(() => new Map<string, () => void>());
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/event")>()),
  listen: async (name: string, listener: () => void) => {
    events.set(name, listener);
    return () => {
      if (events.get(name) === listener) events.delete(name);
    };
  },
}));
vi.mock("./route", async (original) => ({
  ...(await original<typeof import("./route")>()),
  allowHost: vi.fn(),
  phoneStatus: vi.fn(),
  phoneDisconnect: vi.fn(),
  phoneConnect: vi.fn(),
  phoneHostConnect: vi.fn(),
  phoneHostForget: vi.fn(),
  routeToDesktop: vi.fn(),
}));

const desktops = [
  { id: "first-id", name: "Laptop" },
  { id: "other-id", name: "Laptop" },
];
const mount = () => render(<PhoneGate visible onOpened={vi.fn()} />);

beforeEach(() => {
  vi.mocked(phoneConnect).mockRejectedValue(new Error("offline"));
  vi.mocked(phoneHostConnect).mockRejectedValue(new Error("offline"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  sessionStorage.clear();
  useProject.setState({ project: null });
});

it("switches straight to the picker after reconnecting, even while the list is loading", async () => {
  const path = "/work/app";
  sessionStorage.setItem("openidea.phone.reconnect", "host:box");
  sessionStorage.setItem("openidea.phone.project", path);
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [], hosts: ["box"], connected: false });
  vi.mocked(phoneHostConnect).mockResolvedValue({
    id: "host",
    desktop: "box",
    host: true,
    commands: [],
    os: "linux",
    home: "/",
  });
  const open = vi.spyOn(commands, "openProject").mockResolvedValue({
    status: "ok",
    data: { root: path, name: "app", displayName: "app", trusted: true, isGit: false, settings: {} as never },
  });
  const recent = vi.spyOn(commands, "recentProjects").mockReturnValue(new Promise(() => {}));
  const onOpened = vi.fn(async () => rerender(gate(false)));
  const gate = (visible: boolean) => <PhoneGate visible={visible} onOpened={onOpened} />;
  const { rerender } = render(gate(true));
  await waitFor(() => expect(onOpened).toHaveBeenCalledOnce());
  forgetPhoneProject();
  rerender(gate(true));
  expect(recent).toHaveBeenCalledOnce();
  expect(screen.getByRole("heading", { name: "Projects" })).toBeTruthy();
  expect(screen.queryByText("Opening the project…")).toBeNull();
  expect(open).toHaveBeenCalledExactlyOnceWith(path);
});

it("waits for a choice and connects only to the selected desktop even when names match", async () => {
  vi.mocked(phoneStatus).mockResolvedValue({ desktops, hosts: ["box"], connected: false });
  sessionStorage.setItem("openidea.phone.host", "box");
  sessionStorage.setItem("openidea.phone.project", "/work/old");
  mount();
  await screen.findByText("Last used · first-id");
  expect(phoneConnect).not.toHaveBeenCalled();
  expect(phoneHostConnect).not.toHaveBeenCalled();
  expect(sessionStorage.getItem("openidea.phone.project")).toBeNull();
  const row = screen.getByText("other-id").parentElement!.parentElement!;
  fireEvent.click(within(row).getByRole("button", { name: "Connect" }));
  expect(phoneConnect).toHaveBeenCalledExactlyOnceWith("other-id");
  fireEvent.click(await screen.findByRole("button", { name: "Back" }));
  expect(screen.getByText("Connections")).toBeTruthy();
  expect(phoneConnect).toHaveBeenCalledOnce();
});

async function desktopWithRecentHost() {
  const path = "ssh://box/work/app";
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: desktops.slice(0, 1), hosts: [], connected: false });
  vi.mocked(phoneConnect).mockResolvedValueOnce({
    id: "first-id",
    desktop: "Laptop",
    host: false,
    commands: [],
    os: "macos",
    home: "/",
  });
  vi.spyOn(commands, "recentProjects")
    .mockResolvedValueOnce([{ path, name: "app", branch: null, missing: false, openedAtMs: 1 }])
    .mockResolvedValue([]);
  const open = vi.spyOn(commands, "openProject");
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
  const allow = await screen.findByRole("button", { name: "Allow" });
  return { allow, open, path };
}

it("connects directly after allowing a recent SSH host without opening the desktop project", async () => {
  const { allow, open, path } = await desktopWithRecentHost();
  vi.mocked(allowHost).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce("box");
  vi.mocked(phoneHostConnect).mockResolvedValue({
    id: "host",
    desktop: "box",
    host: true,
    commands: [],
    os: "linux",
    home: "/",
  });
  fireEvent.click(allow);
  await screen.findByText("offline");
  expect(phoneHostConnect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  await screen.findByRole("button", { name: "Forget This Host" });
  expect(phoneHostConnect).toHaveBeenCalledExactlyOnceWith("box");
  expect(allowHost).toHaveBeenCalledWith(path);
  expect(open).not.toHaveBeenCalled();
});

it("does not interrupt a project that started opening during SSH setup", async () => {
  const { allow, open, path } = await desktopWithRecentHost();
  let finish!: (name: string) => void;
  vi.mocked(allowHost).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  open.mockReturnValueOnce(new Promise(() => {}));
  fireEvent.click(allow);
  fireEvent.click(screen.getByText("app"));
  expect(open).toHaveBeenCalledWith(path);
  await act(async () => finish("box"));
  expect(phoneHostConnect).not.toHaveBeenCalled();
});

it("does not switch to a host after leaving the picker during SSH setup", async () => {
  const { allow } = await desktopWithRecentHost();
  let finish!: (name: string) => void;
  vi.mocked(allowHost).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  fireEvent.click(allow);
  fireEvent.click(screen.getByRole("button", { name: "Pair with Another Computer" }));
  await act(async () => finish("box"));
  expect(screen.getByText("Pair with Your Computer")).toBeTruthy();
  expect(phoneHostConnect).not.toHaveBeenCalled();
});

it("offers a saved direct host even without a paired computer", async () => {
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [], hosts: ["box"], connected: false });
  mount();
  await screen.findByText("Direct Connections");
  expect(phoneHostConnect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await screen.findByText("offline");
  expect(phoneHostConnect).toHaveBeenCalledExactlyOnceWith("box");
  expect(phoneConnect).not.toHaveBeenCalled();
});

it("starts with pairing when there are no saved connections", async () => {
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [], hosts: [], connected: false });
  mount();
  await screen.findByText("Pair with Your Computer");
  expect(phoneConnect).not.toHaveBeenCalled();
});

it("refreshes connections and reports a host forget failure after disconnecting", async () => {
  vi.mocked(phoneStatus)
    .mockResolvedValueOnce({ desktops: [], hosts: ["box"], connected: false })
    .mockResolvedValue({ desktops, hosts: [], connected: false });
  vi.mocked(phoneHostConnect).mockResolvedValue({
    id: "host",
    desktop: "box",
    host: true,
    commands: [],
    os: "linux",
    home: "/",
  });
  vi.mocked(phoneHostForget).mockRejectedValue(new Error("Cannot save hosts"));
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
  fireEvent.click(await screen.findByRole("button", { name: "Forget This Host" }));
  await screen.findByText("Cannot save hosts");
  expect(screen.getByText("Connections")).toBeTruthy();
  expect(screen.queryByText("Direct Connections")).toBeNull();
  expect(screen.getAllByRole("button", { name: "Connect" })).toHaveLength(2);
});

async function pickProject() {
  vi.mocked(phoneStatus).mockResolvedValue({ desktops, hosts: [], connected: false });
  vi.mocked(phoneConnect).mockResolvedValue({
    id: "first-id",
    desktop: "Laptop",
    host: false,
    commands: [],
    os: "macos",
    home: "/",
  });
  vi.spyOn(commands, "recentProjects").mockResolvedValue([
    { name: "app", path: "/work/app", branch: null, openedAtMs: 1 },
    { name: "other", path: "/work/other", branch: null, openedAtMs: 2 },
  ]);
  const data = {
    root: "/work/app",
    name: "app",
    displayName: "app",
    trusted: true,
    isGit: false,
    settings: {} as never,
  };
  const open = vi.spyOn(commands, "openProject").mockResolvedValue({ status: "ok", data });
  function App() {
    const visible = useProject((s) => !s.project);
    return <PhoneGate visible={visible} onOpened={async (project) => useProject.setState({ project })} />;
  }
  render(<App />);
  fireEvent.click((await screen.findAllByRole("button", { name: "Connect" }))[0]!);
  await screen.findByText("app");
  return { open, data };
}

it.each(["offline", "disconnected", "resume"])(
  "returns to a usable picker on %s without reopening the project",
  async (loss) => {
    const { open } = await pickProject();
    fireEvent.click(screen.getByText("app"));
    await waitFor(() => expect(useProject.getState().project).toBeTruthy());
    await act(async () => {
      if (loss === "offline") window.dispatchEvent(new Event("offline"));
      if (loss === "disconnected") events.get("phone://disconnected")!();
      if (loss === "resume") document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(screen.getByRole("heading", { name: "Projects" })).toBeTruthy();
    expect(sessionStorage.getItem("openidea.phone.project")).toBeNull();
    expect(screen.getByText("other")).toBeTruthy();
    expect(phoneDisconnect).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    expect(phoneConnect).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Connections" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Connect" })[1]!);
    expect(phoneConnect).toHaveBeenLastCalledWith("other-id");
  },
);

it("ignores an open that finishes after going offline and lets the user choose another project", async () => {
  const { open, data } = await pickProject();
  let finish!: () => void;
  open.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ status: "ok", data });
      }),
  );
  fireEvent.click(screen.getByText("app"));
  fireEvent(window, new Event("offline"));
  expect(useProject.getState().project).toBeNull();
  expect(sessionStorage.getItem("openidea.phone.project")).toBeNull();
  open.mockResolvedValueOnce({ status: "ok", data: { ...data, root: "/work/other" } });
  fireEvent.click(screen.getByText("other"));
  await waitFor(() => expect(useProject.getState().project?.root).toBe("/work/other"));
  expect(phoneConnect).toHaveBeenCalledTimes(2);
  await act(async () => finish());
  expect(useProject.getState().project?.root).toBe("/work/other");
  expect(sessionStorage.getItem("openidea.phone.project")).toBe("/work/other");
});

it("can cancel a stalled reconnect and ignores its late success", async () => {
  await pickProject();
  fireEvent(window, new Event("offline"));
  let finish!: () => void;
  vi.mocked(phoneConnect).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () =>
          resolve({ id: "first-id", desktop: "Laptop", host: false, commands: [], os: "macos", home: "/" });
      }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await act(async () => finish());
  expect(screen.getByRole("heading", { name: "Connections" })).toBeTruthy();
  expect(screen.getAllByRole("button", { name: "Connect" })).toHaveLength(2);
});
