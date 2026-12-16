import { afterEach, expect, it, vi } from "vitest";
import { IpcError } from "@/platform/ipc";
import { resolveFileEditor } from "@/workbench/contributions";

const call = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (importOriginal) => {
  const ipc = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...ipc, call, commands: { ...ipc.commands, fsProbe: vi.fn() } };
});

const { activate } = await import("./index");

afterEach(() => vi.restoreAllMocks());

it("leaves a file that doesn't exist yet to the text editor without a provider warning", async () => {
  call.mockRejectedValue(new IpcError({ kind: "notFound", message: "missing", data: null }));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const off = activate();
  try {
    expect(await resolveFileEditor("/p/src/new.cpp")).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  } finally {
    off();
  }
});

it("still reports other probe failures", async () => {
  call.mockRejectedValue(new IpcError({ kind: "permissionDenied", message: "denied", data: null }));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const off = activate();
  try {
    expect(await resolveFileEditor("/p/src/locked.bin")).toBeNull();
    expect(warn).toHaveBeenCalledWith("file editor provider viewers.hex failed", expect.any(IpcError));
  } finally {
    off();
  }
});
