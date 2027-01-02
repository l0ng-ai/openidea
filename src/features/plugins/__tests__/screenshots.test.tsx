import { expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PluginScreenshot } from "@/bindings";

const h = vi.hoisted(() => ({
  commands: { pluginScreenshots: vi.fn(), pluginMarketScreenshots: vi.fn() },
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, ...h.commands } };
});

import { Screenshots } from "../Screenshots";

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
const shot = (alt: string): PluginScreenshot => ({ mime: "image/png", data: btoa(alt), alt, altLocales: {} });
const market = (hash: string, count = 2) => ({ kind: "market" as const, id: "acme.shots", hash, count });

it("opens a screenshot larger, moves with the arrow keys and gives the focus back", async () => {
  h.commands.pluginMarketScreenshots.mockResolvedValue(ok([shot("Tool window"), shot("Settings")]));
  render(<Screenshots source={market("a")} />);
  const user = userEvent.setup();
  const first = await screen.findByRole("button", { name: "Tool window" });
  first.focus();
  await user.keyboard("{Enter}");
  const dialog = await screen.findByRole("dialog", { name: "Screenshots" });
  expect(dialog).toHaveTextContent("1 of 2");
  expect(screen.getByRole("button", { name: "Next Screenshot" })).toHaveFocus();
  await user.keyboard("{ArrowRight}");
  expect(dialog).toHaveTextContent("Settings");
  expect(dialog).toHaveTextContent("2 of 2");
  await user.keyboard("{ArrowRight}");
  expect(dialog).toHaveTextContent("2 of 2");
  await user.keyboard("{Home}");
  expect(dialog).toHaveTextContent("1 of 2");
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(first).toHaveFocus());
});

it("reads a listing's screenshots once", async () => {
  h.commands.pluginMarketScreenshots.mockClear().mockResolvedValue(ok([shot("Once")]));
  const { unmount } = render(<Screenshots source={market("b", 1)} />);
  await screen.findByRole("button", { name: "Once" });
  unmount();
  render(<Screenshots source={market("b", 1)} />);
  expect(screen.getByRole("button", { name: "Once" })).toBeVisible();
  expect(h.commands.pluginMarketScreenshots).toHaveBeenCalledTimes(1);
});

it("leaves the page as it is when there are none or they can't be read", async () => {
  h.commands.pluginScreenshots.mockResolvedValue(ok([]));
  const installed = render(
    <Screenshots source={{ kind: "installed", id: "acme.plain", version: "1.0.0", count: 1 }} />,
  );
  await waitFor(() => expect(h.commands.pluginScreenshots).toHaveBeenCalledWith("acme.plain"));
  expect(installed.container).toBeEmptyDOMElement();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  h.commands.pluginMarketScreenshots.mockResolvedValue({
    status: "error",
    error: { kind: "unavailable", message: "offline" },
  });
  const listed = render(<Screenshots source={market("c")} />);
  await waitFor(() => expect(listed.container).toBeEmptyDOMElement());
});
