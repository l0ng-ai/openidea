import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const notify = vi.hoisted(() => vi.fn());
const desktop = vi.hoisted(() => vi.fn());
const windowOpenProject = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => false,
    callDesktop: desktop,
    nextRequestId: () => 4242,
    commands: {
      ...real.commands,
      recentProjects: async () => [],
      windowOpenProject,
      settingsGetGlobal: async () => ({
        vcs: { svn: { checkoutUrls: ["https://svn.example.com/repos/weather/trunk"] } },
      }),
    },
  };
});

vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify, expire: vi.fn() }),
}));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((line: string) => void) | null = null;
  },
}));

vi.mock("@/platform/dialog", () => ({ open: async () => "/work" }));

import { emitLocalIdeEvent } from "@/platform/ipc";
import { CloneDialog } from "../clone";
import { installCloneFinishedEvents } from "../cloneHandoff";
import { resetSvnLocationsForTests } from "../svnLocations";

beforeEach(() => {
  resetSvnLocationsForTests();
  localStorage.setItem("openidea.vcs.cloneParent", "/work");
  // The checkout runs until it is cancelled.
  desktop.mockImplementation((command: string) =>
    command === "svn_checkout" ? new Promise(() => {}) : Promise.resolve(),
  );
});
afterEach(() => {
  localStorage.clear();
  desktop.mockReset();
  notify.mockReset();
  windowOpenProject.mockClear();
});

/** Picks the saved location, then Check Out › SVN Checkout Options › OK. */
async function startCheckout() {
  fireEvent.click(screen.getByLabelText("Version control"));
  fireEvent.click(await screen.findByRole("option", { name: "Subversion" }));
  fireEvent.click(await screen.findByText("https://svn.example.com/repos/weather/trunk"));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check Out" })));
  const options = screen.getByRole("dialog", { name: "SVN Checkout Options" });
  await act(async () => fireEvent.click(within(options).getByRole("button", { name: "OK" })));
}

describe("Get from Version Control › Subversion", () => {
  it("checks out under a request its Cancel stops, with svn's progress lines", async () => {
    render(<CloneDialog onClose={() => {}} initialUrl="" />);
    await startCheckout();
    const checkout = desktop.mock.calls.find(([command]) => command === "svn_checkout");
    expect(checkout?.[1]).toMatchObject({ request: 4242, url: "https://svn.example.com/repos/weather/trunk" });
    expect(checkout?.[1].onOutput).toBeDefined();
    // svn's lines show as they come.
    act(() => checkout?.[1].onOutput.onmessage("A weather/README.txt\n"));
    expect(await screen.findByText("A weather/README.txt")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(desktop).toHaveBeenCalledWith("cancel_request", { id: 4242 });
  });

  it("moves checkout to the background without cancelling on Run in Background or closing", async () => {
    const onClose = vi.fn();
    const first = render(<CloneDialog onClose={onClose} initialUrl="" />);
    await startCheckout();

    fireEvent.click(screen.getByRole("button", { name: "Run in Background" }));
    expect(desktop).toHaveBeenCalledWith("vcs_clone_background", { request: 4242 });
    expect(desktop).not.toHaveBeenCalledWith("cancel_request", expect.anything());
    expect(onClose).toHaveBeenCalledTimes(1);
    first.unmount();

    // Closing with X / Escape also backgrounds instead of cancelling.
    desktop.mockClear();
    onClose.mockClear();
    render(<CloneDialog onClose={onClose} initialUrl="" />);
    await startCheckout();

    fireEvent.keyDown(screen.getByRole("dialog", { name: "Clone Repository" }), { key: "Escape" });
    expect(desktop).toHaveBeenCalledWith("vcs_clone_background", { request: 4242 });
    expect(desktop).not.toHaveBeenCalledWith("cancel_request", expect.anything());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("notifies with Open when a backgrounded checkout finishes", () => {
    const dispose = installCloneFinishedEvents();
    try {
      act(() =>
        emitLocalIdeEvent({
          type: "cloneFinished",
          request: 4242,
          dest: "/work/weather",
          vcs: "subversion",
          error: null,
          cancelled: false,
        }),
      );
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "info",
          title: "Checked out weather",
          body: "/work/weather",
          actions: [expect.objectContaining({ label: "Open" })],
        }),
      );
    } finally {
      dispose();
    }
  });
});
