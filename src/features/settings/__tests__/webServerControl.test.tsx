import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type WebServerStatus } from "@/platform/ipc";
import { registerActions } from "@/platform/actions";
import { settingsActions } from "../actions";

const calls = {
  status: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  open: vi.fn(),
};

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    onIdeEvent: () => () => {},
    commands: {
      ...real.commands,
      webServerStatus: () => calls.status(),
      webServerStart: () => calls.start(),
      webServerStop: () => calls.stop(),
      webOpen: (...a: unknown[]) => calls.open(...a),
    },
  };
});

import { WEB_SERVER_PAGE } from "../pages/webServer";
import { Section } from "../components/Form";

const stopped: WebServerStatus = { running: false, host: null, port: null, url: null, error: null };
let current: WebServerStatus;

function section() {
  const option = WEB_SERVER_PAGE.sections!.find((s) => s.title === "Server")!.options.find(
    (o) => o.kind === "custom" && o.label === "Web UI server",
  );
  if (!option || option.kind !== "custom") throw new Error("Server section missing");
  render(
    <Section title="Server">
      <option.component />
    </Section>,
  );
  return screen.findByRole("region", { name: "Server" });
}

let disposeActions: (() => void) | null = null;

beforeEach(() => {
  // The page dispatches the real `webServer.start`/`webServer.stop` actions; without
  // them `executeAction` returns false and the IPC mocks below are never reached.
  disposeActions = registerActions(settingsActions(() => {}));
});

afterEach(() => {
  disposeActions?.();
  disposeActions = null;
  vi.clearAllMocks();
});

const ok = <T,>(data: T) => ({ status: "ok" as const, data });

it("shows the stopped state and starts the server from the button", async () => {
  current = { ...stopped };
  calls.status.mockImplementation(async () => ok(current));
  calls.start.mockImplementation(async () => {
    current = { running: true, host: "127.0.0.1", port: 8787, url: "http://127.0.0.1:8787/", error: null };
    return ok(current);
  });
  const group = await section();
  expect(await within(group).findByText("Stopped")).toBeTruthy();
  expect(within(group).queryByRole("button", { name: "Open in Browser" })).toBeNull();

  await userEvent.click(within(group).getByRole("button", { name: "Start Web Server" }));
  expect(calls.start).toHaveBeenCalledTimes(1);
  expect(await within(group).findByText("Running on http://127.0.0.1:8787/")).toBeTruthy();
  expect(within(group).getByRole("button", { name: "Stop Web Server" })).toBeTruthy();
  expect(within(group).getByRole("button", { name: "Open in Browser" })).toBeTruthy();
});

it("shows the failure message when a start is refused", async () => {
  current = { ...stopped };
  calls.status.mockImplementation(async () => ok(current));
  calls.start.mockRejectedValue(new Error("cannot bind 127.0.0.1:8787"));
  const group = await section();

  await userEvent.click(within(group).getByRole("button", { name: "Start Web Server" }));
  expect(await within(group).findByRole("alert")).toHaveTextContent("cannot bind 127.0.0.1:8787");
  expect(await within(group).findByText("Stopped")).toBeTruthy();
});

it("opens the running server in the browser and stops it", async () => {
  current = { running: true, host: "127.0.0.1", port: 8787, url: "http://127.0.0.1:8787/", error: null };
  calls.status.mockImplementation(async () => ok(current));
  calls.stop.mockImplementation(async () => {
    current = { ...stopped };
    return ok(null);
  });
  calls.open.mockImplementation(async () => ok(null));
  const group = await section();
  await within(group).findByText("Running on http://127.0.0.1:8787/");

  await userEvent.click(within(group).getByRole("button", { name: "Open in Browser" }));
  expect(calls.open).toHaveBeenCalledWith("http://127.0.0.1:8787/", null);

  await userEvent.click(within(group).getByRole("button", { name: "Stop Web Server" }));
  expect(calls.stop).toHaveBeenCalledTimes(1);
  expect(await within(group).findByText("Stopped")).toBeTruthy();
  expect(within(group).queryByRole("button", { name: "Open in Browser" })).toBeNull();
});
