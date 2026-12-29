import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MarketPlugin } from "@/bindings";
import { IpcError } from "@/platform/ipc";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { PluginsPage } from "../PluginsPage";
import { usePlugins } from "../store";

const MINUTE = 60_000;

const entry = (name: string) =>
  ({
    id: `acme.${name.toLowerCase()}`,
    name,
    version: "1.0.0",
    description: "",
    authors: [],
    publisher: "acme",
    download: "x.oiplugin",
    digest: "x",
    capabilities: [],
    engine: "^1.0",
    installed: null,
    compatible: true,
  }) as MarketPlugin;

/** The marketplace read again, as the test answers it. */
let reads: { answer(...names: string[]): void; fail(message: string): void }[];
let readAt: number;

beforeEach(() => {
  reads = [];
  readAt = Date.now() - 5.5 * MINUTE;
  setPluginsBackend({
    ...createMemoryPluginsBackend([], []),
    marketUrl: async () => "https://plugins.example/index.json",
    marketReadAt: async () => readAt,
    market: (refresh) =>
      refresh
        ? new Promise((resolve, reject) =>
            reads.push({
              answer: (...names) => {
                readAt = Date.now();
                resolve(names.map(entry));
              },
              fail: (message) => reject(new IpcError({ kind: "unavailable", message })),
            }),
          )
        : Promise.resolve([entry("Kept")]),
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setPluginsBackend(null);
  usePlugins.setState({
    market: null,
    marketUrl: null,
    marketError: null,
    marketReadAt: null,
    marketRefreshing: false,
    plugins: [],
  });
});

const rescan = () => screen.getByRole("button", { name: "Rescan Plugins" });
const listed = () => screen.getByRole("list", { name: "Available plugins" });

it("says when the marketplace was read, and shows a rescan until it is done", async () => {
  const user = userEvent.setup();
  render(<PluginsPage />);
  expect(await screen.findByText("Last updated: 5 min ago")).toBeInTheDocument();
  await user.click(screen.getByRole("tab", { name: "Installed" }));
  expect(screen.getByText("Last checked 5 min ago")).toBeInTheDocument();
  await user.click(screen.getByRole("tab", { name: "Marketplace" }));

  act(() => rescan().focus());
  await user.keyboard("{Enter}");
  expect(screen.getByText("Updating…")).toBeInTheDocument();
  // Busy rather than disabled, which would drop the keyboard focus.
  expect(rescan()).toHaveAttribute("aria-busy", "true");
  expect(rescan()).toHaveFocus();
  // The only spinner: one that came and went before the gear would push the buttons aside.
  expect(screen.queryByRole("status", { name: "Loading plugins" })).not.toBeInTheDocument();
  await user.keyboard("{Enter}");
  expect(reads).toHaveLength(1);
  // The list stays usable meanwhile.
  expect(within(listed()).getByText("Kept")).toBeInTheDocument();

  act(() => reads[0]!.answer("Kept", "Fresh"));
  expect(await screen.findByText("Last updated: Moments ago")).toBeInTheDocument();
  expect(within(listed()).getByText("Fresh")).toBeInTheDocument();
  expect(rescan()).not.toHaveAttribute("aria-busy");
});

it("keeps the list when the marketplace can't be read, and tries again", async () => {
  const user = userEvent.setup();
  render(<PluginsPage />);
  await screen.findByText("Last updated: 5 min ago");
  await user.click(rescan());
  act(() => reads[0]!.fail("https://plugins.example/index.json: no answer in time"));
  // The reason fits; the address is in the tooltip.
  expect(await screen.findByText("Update failed: no answer in time")).toHaveAttribute(
    "title",
    "https://plugins.example/index.json: no answer in time",
  );
  expect(within(listed()).getByText("Kept")).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Rescan Plugins" }));
  expect(screen.getByText("Updating…")).toBeInTheDocument();
  act(() => reads[1]!.answer("Kept"));
  expect(await screen.findByText("Last updated: Moments ago")).toBeInTheDocument();
});

it("grows older while the page stays open, without being read out", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  readAt = Date.now();
  render(<PluginsPage />);
  const status = await screen.findByText("Last updated: Moments ago");
  expect(status).toHaveAttribute("aria-live", "polite");
  act(() => void vi.advanceTimersByTime(3 * MINUTE));
  await waitFor(() => expect(status).toHaveTextContent("Last updated: 3 min ago"));
  expect(status).toHaveAttribute("aria-live", "off");
});
