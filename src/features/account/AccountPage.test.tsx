import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { IdeEvent, AccountProfile } from "@/bindings";

const h = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  openUrl: vi.fn(async (_url: string) => {}),
  commands: {
    accountProfile: vi.fn(),
    accountSignIn: vi.fn(),
    accountSignOut: vi.fn(),
    accountSessions: vi.fn(),
    accountSessionRevoke: vi.fn(),
    accountExport: vi.fn(),
    accountDelete: vi.fn(),
    cancelRequest: vi.fn(async () => {}),
  },
}));
vi.mock("@/platform/openUrl", () => ({ openExternalUrl: h.openUrl }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: { ...real.commands, ...h.commands },
    onIdeEvent: (type: IdeEvent["type"], cb: () => void) => {
      if (type === "accountChanged") h.listeners.add(cb);
      return () => h.listeners.delete(cb);
    },
  };
});

import { useI18n } from "@/platform/i18n";
import { MessagesHost } from "@/workbench/messages";
import { AccountPage } from "./AccountPage";

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
const fail = (kind: string, message: string) => ({
  status: "error" as const,
  error: { kind, message },
});
const ann: AccountProfile = {
  id: "u1",
  displayName: "Ann",
  avatarUrl: null,
  banned: false,
  identities: [{ provider: "github", login: "ann" }],
};

beforeEach(() => {
  vi.clearAllMocks();
  h.listeners.clear();
  h.commands.accountProfile.mockResolvedValue(ok(null));
  h.commands.accountSignOut.mockResolvedValue(ok(null));
  h.commands.accountSessions.mockResolvedValue(
    ok([
      {
        id: "s1",
        deviceName: "Mac",
        createdAt: 1,
        lastUsedAt: Date.now(),
        current: true,
      },
      {
        id: "s2",
        deviceName: "Old PC",
        createdAt: 1,
        lastUsedAt: 1,
        current: false,
      },
    ]),
  );
});
afterEach(() => vi.restoreAllMocks());

it("signs in and shows the account once the backend reports it", async () => {
  let finish!: (r: unknown) => void;
  h.commands.accountSignIn.mockReturnValue(new Promise((r) => (finish = r)));
  render(<AccountPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Sign In with GitHub…" }));
  expect(screen.getByRole("status", { name: "Finish signing in in your web browser." })).toBeVisible();
  h.commands.accountProfile.mockResolvedValue(ok(ann));
  await act(async () => {
    finish(ok(null));
    h.listeners.forEach((l) => l());
  });
  expect(await screen.findByText("Ann")).toBeVisible();
  expect(screen.getByText("GitHub: ann")).toBeVisible();
});

it("opens the privacy policy in the user's language before signing in", async () => {
  render(<AccountPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Privacy Policy" }));
  expect(h.openUrl).toHaveBeenLastCalledWith("https://openidea.sh/en/policies/privacy");
  act(() => useI18n.setState({ locale: "zh" }));
  try {
    fireEvent.click(screen.getByRole("button", { name: /Privacy Policy|隐私政策/ }));
    expect(h.openUrl).toHaveBeenLastCalledWith("https://openidea.sh/zh/policies/privacy");
  } finally {
    act(() => useI18n.setState({ locale: "en" }));
  }
});

it("cancels a waiting sign-in without an error, also when the page closes", async () => {
  let finish!: (r: unknown) => void;
  h.commands.accountSignIn.mockImplementation(() => new Promise((r) => (finish = r)));
  const page = render(<AccountPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Sign In with GitHub…" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(h.commands.cancelRequest).toHaveBeenCalledWith(h.commands.accountSignIn.mock.calls[0]![0]);
  await act(async () => finish(fail("cancelled", "cancelled")));
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Sign In with GitHub…" }));
  page.unmount();
  expect(h.commands.cancelRequest).toHaveBeenLastCalledWith(h.commands.accountSignIn.mock.calls[1]![0]);
});

it("signs another computer out, not this one", async () => {
  h.commands.accountProfile.mockResolvedValue(ok(ann));
  h.commands.accountSessionRevoke.mockResolvedValue(ok(null));
  render(<AccountPage />);
  const row = (await screen.findByText("Mac")).closest("li")!;
  expect(within(row).queryByRole("button")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Sign out Old PC" }));
  await waitFor(() => expect(h.commands.accountSessions).toHaveBeenCalledTimes(2));
  expect(h.commands.accountSessionRevoke).toHaveBeenCalledWith("s2");
});

it("asks before deleting the account", async () => {
  h.commands.accountProfile.mockResolvedValue(ok(ann));
  h.commands.accountDelete.mockResolvedValue(ok(null));
  render(
    <>
      <AccountPage />
      <MessagesHost />
    </>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Delete Account…" }));
  const dialog = await screen.findByRole("alertdialog").catch(() => screen.getByRole("dialog"));
  expect(h.commands.accountDelete).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete Account" }));
  await waitFor(() => expect(h.commands.accountDelete).toHaveBeenCalled());
});

it("offers another try and signing out when the service can't be reached", async () => {
  h.commands.accountProfile.mockResolvedValueOnce(fail("io", "Can't reach the OpenIDEA service"));
  render(<AccountPage />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach the OpenIDEA service");
  expect(screen.getByRole("button", { name: "Sign Out" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Try Again" }));
  expect(await screen.findByRole("button", { name: "Sign In with GitHub…" })).toBeVisible();
});
