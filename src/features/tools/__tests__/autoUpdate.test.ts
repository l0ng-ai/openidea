import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { provideNotificationService, type NotificationService } from "@/workbench/contributions";
import { MemoryToolsBackend, sampleTools, setToolsBackend } from "../backend";
import {
  downloadAllToolUpdates,
  installToolUpdates,
  lookForToolUpdates,
  FIRST_LOOK_MS,
  LOOK_EVERY_MS,
} from "../autoUpdate";
import { installDownloadedToolUpdates, refreshTools, UPDATES_EVERY_MS, useTools } from "../store";

type Note = Parameters<NotificationService["notify"]>[0];
let notes: Note[];
let backend: MemoryToolsBackend;
const update = { name: "rust-analyzer", current: "1.85.0", latest: "1.86.0" };

function settings(toolDownloads: { autoCheckUpdates?: boolean; autoDownloadUpdates?: boolean }) {
  useProject.setState({ settings: { toolDownloads } as never });
}

beforeEach(() => {
  notes = [];
  provideNotificationService({ notify: (n) => void notes.push(n) });
  backend = new MemoryToolsBackend(sampleTools(), 1);
  backend.available = [update];
  setToolsBackend(backend);
  useTools.setState({ tools: [], loaded: false, updates: {}, checkingUpdates: false, updatesChecked: false });
  settings({});
});

afterEach(() => {
  setToolsBackend(null);
  useProject.setState({ settings: null as never });
  localStorage.clear();
  vi.useRealTimers();
});

describe("language server updates (System Settings › Updates)", () => {
  it("announces a new version once, as available, without downloading it by default", async () => {
    const download = vi.spyOn(backend, "downloadUpdate");
    const now = Date.now();
    await lookForToolUpdates(now);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      title: "Language server updates are available",
      body: "rust-analyzer 1.85.0 → 1.86.0",
    });
    expect(notes[0]!.actions?.map((a) => a.label)).toEqual(["Update", "Language Servers…"]);
    expect(download).not.toHaveBeenCalled();

    // The next day, the same version is not announced again.
    await lookForToolUpdates(now + 2 * UPDATES_EVERY_MS);
    expect(notes).toHaveLength(1);

    // A newer one is.
    backend.available = [{ ...update, latest: "1.87.0" }];
    await lookForToolUpdates(now + 4 * UPDATES_EVERY_MS);
    expect(notes).toHaveLength(2);
  });

  it("looks again only once the last lookup is a day old", async () => {
    const lookups = vi.spyOn(backend, "updates");
    await lookForToolUpdates(1_000);
    const at = JSON.parse(localStorage.getItem("openidea.tools.updates.v1")!).at as number;
    await lookForToolUpdates(at + UPDATES_EVERY_MS - 1);
    expect(lookups).toHaveBeenCalledTimes(1);
    await lookForToolUpdates(at + UPDATES_EVERY_MS);
    expect(lookups).toHaveBeenCalledTimes(2);
  });

  it("looks again at the next hourly look after a failed lookup (offline)", async () => {
    const lookups = vi.spyOn(backend, "updates").mockRejectedValueOnce(new Error("offline"));
    const now = Date.now();
    await lookForToolUpdates(now);
    expect(notes).toEqual([]);
    expect(localStorage.getItem("openidea.tools.updates.v1")).toBeNull();
    await lookForToolUpdates(now + LOOK_EVERY_MS);
    expect(lookups).toHaveBeenCalledTimes(2);
    expect(notes.map((n) => n.title)).toEqual(["Language server updates are available"]);
  });

  it("does not look when checking is switched off", async () => {
    settings({ autoCheckUpdates: false });
    const lookups = vi.spyOn(backend, "updates");
    await lookForToolUpdates(1_000);
    expect(lookups).not.toHaveBeenCalled();
    expect(notes).toEqual([]);
  });

  it("does not look while background network requests are blocked, whatever the options say", async () => {
    const lookups = vi.spyOn(backend, "updates");
    useProject.setState({
      settings: { general: { blockBackgroundRequests: true }, toolDownloads: { autoDownloadUpdates: true } } as never,
    });
    await lookForToolUpdates(1_000);
    expect(lookups).not.toHaveBeenCalled();
    expect(notes).toEqual([]);
  });

  it("downloads the update when asked to, and says it is installed at the next start", async () => {
    settings({ autoDownloadUpdates: true });
    const install = vi.spyOn(backend, "install");
    await lookForToolUpdates(1_000);
    expect(backend.downloaded).toEqual([update]);
    expect(install).not.toHaveBeenCalled();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      title: "Language server updates are ready to install",
      body: "rust-analyzer 1.85.0 → 1.86.0. They are installed the next time OpenIDEA starts.",
    });
    expect(notes[0]!.actions?.map((a) => a.label)).toEqual(["Install All"]);
  });

  it("offers npm updates on request and only pre-downloads the release in a mixed batch", async () => {
    settings({ autoDownloadUpdates: true });
    const npm = { name: "vtsls", current: "0.2.0", latest: "0.3.0" };
    backend.tools = backend.tools.map((t) =>
      t.name === npm.name ? { ...t, status: "installed", version: npm.current } : t,
    );
    backend.available = [npm, update];
    const download = vi.spyOn(backend, "downloadUpdate");
    const install = vi.spyOn(backend, "install");
    await lookForToolUpdates(1_000);
    expect(download).toHaveBeenCalledTimes(1);
    expect(backend.downloaded).toEqual([update]);
    expect(install).not.toHaveBeenCalled();
    const available = notes.find((n) => n.title === "Language server updates are available");
    expect(available?.body).toBe("vtsls (TypeScript) 0.2.0 → 0.3.0");
    available!.actions![0]!.run();
    await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(1));
    expect(install.mock.calls[0]![0]).toBe(npm.name);
    await vi.waitFor(() => expect(backend.restarted).toContain(npm.name));
  });

  describe("java-analyzer", () => {
    const own = { name: "java-analyzer", current: "0.3.8", latest: "0.3.33" };
    beforeEach(() => {
      const release = backend.tools.find((t) => t.name === update.name)!;
      backend.tools = [
        ...backend.tools,
        { ...release, name: own.name, displayName: own.name, status: "installed", version: own.current },
      ];
    });
    const titles = () => notes.map((n) => n.title);

    it("is downloaded while the other tools are only announced", async () => {
      backend.available = [own, update];
      await lookForToolUpdates(1_000);
      expect(backend.downloaded).toEqual([own]);
      expect(notes.find((n) => n.title === "Language server updates are available")?.body).toBe(
        "rust-analyzer 1.85.0 → 1.86.0",
      );
      expect(titles()).toContain("Language server updates are ready to install");
      // Downloaded once per version.
      await lookForToolUpdates(Date.now() + 2 * UPDATES_EVERY_MS);
      expect(notes).toHaveLength(2);
    });

    it("is downloaded although an earlier version of the IDE announced it already", async () => {
      localStorage.setItem("openidea.tools.updates.announced.v1", JSON.stringify({ [own.name]: own.latest }));
      backend.available = [own];
      await lookForToolUpdates(1_000);
      expect(backend.downloaded).toEqual([own]);
    });

    it("is offered once after a failed download, and tried again at the next lookup", async () => {
      backend.available = [own];
      backend.failNext = own.name;
      const now = Date.now();
      await lookForToolUpdates(now);
      expect(titles()).toEqual(["Language server updates are available"]);
      backend.failNext = own.name;
      await lookForToolUpdates(now + 2 * UPDATES_EVERY_MS);
      expect(notes).toHaveLength(1);
      await lookForToolUpdates(now + 4 * UPDATES_EVERY_MS);
      expect(backend.downloaded).toEqual([own]);
    });

    it("is left alone while checking is switched off", async () => {
      settings({ autoCheckUpdates: false });
      backend.available = [own];
      await lookForToolUpdates(1_000);
      expect(backend.downloaded).toEqual([]);
    });
  });

  it("offers a failed download for installing instead", async () => {
    settings({ autoDownloadUpdates: true });
    backend.failNext = "rust-analyzer";
    await lookForToolUpdates(1_000);
    expect(backend.downloaded).toEqual([]);
    expect(notes.map((n) => n.title)).toEqual(["Language server updates are available"]);
  });

  it("leaves npm packages out of manual release downloads", async () => {
    const npm = { name: "vtsls", current: "0.2.0", latest: "0.3.0" };
    backend.available = [npm];
    await refreshTools();
    useTools.setState({ updates: { [npm.name]: npm } });
    const download = vi.spyOn(backend, "downloadUpdate");
    expect(await downloadAllToolUpdates()).toEqual([]);
    expect(download).not.toHaveBeenCalled();
    expect(useTools.getState().updates[npm.name]).toEqual(npm);
    expect(notes).toEqual([]);
  });

  it("downloads release updates from Language Servers, then offers to install them all", async () => {
    const gopls = { name: "gopls", current: "0.16.0", latest: "0.17.0" };
    backend.tools = backend.tools.map((t) =>
      t.name === "gopls" ? { ...t, status: "installed", version: "0.16.0" } : t,
    );
    backend.available = [update, gopls];
    await refreshTools();
    useTools.setState({ updates: { [update.name]: update, [gopls.name]: gopls } });
    const install = vi.spyOn(backend, "install");
    expect(await downloadAllToolUpdates()).toEqual([update, gopls]);
    expect(backend.downloaded).toEqual([update, gopls]);
    expect(install).not.toHaveBeenCalled();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      title: "Language server updates are ready to install",
      body: "rust-analyzer 1.85.0 → 1.86.0, gopls 0.16.0 → 0.17.0. They are installed the next time OpenIDEA starts.",
    });
    notes[0]!.actions![0]!.run();
    await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(2));

    // The daily check does not announce them again.
    backend.available = [update, gopls];
    await lookForToolUpdates(Date.now() + UPDATES_EVERY_MS);
    expect(notes.filter((n) => n.title !== "rust-analyzer installed" && n.title !== "gopls installed")).toHaveLength(1);
  });

  it("keeps downloads made after an empty startup pending when another window opens", async () => {
    expect(await installDownloadedToolUpdates()).toEqual([]);
    backend.downloaded = [update];
    expect(await installDownloadedToolUpdates()).toEqual([]);
    expect(backend.downloaded).toEqual([update]);
    expect(backend.restarted).toEqual([]);
  });

  it("installs the downloaded updates at startup, once, and says so", async () => {
    await refreshTools();
    backend.downloaded = [update];
    expect(await installDownloadedToolUpdates()).toEqual([update]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ title: "Language servers updated", body: "rust-analyzer 1.86.0" });
    expect(useTools.getState().tools.find((t) => t.name === "rust-analyzer")?.version).toBe("1.86.0");
    expect(backend.restarted).toEqual(["rust-analyzer"]);

    // Another window of the same start installs nothing.
    backend.downloaded = [update];
    expect(await installDownloadedToolUpdates()).toEqual([]);
    expect(notes).toHaveLength(1);
  });

  it("looks a minute after the window starts, then every hour", async () => {
    vi.useFakeTimers();
    const lookups = vi.spyOn(backend, "updates");
    const stop = installToolUpdates();
    await vi.advanceTimersByTimeAsync(FIRST_LOOK_MS - 1);
    expect(lookups).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(lookups).toHaveBeenCalledTimes(1);
    // The hourly looks find the day-old lookup still standing; a day later it looks again.
    await vi.advanceTimersByTimeAsync(LOOK_EVERY_MS);
    expect(lookups).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(UPDATES_EVERY_MS);
    expect(lookups).toHaveBeenCalledTimes(2);
    stop();
  });
});
