import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import type { DotnetStatus, GlobalJson, Sdk } from "@/platform/ipc";

const mocks = vi.hoisted(() => ({ status: vi.fn(), pin: vi.fn() }));
const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: { ...actual.commands, sdkDotnetStatus: mocks.status, sdkDotnetPin: mocks.pin },
  };
});

import { DotnetPage } from "../languages/DotnetPage";

const sdk = (version: string, dir = "/usr/local/share/dotnet/sdk"): Sdk => ({
  path: `${dir}/${version}`,
  name: `.NET ${version}`,
  version,
  source: "dotnet",
  home: null,
  extra: null,
});
const file = (more: Partial<GlobalJson>): GlobalJson => ({
  path: "/work/app/global.json",
  inProject: true,
  error: null,
  version: null,
  rollForward: null,
  ...more,
});
const SDKS = [sdk("11.0.100-rc.1.26425.101"), sdk("10.0.401"), sdk("10.0.401", "/work/app/.dotnet/sdk")];

function page(status: Partial<DotnetStatus>) {
  mocks.status.mockReturnValue(
    ok({ found: true, sdks: SDKS, effective: "10.0.401", globalJson: null, ...status } satisfies DotnetStatus),
  );
  useProject.setState({ project: { root: "/work/app", name: "app" } as never });
  render(<DotnetPage />);
}
const alerts = () => screen.queryAllByRole("alert").map((alert) => alert.textContent);
const combo = () => screen.getByRole("button", { name: "SDK version" });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe(".NET settings page", () => {
  it("shows the SDK in use, every installed one, and offers each version once", async () => {
    page({});
    await waitFor(() => expect(combo()).toHaveTextContent("Not pinned"));
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "11.0.100-rc.1.26425.101 · /usr/local/share/dotnet/sdk",
      "10.0.401 · /usr/local/share/dotnet/sdk",
      "10.0.401 · /work/app/.dotnet/sdk",
    ]);
    expect(alerts()).toEqual([]);
    fireEvent.click(combo());
    expect(await screen.findAllByRole("option")).toHaveLength(2);
  });

  it("pins the chosen version and asks dotnet again", async () => {
    mocks.pin.mockReturnValue(ok(null));
    page({});
    await waitFor(() => expect(combo()).toBeEnabled());
    fireEvent.click(combo());
    fireEvent.click((await screen.findAllByRole("option"))[1]!);
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
    expect(mocks.pin).toHaveBeenCalledWith("10.0.401");
  });

  it("calls out a pinned version that is not installed, with and without roll forward", async () => {
    page({ effective: null, globalJson: file({ version: "8.0.100", rollForward: "disable" }) });
    await waitFor(() => expect(combo()).toHaveTextContent("8.0.100 (not installed)"));
    expect(alerts()).toEqual([
      "global.json asks for 8.0.100, which is not installed.",
      "No installed SDK satisfies global.json.",
    ]);
    expect(screen.getByText("rollForward: disable")).toBeInTheDocument();
    cleanup();
    page({ globalJson: file({ version: "8.0.100", rollForward: "latestMajor" }) });
    await waitFor(() =>
      expect(alerts()).toEqual([
        "global.json asks for 8.0.100, which is not installed.",
        "dotnet rolls forward to 10.0.401.",
      ]),
    );
  });

  it("does not offer to rewrite a global.json that does not parse", async () => {
    page({ globalJson: file({ error: "expected value at line 1 column 3" }) });
    await waitFor(() =>
      expect(alerts()).toEqual([
        "global.json is not valid JSON, so dotnet ignores it or fails to start: expected value at line 1 column 3",
      ]),
    );
    expect(combo()).toBeDisabled();
    // Newer SDKs fail to start on it: the parse error is the only reason given.
    cleanup();
    page({ effective: null, globalJson: file({ error: "trailing comma" }) });
    await waitFor(() =>
      expect(alerts()).toEqual([
        "global.json is not valid JSON, so dotnet ignores it or fails to start: trailing comma",
      ]),
    );
  });

  it("says so when a parent folder's global.json applies", async () => {
    page({ globalJson: file({ path: "/work/global.json", inProject: false, version: "10.0.401" }) });
    expect(await screen.findByText(/From a parent folder/)).toBeInTheDocument();
  });

  it.each([
    [{ found: false, sdks: [], effective: null }, "dotnet was not found on PATH."],
    [{ sdks: [], effective: null }, "dotnet lists no SDK. Install the .NET SDK."],
  ])("explains a missing toolchain %#", async (status, message) => {
    page(status);
    await waitFor(() => expect(alerts()).toEqual([message]));
    expect(combo()).toBeDisabled();
  });

  it("keeps the failure of a pin on screen", async () => {
    mocks.pin.mockReturnValue(Promise.resolve({ status: "error", error: { kind: "io", message: "read-only file" } }));
    page({});
    await waitFor(() => expect(combo()).toBeEnabled());
    fireEvent.click(combo());
    fireEvent.click((await screen.findAllByRole("option"))[0]!);
    await waitFor(() => expect(alerts()).toEqual([expect.stringContaining("read-only file")]));
  });

  it("asks for a project", () => {
    useProject.setState({ project: null });
    render(<DotnetPage />);
    expect(screen.getByText("Open a project to see its .NET SDK.")).toBeInTheDocument();
    expect(mocks.status).not.toHaveBeenCalled();
  });
});
