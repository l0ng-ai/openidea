import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { PhoneGate } from "./PhoneGate";
import { phoneConnect, phoneHostConnect, phoneHostForget, phoneStatus } from "./route";

vi.mock("@tauri-apps/api/event", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/event")>()),
  listen: async () => () => {},
}));
vi.mock("./route", async (original) => ({
  ...(await original<typeof import("./route")>()),
  phoneStatus: vi.fn(),
  phoneConnect: vi.fn(),
  phoneHostConnect: vi.fn(),
  phoneHostForget: vi.fn(),
  routeToDesktop: vi.fn(),
}));

const desktops = [
  { id: "first-id", name: "Laptop" },
  { id: "other-id", name: "Laptop" },
];
const mount = () => render(<PhoneGate visible onPicking={vi.fn()} onOpened={vi.fn()} />);

beforeEach(() => {
  vi.mocked(phoneConnect).mockRejectedValue(new Error("offline"));
  vi.mocked(phoneHostConnect).mockRejectedValue(new Error("offline"));
});

afterEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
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
