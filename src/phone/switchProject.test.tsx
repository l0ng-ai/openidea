import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { executeAction } from "@/platform/actions";
import { commands } from "@/platform/ipc";
import { usePairedHost } from "@/platform/hostCommands";
import { provideLeaveProjectGuard, useProject } from "@/platform/project";
import { bootPhone } from "./boot";
import { lastPhoneProject } from "./project";
import { phoneConnect, phoneStatus } from "./route";
import { mountWindowRoot } from "../windowBoot";

vi.mock("../windowBoot", () => ({ mountWindowRoot: vi.fn() }));
vi.mock("../workbenchBoot", () => ({ initializeWorkbenchWindow: () => () => <div>Workbench</div> }));
vi.mock("./route", async (original) => ({
  ...(await original<typeof import("./route")>()),
  phoneStatus: vi.fn(),
  phoneConnect: vi.fn(),
  routeToDesktop: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/event")>()),
  listen: async () => () => {},
}));

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
  useProject.setState({ project: null, settings: null });
  usePairedHost.setState(null, true);
});

it("shows cached projects before the phone's detach or list refresh completes", async () => {
  const desktop = { id: "one", name: "Laptop" };
  vi.mocked(phoneStatus).mockResolvedValue({ desktops: [desktop], hosts: [], connected: true });
  const session = {
    id: desktop.id,
    desktop: desktop.name,
    host: false,
    commands: ["mobile_close_project"],
    home: "/",
    os: "macos",
  };
  vi.mocked(phoneConnect).mockResolvedValue(session);
  usePairedHost.setState(session, true);
  const list = vi
    .spyOn(commands, "recentProjects")
    .mockResolvedValueOnce([{ name: "app", path: "/app", branch: null, openedAtMs: 1 }])
    .mockReturnValue(new Promise(() => {}));
  const data = { name: "app", root: "/app", displayName: "app", trusted: true, isGit: false, settings: {} as never };
  vi.spyOn(commands, "openProject").mockResolvedValue({ status: "ok", data });
  let finish!: () => void;
  const close = vi.spyOn(commands, "closeProject").mockReturnValue(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  bootPhone();
  const App = vi.mocked(mountWindowRoot).mock.calls[0]![0];
  const view = render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
  fireEvent.click(await screen.findByText("app"));
  await screen.findByText("Workbench");
  const guard = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const dispose = provideLeaveProjectGuard(guard);
  try {
    await act(async () => {
      await executeAction("phone.projectsAndConnections");
    });
    expect(close).not.toHaveBeenCalled();
    expect(lastPhoneProject()).toBe("/app");
    expect(screen.getByText("Workbench")).toBeVisible();

    await act(async () => {
      await executeAction("phone.projectsAndConnections");
    });
    expect(close).toHaveBeenCalledOnce();
    expect(screen.getByText("app")).toBeVisible();
    expect(lastPhoneProject()).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByText("app"));
    await screen.findByText("Workbench");
    await act(async () => finish());
    expect(lastPhoneProject()).toBe("/app");
    expect(screen.getByText("Workbench")).toBeVisible();
  } finally {
    dispose();
    view.unmount();
  }
});
