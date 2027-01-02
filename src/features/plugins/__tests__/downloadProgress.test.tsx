import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { InstallSet, MarketPlugin, UpdateProgress } from "@/bindings";
import { IpcError } from "@/platform/ipc";
import { provideNotificationService } from "@/workbench/contributions";
import { cancelTask, useTasks } from "@/workbench/tasks";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { PluginsPage } from "../PluginsPage";
import { downloadTaskId, installFromMarket, usePlugins } from "../store";

const MB = 1_048_576;

interface Download {
  progress(downloaded: number, total: number | null): void;
  finish(): void;
  fail(message: string): void;
  signal: AbortSignal;
}

let downloads: Map<string, Download>;
let notes: string[];
let previewed: string[];
let released: string[];

/** The marketplace with `Hello`; its downloads go as the test says. An aborted one rejects as cancelled. */
function market({ set, deaf }: { set?: Partial<InstallSet>; deaf?: boolean } = {}) {
  setPluginsBackend({
    ...createMemoryPluginsBackend([], []),
    marketUrl: async () => "https://plugins.example/index.json",
    market: async () => [
      {
        id: "acme.hello",
        name: "Hello",
        version: "1.0.0",
        description: "Says hello",
        authors: [],
        publisher: "acme",
        download: "hello.oiplugin",
        digest: "x",
        capabilities: [],
        engine: "^1.0",
        installed: null,
        compatible: true,
      } as MarketPlugin,
    ],
    marketInstallSet: async (id) => ({
      plugins: [{ id, name: id, version: "1.0.0", replaces: null }],
      optional: [],
      problem: null,
      ...set,
    }),
    marketDownload: (id, _version, onProgress, signal) =>
      new Promise((resolve, reject) => {
        const cancelled = () => reject(new IpcError({ kind: "cancelled", message: "cancelled" }));
        if (!deaf) signal.addEventListener("abort", cancelled);
        downloads.set(id, {
          progress: (downloaded, total) => onProgress({ type: "downloading", downloaded, total } as UpdateProgress),
          finish: () => resolve(`/dl/${id}`),
          fail: (message) => reject(new IpcError({ kind: "unavailable", message })),
          signal,
        });
      }),
    previewInstall: async (dir) => {
      previewed.push(dir);
      return { id: dir, name: dir, version: "1.0.0", needsConsent: false, capabilities: [] } as never;
    },
    installDir: async (dir) => ({ id: dir, name: dir, version: "1.0.0", status: "static" }) as never,
    installSet: async (packages) =>
      packages.map((p) => ({ id: p.path, name: p.path, version: "1.0.0", status: "static" }) as never),
    releasePackagePreview: async (dir) => void released.push(dir),
  });
}

const task = (id = "acme.hello") => useTasks.getState().tasks.find((t) => t.id === downloadTaskId(id) && !t.done);
const started = (...ids: string[]) => waitFor(() => expect([...downloads.keys()]).toEqual(ids));

beforeEach(() => {
  downloads = new Map();
  notes = [];
  previewed = [];
  released = [];
  provideNotificationService({ notify: (n) => void notes.push(String(n.title)) });
});

afterEach(() => {
  setPluginsBackend(null);
  useTasks.setState({ tasks: [] });
  usePlugins.setState({ market: null, marketUrl: null, plugins: [], downloading: {} });
});

it("shows a download as a background task until the package is here", async () => {
  market();
  usePlugins.setState({ market: [{ id: "acme.hello", name: "Hello" } as MarketPlugin] });
  const done = installFromMarket("acme.hello", { quiet: true });
  await started("acme.hello");
  expect(task()).toMatchObject({ title: "Installing Hello", message: "Connecting…", fraction: null });

  const download = downloads.get("acme.hello")!;
  download.progress(0.5 * MB, 2 * MB);
  expect(task()).toMatchObject({ message: "0.5 MB of 2.0 MB", fraction: 0.25 });
  download.progress(2 * MB, 2 * MB);
  expect(task()).toMatchObject({ message: "Checking the package…", fraction: null });

  download.finish();
  expect(await done).toBe("/dl/acme.hello");
  expect(task()).toBeUndefined();
  // Progress may come in after the answer.
  download.progress(2 * MB, 2 * MB);
  expect(task()).toBeUndefined();
});

it("says only how much is here while the size is not known", async () => {
  market();
  const done = installFromMarket("acme.hello", { quiet: true });
  await started("acme.hello");
  downloads.get("acme.hello")!.progress(0.5 * MB, null);
  expect(task()).toMatchObject({ message: "0.5 MB", fraction: null });
  downloads.get("acme.hello")!.finish();
  await done;
});

it("cancels without a word, and installs nothing", async () => {
  market();
  const done = installFromMarket("acme.hello");
  await started("acme.hello");
  cancelTask(downloadTaskId("acme.hello"));
  expect(await done).toBeNull();
  expect([notes, previewed, useTasks.getState().tasks]).toEqual([[], [], []]);
  expect(usePlugins.getState().downloading).toEqual({});
});

it("drops a package that is ready by the time it is cancelled", async () => {
  market({ deaf: true });
  const done = installFromMarket("acme.hello");
  await started("acme.hello");
  cancelTask(downloadTaskId("acme.hello"));
  expect(task()).toMatchObject({ cancelling: true });
  downloads.get("acme.hello")!.finish();
  expect(await done).toBeNull();
  expect([notes, previewed, released]).toEqual([[], [], ["/dl/acme.hello"]]);
});

it("still reports a download that fails", async () => {
  market();
  const done = installFromMarket("acme.hello");
  await started("acme.hello");
  downloads.get("acme.hello")!.fail("HTTP 404");
  expect(await done).toBeNull();
  expect(notes).toEqual(["Could not download plugin"]);
  expect(task()).toBeUndefined();
});

const item = (id: string) => ({ id, name: id, version: "1.0.0", replaces: null });

it("adds up the packages installed together, and stops them all when one fails", async () => {
  market({ set: { plugins: [item("acme.base"), item("acme.hello")] } });
  const done = installFromMarket("acme.hello");
  await started("acme.base", "acme.hello");
  downloads.get("acme.base")!.progress(1 * MB, 1 * MB);
  expect(task()).toMatchObject({ message: "1.0 MB", fraction: null });
  downloads.get("acme.hello")!.progress(1 * MB, 3 * MB);
  expect(task()).toMatchObject({ message: "2.0 MB of 4.0 MB", fraction: 0.5 });

  downloads.get("acme.hello")!.fail("HTTP 404");
  expect(await done).toBeNull();
  expect(downloads.get("acme.base")!.signal.aborted).toBe(true);
  await waitFor(() => expect(task()).toBeUndefined());
  expect(notes).toEqual(["Could not install plugin"]);
});

it("shows the progress and Cancel in the row and in the details", async () => {
  market();
  const user = userEvent.setup();
  render(<PluginsPage />);
  const list = await screen.findByRole("list", { name: "Available plugins" });
  // The second click of a double click is not one on Cancel, which is there by then.
  await user.dblClick(await within(list).findByRole("button", { name: "Install Hello" }));
  await started("acme.hello");
  act(() => downloads.get("acme.hello")!.progress(0.5 * MB, 2 * MB));

  const details = screen.getByLabelText("Hello details");
  for (const place of [list, details]) {
    expect(within(place).getByRole("progressbar", { name: "Installing Hello" })).toHaveAttribute("aria-valuenow", "25");
    expect(within(place).getByText("0.5 MB of 2.0 MB")).toBeInTheDocument();
  }
  expect(within(details).getByRole("button", { name: "Cancel" })).toBeEnabled();
  await user.click(within(list).getByRole("button", { name: "Cancel Installing Hello" }));
  await waitFor(() => expect(within(list).getByRole("button", { name: "Install Hello" })).toBeEnabled());
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  expect([notes, previewed]).toEqual([[], []]);
});
