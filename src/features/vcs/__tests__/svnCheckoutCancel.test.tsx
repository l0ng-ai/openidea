import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const desktop = vi.hoisted(() => vi.fn());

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
      settingsGetGlobal: async () => ({
        vcs: { svn: { checkoutUrls: ["https://svn.example.com/repos/weather/trunk"] } },
      }),
    },
  };
});

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((line: string) => void) | null = null;
  },
}));

vi.mock("@/platform/dialog", () => ({ open: async () => "/work" }));

import { CloneDialog } from "../clone";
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
});

describe("Get from Version Control › Subversion", () => {
  it("checks out under a request its Cancel stops, with svn's progress lines", async () => {
    render(<CloneDialog onClose={() => {}} initialUrl="" />);
    fireEvent.click(screen.getByLabelText("Version control"));
    fireEvent.click(await screen.findByRole("option", { name: "Subversion" }));
    fireEvent.click(await screen.findByText("https://svn.example.com/repos/weather/trunk"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check Out" })));
    const options = screen.getByRole("dialog", { name: "SVN Checkout Options" });
    await act(async () => fireEvent.click(within(options).getByRole("button", { name: "OK" })));
    const checkout = desktop.mock.calls.find(([command]) => command === "svn_checkout");
    expect(checkout?.[1]).toMatchObject({ request: 4242, url: "https://svn.example.com/repos/weather/trunk" });
    expect(checkout?.[1].onOutput).toBeDefined();
    // svn's lines show as they come.
    act(() => checkout?.[1].onOutput.onmessage("A weather/README.txt\n"));
    expect(await screen.findByText("A weather/README.txt")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(desktop).toHaveBeenCalledWith("cancel_request", { id: 4242 });
  });
});
