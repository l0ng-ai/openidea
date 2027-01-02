import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCommandsRunElsewhere } from "@/platform/choosePath";
import { usePairedHost } from "@/platform/hostCommands";
import type { PhoneDownloadProgress, PhoneDownloadResult } from "@/platform/phoneDownload";
import { useTasks } from "@/workbench/tasks";

const invokeRuntime = vi.fn();
vi.mock("@/platform/tauriCore", async (orig) => ({
  ...(await orig<typeof import("@/platform/tauriCore")>()),
  invokeRuntime: (...args: unknown[]) => invokeRuntime(...args),
  Channel: class {
    onmessage = (_p: unknown) => {};
  },
}));
vi.mock("@/platform/ipc", async (orig) => ({
  ...(await orig<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));
const notify = vi.fn();
vi.mock("./contributions", async (orig) => ({
  ...(await orig<typeof import("./contributions")>()),
  notifications: () => ({ notify }),
}));

const { canPhoneDownload } = await import("@/platform/phoneDownload");
const { downloadFileToPhone, usePhoneDownloads } = await import("./phoneDownload");

beforeEach(() => {
  setCommandsRunElsewhere(true);
  usePairedHost.setState({
    connection: 7,
    view: 2,
    host: false,
    commands: ["fs_probe", "fs_read_range"],
  });
  useTasks.setState({ tasks: [] });
});

afterEach(() => {
  setCommandsRunElsewhere(false);
  usePairedHost.setState(null);
  useTasks.setState({ tasks: [] });
  usePhoneDownloads.setState({ items: [] });
  invokeRuntime.mockReset();
  notify.mockReset();
});

describe("phone single-file download to Downloads", () => {
  it("is enabled only when paired to a host that serves fs_probe and fs_read_range", () => {
    expect(canPhoneDownload()).toBe(true);

    usePairedHost.setState({ connection: 7, view: 2, host: false, commands: ["fs_probe"] }, true);
    expect(canPhoneDownload()).toBe(false);

    usePairedHost.setState({ host: false, commands: ["fs_probe", "fs_read_range"] }, true);
    expect(canPhoneDownload()).toBe(false);

    usePairedHost.setState({ connection: 7, view: 2, host: false, commands: ["fs_probe", "fs_read_range"] }, true);
    setCommandsRunElsewhere(false);
    expect(canPhoneDownload()).toBe(false);
  });

  it("streams progress, supports cancel, and notifies when saved to Downloads", async () => {
    let finish!: (result: PhoneDownloadResult) => void;
    invokeRuntime.mockImplementation((cmd: string) => {
      if (cmd === "phone_download_file") {
        return new Promise<PhoneDownloadResult>((resolve) => {
          finish = resolve;
        });
      }
      return Promise.resolve(null);
    });

    const work = downloadFileToPhone("/srv/app/docs/report.pdf");
    await vi.waitFor(() => expect(invokeRuntime).toHaveBeenCalledWith("phone_download_file", expect.anything()));
    const [, args] = invokeRuntime.mock.calls[0] as [
      string,
      {
        connection: number;
        view: number;
        path: string;
        request: number;
        onProgress: { onmessage: (p: PhoneDownloadProgress) => void };
      },
    ];
    expect(args).toMatchObject({ connection: 7, view: 2, path: "/srv/app/docs/report.pdf" });

    args.onProgress.onmessage({ done: 512, total: 2048 });
    const task = useTasks.getState().tasks[0]!;
    expect(task).toMatchObject({
      title: "Downloading file",
      message: "report.pdf",
      fraction: 0.25,
      done: false,
    });

    expect(usePhoneDownloads.getState().items).toEqual([
      { request: args.request, name: "report.pdf", done: 512, total: 2048, cancelling: false },
    ]);

    task.cancel!();
    expect(invokeRuntime).toHaveBeenCalledWith("phone_cancel_download", { request: args.request });
    expect(usePhoneDownloads.getState().items[0]?.cancelling).toBe(true);

    finish({ name: "report.pdf", location: "Downloads", bytes: 2048 });
    expect(await work).toBe(true);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "info",
        title: "Downloaded report.pdf to Downloads",
        userInitiated: true,
        system: false,
      }),
    );
    expect(usePhoneDownloads.getState().items).toEqual([]);
    expect(useTasks.getState().tasks.every((t) => t.done)).toBe(true);
  });

  it("reports download failures and stays silent when cancelled", async () => {
    invokeRuntime.mockRejectedValueOnce({ kind: "notFound", message: "No such file" });
    expect(await downloadFileToPhone("/srv/app/missing.bin")).toBe(false);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        title: "Cannot download missing.bin",
        body: "No such file",
      }),
    );

    notify.mockReset();
    invokeRuntime.mockRejectedValueOnce({ kind: "cancelled", message: "Download cancelled" });
    expect(await downloadFileToPhone("/srv/app/cancel.bin")).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(useTasks.getState().tasks.every((t) => t.done)).toBe(true);
  });
});
