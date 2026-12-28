import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useProject } from "@/platform/project";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { useActiveWorkspace } from "@/platform/phoneWorkspace";
import { listProjects, projectAt } from "./catalog";
import { usePhoneRecovery } from "./session";
import { PhoneRecoveryBanner } from "./PhoneRecoveryBanner";
import { PhoneGate } from "./PhoneGate";
import {
  allowHost,
  phoneConnect,
  phoneDisconnect,
  phoneForget,
  phoneNetworkChange,
  phonePair,
  phoneStatus,
  previewPairing,
  reopenOnPhone,
  routeToDesktop,
} from "./route";

const events = vi.hoisted(() => new Map<string, (event: { payload: number }) => void>());
const disconnected = () => events.get("phone://disconnected")!({ payload: 1 });
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/event")>()),
  listen: async (name: string, listener: (event: { payload: number }) => void) => {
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
  phoneForget: vi.fn(),
  phonePair: vi.fn(),
  previewPairing: vi.fn(),
  cancelPhoneConnect: vi.fn(async () => null),
  phoneNetworkChange: vi.fn(async () => null),
  invokeOn: vi.fn(async () => null),
  releaseChannels: vi.fn(async () => null),
  routeToDesktop: vi.fn(),
  reopenOnPhone: vi.fn(),
}));

vi.mock("./catalog", async (original) => ({
  ...(await original<typeof import("./catalog")>()),
  listProjects: vi.fn(),
}));
const saved = { transport: "iroh" as const, connection: null, link: null };
const desktops = [
  { ...saved, id: "first-id", name: "Laptop" },
  { ...saved, id: "other-id", name: "Laptop" },
];
const box = { ...saved, id: "host", name: "box" };
const desktop = {
  id: "first-id",
  desktop: "Laptop",
  transport: "iroh" as const,
  host: false,
  commands: ["mobile_host_allow"],
  connection: 1,
  os: "macos",
  home: "/",
};
const server = { ...desktop, id: "host", desktop: "box", host: true, os: "linux", commands: [] };
const mount = () => render(<PhoneGate visible onOpened={vi.fn()} />);

beforeEach(() => {
  vi.mocked(phoneConnect).mockRejectedValue(new Error("offline"));
  vi.mocked(listProjects).mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  sessionStorage.clear();
  localStorage.clear();
  useActiveWorkspace.setState(useActiveWorkspace.getInitialState(), true);
  useProject.setState({ project: null });
});

it("waits for a choice and connects only to the selected desktop even when names match", async () => {
  vi.mocked(phoneStatus).mockResolvedValue({ desktops, hosts: [box], connected: false });
  sessionStorage.setItem("openidea.phone.host", "box");
  sessionStorage.setItem("openidea.phone.project", "/work/old");
  mount();
  fireEvent.click(await screen.findByRole("button", { name: /Connections…/ }));
  expect(phoneConnect).not.toHaveBeenCalled();
  expect(sessionStorage.getItem("openidea.phone.project")).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: /^Laptop · other-id/ }));
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  expect(phoneConnect).toHaveBeenCalledExactlyOnceWith("other-id");
  const alert = await screen.findByRole("alert");
  fireEvent.click(within(alert).getByRole("button", { name: "Back" }));
  expect(screen.getByRole("heading", { name: "Laptop · other-id" })).toBeVisible();
  expect(phoneConnect).toHaveBeenCalledOnce();
});

async function desktopWithRecentHost(scheme = "ssh", hosts: (typeof box)[] = []) {
  const path = `${scheme}://box/work/app`;
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: desktops.slice(0, 1), hosts, connected: false });
  vi.mocked(phoneConnect).mockImplementation(async (id) => (id === box.id ? server : desktop));
  vi.mocked(listProjects).mockImplementationOnce(async (host) => [projectAt(host, path)]);
  const open = vi.mocked(reopenOnPhone);
  mount();
  fireEvent.click(await screen.findByRole("button", { name: /Connections…/ }));
  fireEvent.click(await screen.findByRole("button", { name: /^Laptop/ }));
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await waitFor(() => expect(listProjects).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(await screen.findByRole("button", { name: /Actions for app/ }));
  const allow = await screen.findByRole("menuitem", { name: "Connect without Laptop" });
  return { allow, open, path };
}

it.each(["ssh", "iroh"])(
  "connects directly after granting access to a desktop's %s remote without opening its project",
  async (scheme) => {
    const { allow, open, path } = await desktopWithRecentHost(scheme);
    vi.mocked(allowHost).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(box.id);
    vi.mocked(phoneStatus).mockResolvedValue({ desktops, hosts: [box], connected: true });
    fireEvent.click(allow);
    await screen.findByText("offline");
    expect(phoneConnect).not.toHaveBeenCalledWith(box.id);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(phoneConnect).toHaveBeenLastCalledWith(box.id));
    expect(allowHost).toHaveBeenCalledWith(desktop, path, "box");
    expect(open).not.toHaveBeenCalled();
  },
);

it("replaces a scanned name in the picker when granting an SSH alias for the same host", async () => {
  const { allow } = await desktopWithRecentHost("ssh", [{ ...box, name: "build-box" }]);
  vi.mocked(allowHost).mockResolvedValueOnce(box.id);
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: desktops.slice(0, 1), hosts: [box], connected: false });
  fireEvent.click(allow);
  await waitFor(() => expect(phoneConnect).toHaveBeenLastCalledWith(box.id));
  fireEvent.click(screen.getByRole("button", { name: /Connections…/ }));
  expect(await screen.findByRole("button", { name: /^box/ })).toBeVisible();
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
  await waitFor(() => expect(allowHost).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByText("app"));
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: desktop.id }), path);
  await act(async () => finish("box"));
  expect(phoneConnect).not.toHaveBeenCalledWith("box");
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
  await waitFor(() => expect(allowHost).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: /Connections…/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Add Connection" }));
  await act(async () => finish("box"));
  expect(screen.getByText("Pair a computer or server")).toBeVisible();
  expect(phoneConnect).not.toHaveBeenCalledWith("box");
});

it("offers a saved direct host even without a paired computer", async () => {
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [], hosts: [box], connected: false });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: /Connections…/ }));
  expect(phoneConnect).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: /^box/ }));
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await screen.findByText("offline");
  expect(phoneConnect).toHaveBeenCalledExactlyOnceWith(box.id);
});

it("can cancel or explicitly start a stopped server from a saved SSH connection", async () => {
  const saved = { ...box, transport: "ssh" as const };
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [], hosts: [saved], connected: false });
  vi.mocked(phoneConnect)
    .mockRejectedValueOnce({ kind: "sshNotRunning" })
    .mockRejectedValueOnce({ kind: "sshNotRunning" })
    .mockResolvedValueOnce({ ...server, transport: "ssh" });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: /Connections…/ }));
  fireEvent.click(await screen.findByRole("button", { name: /^box/ }));
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
  expect(phoneConnect).toHaveBeenCalledExactlyOnceWith(box.id);
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  fireEvent.click(await screen.findByRole("button", { name: "Start Server and Connect" }));
  await waitFor(() => expect(phoneConnect).toHaveBeenLastCalledWith(box.id, true));
});

it("forgets a revoked host from the failed connection screen", async () => {
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [], hosts: [box], connected: false });
  vi.mocked(phoneConnect).mockRejectedValueOnce(new Error("this device is not paired"));
  vi.mocked(phoneForget).mockResolvedValueOnce(null);
  mount();
  fireEvent.click(await screen.findByRole("button", { name: /Connections…/ }));
  fireEvent.click(await screen.findByRole("button", { name: /^box/ }));
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await screen.findByText("this device is not paired");
  fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "Delete Connection…" }));
  fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
  await screen.findByRole("button", { name: "Scan QR Code" });
  expect(phoneForget).toHaveBeenCalledExactlyOnceWith(box.id);
});

it("shows the remaining computers after deleting the last direct connection", async () => {
  const ssh = { ...box, id: "ssh:box", transport: "ssh" as const };
  vi.mocked(phoneStatus).mockResolvedValue({ desktops, hosts: [ssh], connected: false });
  vi.mocked(phoneForget).mockResolvedValueOnce(null);
  mount();
  fireEvent.click(await screen.findByRole("button", { name: /Connections…/ }));
  expect(screen.getByText("Paired Computers")).toBeVisible();
  expect(screen.getByText("Direct Connections")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /^box/ }));
  fireEvent.click(screen.getByRole("button", { name: "Delete Connection…" }));
  expect(await screen.findByText(/public key on the host/)).toBeVisible();
  expect(screen.queryByText(/unpair this phone/)).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
  expect(await screen.findByText("Paired Computers")).toBeVisible();
  expect(screen.queryByText("Direct Connections")).toBeNull();
  expect(phoneForget).toHaveBeenCalledExactlyOnceWith(ssh.id);
  expect(phoneConnect).not.toHaveBeenCalled();
});

it("starts with unified P2P pairing and contextual help when there are no saved connections", async () => {
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [], hosts: [], connected: false });
  mount();
  await screen.findByText("Pair a computer or server");
  expect(screen.getByRole("button", { name: "Scan QR Code" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Enter pairing code manually" })).toBeVisible();
  expect(screen.getByRole("button", { name: /Connect via SSH/ })).toBeVisible();
  expect(screen.queryByText("Join a Desktop")).toBeNull();
  expect(screen.queryByText("Through a Desktop")).toBeNull();
  expect(screen.queryByLabelText("Pairing code")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Where do I find my QR code?" }));
  const help = within(await screen.findByRole("dialog", { name: "Where do I find my QR code?" }));
  expect(help.getByText(/Tools › Pair Mobile Device/)).toBeVisible();
  expect(help.getByText("openidea-server --serve")).toBeVisible();
  expect(help.getByText("openidea-server pair")).toBeVisible();
  fireEvent.click(help.getByRole("button", { name: "Close" }));
  expect(phoneConnect).not.toHaveBeenCalled();
});

it("navigates directly to SSH setup from Add Connection without redundant P2P sub-pages", async () => {
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [desktops[0]!], hosts: [box], connected: false });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: /Connections…/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Add Connection" }));
  expect(screen.queryByRole("button", { name: /Through a Desktop/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /Join a Desktop/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Connect via SSH/ }));
  expect(await screen.findByRole("heading", { name: "Connect via SSH" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Scan QR Code" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByRole("button", { name: "Scan QR Code" })).toBeVisible();
  expect(phoneConnect).not.toHaveBeenCalled();
});

it("lists a newly scanned host under Direct Connections without pairing a desktop", async () => {
  vi.mocked(phoneStatus)
    .mockResolvedValueOnce({ desktops: [], hosts: [], connected: false })
    .mockResolvedValue({ desktops: [], hosts: [box], connected: false });
  vi.mocked(previewPairing).mockResolvedValueOnce({ id: box.id, name: box.name, deviceName: "iPhone" });
  vi.mocked(phonePair).mockResolvedValueOnce(server);
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Enter pairing code manually" }));
  fireEvent.change(await screen.findByLabelText("Pairing code"), { target: { value: "openidea-pair:example" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  const name = await screen.findByRole("textbox", { name: "Device name" });
  expect(name).toHaveValue("iPhone");
  fireEvent.change(name, { target: { value: "  Work phone  " } });
  fireEvent.click(await screen.findByRole("button", { name: "Pair" }));
  expect(phonePair).toHaveBeenCalledExactlyOnceWith("openidea-pair:example", "Work phone");
  fireEvent.click(await screen.findByRole("button", { name: /Connections…/ }));
  await screen.findByText("Direct Connections");
  expect(screen.queryByText("Paired Computers")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^box/ }));
  await act(async () => disconnected());
  fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
  await screen.findByText("offline");
  expect(phoneConnect).toHaveBeenCalledExactlyOnceWith(box.id);
});

it("refreshes connections and reports a host forget failure after disconnecting", async () => {
  vi.mocked(phoneStatus)
    .mockResolvedValueOnce({ desktops: [], hosts: [box], connected: false })
    .mockResolvedValue({ desktops, hosts: [], connected: false });
  vi.mocked(phoneForget).mockRejectedValue(new Error("Cannot save hosts"));
  mount();
  fireEvent.click(await screen.findByRole("button", { name: /Connections…/ }));
  fireEvent.click(await screen.findByRole("button", { name: /^box/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Delete Connection…" }));
  expect(phoneForget).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
  await screen.findByText("Cannot save hosts");
  expect(screen.getByText("Paired Computers")).toBeTruthy();
  expect(screen.queryByText("Direct Connections")).toBeNull();
});

async function pickProject(host: boolean | "ssh" = false, initialization?: Promise<void>) {
  const transport = host === "ssh" ? "ssh" : "iroh";
  vi.mocked(phoneStatus).mockResolvedValue({
    desktops: host ? [] : desktops,
    hosts: host ? [{ ...box, transport }] : [],
    connected: false,
  });
  vi.mocked(phoneConnect).mockResolvedValue(host ? { ...server, transport } : desktop);
  vi.mocked(listProjects).mockImplementation(async (h) => [projectAt(h, "/work/app"), projectAt(h, "/work/other")]);
  const data = {
    root: "/work/app",
    name: "app",
    displayName: "app",
    trusted: true,
    isGit: false,
    settings: {} as never,
  };
  const open = vi.mocked(reopenOnPhone).mockResolvedValue(data);
  function App() {
    const visible = useProject((s) => !s.project);
    return (
      <PhoneGate
        visible={visible}
        onOpened={async (project) => {
          await initialization;
          useProject.setState({ project });
        }}
      />
    );
  }
  render(
    <>
      <App />
      <PhoneRecoveryBanner />
    </>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /Connections…/ }));
  fireEvent.click(await screen.findByRole("button", { name: host ? /^box/ : /^Laptop · first-id/ }));
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await waitFor(() => expect(listProjects).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  await screen.findByText("app");
  return { open, data };
}

it("keeps the project list visible without accepting a second choice during initialization", async () => {
  let finish!: () => void;
  const ready = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const { data, open } = await pickProject(false, ready);
  fireEvent.click(screen.getByText("app"));
  await waitFor(() => expect(screen.getByText("app").closest("[inert]")).not.toBeNull());
  expect(screen.getByText("app")).toBeVisible();
  expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  fireEvent.keyDown(window, { key: "Escape" });
  await act(async () => finish());
  expect(useProject.getState().project).toBe(data);
  expect(open).toHaveBeenCalledOnce();
  expect(screen.queryByText("app")).toBeNull();
});

it.each(["offline", "disconnected", "resume", "host"])(
  "restores the same mounted project on %s without opening the picker",
  async (loss) => {
    const { open, data } = await pickProject(loss === "host");
    fireEvent.click(screen.getByText("app"));
    await waitFor(() => expect(useProject.getState().project).toBe(data));
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(loss !== "offline");
    await act(async () => {
      if (loss === "offline") window.dispatchEvent(new Event("offline"));
      if (loss === "disconnected") disconnected();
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
    // Losing only the remote behind a desktop keeps the phone's link to that desktop.
    expect(phoneDisconnect).toHaveBeenCalledTimes(loss === "host" ? 0 : 1);
    expect(open).toHaveBeenCalledTimes(2);
    expect(phoneConnect).toHaveBeenCalledTimes(2);
    expect(reopenOnPhone).toHaveBeenLastCalledWith(expect.objectContaining({ host: loss === "host" }), "/work/app");
  },
);

it("does not start a stopped SSH server on automatic recovery or network wake", async () => {
  const { data } = await pickProject("ssh");
  fireEvent.click(screen.getByText("app"));
  await waitFor(() => expect(useProject.getState().project).toBe(data));
  vi.mocked(phoneConnect).mockRejectedValueOnce({ kind: "sshNotRunning" });
  await act(async () => disconnected());
  const start = await screen.findByRole("button", { name: "Start Server and Connect" });
  fireEvent(window, new Event("online"));
  fireEvent(document, new Event("visibilitychange"));
  expect(phoneConnect).toHaveBeenCalledTimes(2);
  expect(phoneConnect).toHaveBeenLastCalledWith(box.id, false);
  fireEvent.click(start);
  await waitFor(() => expect(usePhoneRecovery.getState().current).toBeNull());
  expect(phoneConnect).toHaveBeenLastCalledWith(box.id, true);
  expect(useProject.getState().project).toBe(data);
});

it("retries a transient connection failure and refuses to route a different project", async () => {
  const { data } = await pickProject();
  fireEvent.click(screen.getByText("app"));
  await waitFor(() => expect(useProject.getState().project).toBe(data));
  vi.useFakeTimers();
  vi.mocked(phoneConnect).mockRejectedValueOnce(new Error("unreachable"));
  vi.mocked(reopenOnPhone).mockResolvedValueOnce({ ...data, root: "/work/other" });
  await act(async () => disconnected());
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
  expect(phoneConnect).toHaveBeenCalledOnce();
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
  act(() => disconnected());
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
  expect(reopenOnPhone).toHaveBeenCalledTimes(2);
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
  await act(async () => disconnected());
  act(() => usePhoneRecovery.getState().current!.leave());
  open.mockResolvedValueOnce({ ...data, root: "/work/other" });
  fireEvent.click(await screen.findByText("other"));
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
        finish = () => resolve(data);
      }),
  );
  fireEvent.click(screen.getByText("app"));
  fireEvent(window, new Event("offline"));
  expect(useProject.getState().project).toBeNull();
  expect(sessionStorage.getItem("openidea.phone.project")).toBeNull();
  open.mockResolvedValueOnce({ ...data, root: "/work/other" });
  fireEvent.click(screen.getByText("other"));
  await waitFor(() => expect(useProject.getState().project?.root).toBe("/work/other"));
  expect(phoneConnect).toHaveBeenCalledTimes(2);
  await act(async () => finish());
  expect(useProject.getState().project?.root).toBe("/work/other");
  expect(sessionStorage.getItem("openidea.phone.project")).toBe("/work/other");
});

it("can cancel a stalled reconnect and ignores its late success", async () => {
  await pickProject();
  fireEvent.click(screen.getByRole("button", { name: /Connections…/ }));
  fireEvent.click(await screen.findByRole("button", { name: /^Laptop · first-id/ }));
  await act(async () => disconnected());
  let finish!: () => void;
  vi.mocked(phoneConnect).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(desktop);
      }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await act(async () => finish());
  expect(screen.getByRole("button", { name: "Connect" })).toBeVisible();
});

it("notifies the phone endpoint on foreground resume and online events", async () => {
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [], hosts: [], connected: false });
  mount();
  await screen.findByRole("button", { name: "Scan QR Code" });
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(phoneNetworkChange).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(phoneNetworkChange).toHaveBeenCalledTimes(1);
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  expect(phoneNetworkChange).toHaveBeenCalledTimes(2);
});
