import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { HttpCookie } from "@/platform/ipc";

const jar = vi.hoisted(() => ({ cookies: [] as HttpCookie[] }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      httpCookies: vi.fn(async () => ({ status: "ok", data: jar.cookies })),
      httpCookieDelete: vi.fn(async () => ({ status: "ok", data: null })),
      httpCookiesClear: vi.fn(async () => ({ status: "ok", data: null })),
    },
  };
});

const { commands } = await import("@/platform/ipc");
const { HttpClientHeaderActions } = await import("./HttpClientView");

const cookie = (name: string, extra: Partial<HttpCookie> = {}): HttpCookie => ({
  name,
  value: `${name}-value`,
  domain: "localhost",
  hostOnly: true,
  path: "/",
  secure: false,
  httpOnly: false,
  expiresMs: null,
  ...extra,
});

function open() {
  render(<HttpClientHeaderActions />);
  fireEvent.click(screen.getByRole("button", { name: "Cookies" }));
}

beforeEach(() => {
  vi.clearAllMocks();
  jar.cookies = [cookie("session"), cookie("theme", { domain: "example.com", hostOnly: false, path: "/app" })];
});

it("lists the jar and deletes one cookie", async () => {
  open();
  const row = await screen.findByRole("row", { name: /theme/ });
  expect(row).toHaveTextContent("theme-value.example.com/appSession");
  expect(screen.getByRole("row", { name: /session-value/ })).toHaveTextContent("localhost");

  fireEvent.click(screen.getByRole("button", { name: "Delete theme" }));
  await waitFor(() => expect(screen.queryByText("theme-value")).toBeNull());
  expect(commands.httpCookieDelete).toHaveBeenCalledWith("theme", "example.com", "/app");
  expect(screen.getByText("session-value")).toBeInTheDocument();
});

it("clears the jar", async () => {
  open();
  await screen.findByText("session-value");
  fireEvent.click(screen.getByRole("button", { name: "Clear All" }));
  await screen.findByText("No cookies");
  expect(commands.httpCookiesClear).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "Clear All" })).toBeDisabled();
});

it("says so when there are none, and closes", async () => {
  jar.cookies = [];
  open();
  await screen.findByText("No cookies");
  fireEvent.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);
  await waitFor(() => expect(screen.queryByText("No cookies")).toBeNull());
});
