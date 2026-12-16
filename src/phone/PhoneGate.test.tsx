import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useProject } from "@/platform/project";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { usePhoneRecovery } from "./session";
import { PhoneRecoveryBanner } from "./PhoneRecoveryBanner";
import { PhoneGate } from "./PhoneGate";
import {
  allowHost,
  phoneConnect,
  phoneDisconnect,
  phoneHostConnect,
  phoneHostForget,
  phonePair,
  phoneStatus,
  reopenOnPhone,
  routeToDesktop,
} from "./route";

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
  phonePair: vi.fn(),
  routeToDesktop: vi.fn(),
  reopenOnPhone: vi.fn(),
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
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  sessionStorage.clear();
  useProject.setState({ project: null });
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

async function desktopWithRecentHost(hosts: string[] = []) {
  const path = "ssh://box/work/app";
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: desktops.slice(0, 1), hosts, connected: false });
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
  const row = (await screen.findByText("Laptop")).parentElement!.parentElement!;
  fireEvent.click(within(row).getByRole("button", { name: "Connect" }));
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

it("replaces a scanned name in the picker when Allow saves its SSH alias", async () => {
  const { allow } = await desktopWithRecentHost(["build-box"]);
  vi.mocked(allowHost).mockResolvedValueOnce("box");
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: desktops.slice(0, 1), hosts: ["box"], connected: false });
  vi.mocked(phoneHostConnect).mockRejectedValueOnce(new Error("offline"));
  fireEvent.click(allow);
  fireEvent.click(await screen.findByRole("button", { name: "Back" }));
  await screen.findByText("box");
  expect(screen.queryByText("build-box")).toBeNull();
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
  fireEvent.click(screen.getByRole("button", { name: "Pair with a Computer or Remote Host" }));
  await act(async () => finish("box"));
  expect(screen.getByText("Pair with a Computer or Remote Host")).toBeTruthy();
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

it("forgets a revoked host from the failed connection screen", async () => {
  vi.mocked(phoneStatus)
    .mockResolvedValueOnce({ desktops: [], hosts: ["box"], connected: false })
    .mockResolvedValue({ desktops: [], hosts: [], connected: false });
  vi.mocked(phoneHostConnect).mockRejectedValueOnce(new Error("this device is not paired"));
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
  await screen.findByText("this device is not paired");
  fireEvent.click(screen.getByRole("button", { name: "Forget This Host" }));
  expect(phoneHostForget).toHaveBeenCalledExactlyOnceWith("box");
  await screen.findByLabelText("Pairing code");
});

it("starts with pairing when there are no saved connections", async () => {
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [], hosts: [], connected: false });
  mount();
  await screen.findByText("Pair with a Computer or Remote Host");
  expect(phoneConnect).not.toHaveBeenCalled();
});

it("lists a newly scanned host under Direct Connections without pairing a desktop", async () => {
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [], hosts: [], connected: false });
  vi.mocked(phonePair).mockResolvedValueOnce({
    id: "id",
    desktop: "box",
    host: true,
    commands: [],
    os: "linux",
    home: "/",
  });
  vi.spyOn(commands, "recentProjects").mockResolvedValue([]);
  mount();
  fireEvent.change(await screen.findByLabelText("Pairing code"), { target: { value: "openidea-pair:example" } });
  fireEvent.click(screen.getByRole("button", { name: "Pair" }));
  fireEvent.click(await screen.findByRole("button", { name: "Connections" }));
  await screen.findByText("Direct Connections");
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await screen.findByText("offline");
  expect(phoneHostConnect).toHaveBeenCalledExactlyOnceWith("box");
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

async function pickProject(host = false) {
  vi.mocked(phoneStatus).mockResolvedValue({
    desktops: host ? [] : desktops,
    hosts: host ? ["box"] : [],
    connected: false,
  });
  vi.mocked(phoneHostConnect).mockResolvedValue({
    id: "host",
    desktop: "box",
    host: true,
    commands: [],
    os: "linux",
    home: "/",
  });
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
  vi.mocked(reopenOnPhone).mockResolvedValue(data);
  function App() {
    const visible = useProject((s) => !s.project);
    return <PhoneGate visible={visible} onOpened={async (project) => useProject.setState({ project })} />;
  }
  render(
    <>
      <App />
      <PhoneRecoveryBanner />
    </>,
  );
  fireEvent.click((await screen.findAllByRole("button", { name: "Connect" }))[0]!);
  await screen.findByText("app");
  return { open, data };
}

it.each(["offline", "disconnected", "resume", "host"])(
  "restores the same mounted project on %s without opening the picker",
  async (loss) => {
    const { open, data } = await pickProject(loss === "host");
    fireEvent.click(screen.getByText("app"));
    await waitFor(() => expect(useProject.getState().project).toBe(data));
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(loss !== "offline");
    await act(async () => {
      if (loss === "offline") window.dispatchEvent(new Event("offline"));
      if (loss === "disconnected") events.get("phone://disconnected")!();
      if (loss === "resume") document.dispatchEvent(new Event("visibilitychange"));
      if (loss === "host") emitLocalIdeEvent({ type: "remoteConnectionLost", host: "box", takenOver: false });
    });
    if (loss === "offline") {
      expect(usePhoneRecovery.getState().current?.phase).toBe("silent");
      expect(phoneConnect).toHaveBeenCalledOnce();
      online.mockReturnValue(true);
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
    }
    expect(usePhoneRecovery.getState().current).toBeNull();
    expect(useProject.getState().project).toBe(data);
    expect(sessionStorage.getItem("openidea.phone.project")).toBe("/work/app");
    expect(phoneDisconnect).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    expect(loss === "host" ? phoneHostConnect : phoneConnect).toHaveBeenCalledTimes(2);
    expect(reopenOnPhone).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ host: loss === "host" }),
      "/work/app",
    );
  },
);

it("retries a transient connection failure and refuses to route a different project", async () => {
  const { data } = await pickProject();
  fireEvent.click(screen.getByText("app"));
  await waitFor(() => expect(useProject.getState().project).toBe(data));
  vi.useFakeTimers();
  vi.mocked(phoneConnect).mockRejectedValueOnce(new Error("unreachable"));
  vi.mocked(reopenOnPhone).mockResolvedValueOnce({ ...data, root: "/work/other" });
  await act(async () => events.get("phone://disconnected")!());
  expect(phoneConnect).toHaveBeenCalledTimes(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(phoneConnect).toHaveBeenCalledTimes(3);
  expect(usePhoneRecovery.getState().current?.phase).toBe("failed");
  expect(useProject.getState().project).toBe(data);
  expect(routeToDesktop).toHaveBeenCalledOnce();
});

it("does not automatically take back a remote session from another window", async () => {
  const { data } = await pickProject(true);
  fireEvent.click(screen.getByText("app"));
  await waitFor(() => expect(useProject.getState().project).toBe(data));
  await act(async () => {
    emitLocalIdeEvent({ type: "remoteConnectionLost", host: "box", takenOver: true });
  });
  fireEvent(window, new Event("online"));
  expect(phoneHostConnect).toHaveBeenCalledOnce();
  expect(screen.getByText("Retry")).toBeTruthy();
  expect(useProject.getState().project).toBe(data);
});

it("offers a nonblocking hint, switch and retry as an outage continues", async () => {
  const { data } = await pickProject();
  fireEvent.click(screen.getByText("app"));
  await waitFor(() => expect(useProject.getState().project).toBe(data));
  vi.useFakeTimers();
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  vi.mocked(phoneConnect).mockReturnValueOnce(new Promise(() => {}));
  act(() => events.get("phone://disconnected")!());
  await tick(1999);
  expect(screen.queryByRole("status")).toBeNull();
  await tick(1);
  expect(screen.getByText("Reconnecting…")).toBeTruthy();
  expect(screen.queryByText("Switch Project…")).toBeNull();
  await tick(13000);
  expect(screen.getByText("Switch Project…")).toBeTruthy();
  await tick(15000);
  expect(screen.getByText("Retry")).toBeTruthy();
  expect(useProject.getState().project).toBe(data);
  await act(async () => usePhoneRecovery.getState().current!.retry());
  expect(usePhoneRecovery.getState().current).toBeNull();
  expect(useProject.getState().project).toBe(data);
  expect(reopenOnPhone).toHaveBeenCalledOnce();
});

it("ignores a late reopen once the user leaves recovery and picks another project", async () => {
  const { open, data } = await pickProject();
  fireEvent.click(screen.getByText("app"));
  await waitFor(() => expect(useProject.getState().project).toBe(data));
  let finish!: () => void;
  vi.mocked(reopenOnPhone).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = () => resolve(data);
    }),
  );
  await act(async () => events.get("phone://disconnected")!());
  act(() => usePhoneRecovery.getState().current!.leave());
  expect(screen.getByRole("heading", { name: "Projects" })).toBeTruthy();
  open.mockResolvedValueOnce({ status: "ok", data: { ...data, root: "/work/other" } });
  fireEvent.click(screen.getByText("other"));
  await waitFor(() => expect(useProject.getState().project?.root).toBe("/work/other"));
  await act(async () => finish());
  expect(useProject.getState().project?.root).toBe("/work/other");
  expect(usePhoneRecovery.getState().current).toBeNull();
});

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
