import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Commit } from "@/bindings";
const api = vi.hoisted(() => ({ batch: vi.fn(), cancel: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsLogDetailsBatch: (...args: unknown[]) => api.batch(...args),
      cancelRequest: (...args: unknown[]) => api.cancel(...args),
    },
  };
});
import { act, renderHook } from "@testing-library/react";
import { loadLogDetails, useCommitDetails } from "../logDetails";
import { useVcs } from "../store";
import { useGitLog } from "../logStore";
const commit = (id: string): Commit => ({
  id,
  shortId: id,
  parents: [],
  refs: [],
  author: "A",
  email: "a@x",
  summary: id,
  message: id,
  timeMs: 0,
});
beforeEach(() => {
  api.batch.mockReset().mockImplementation(async (_repo: string, ids: string[]) => ({
    status: "ok",
    data: ids.map((id) => ({
      message: id,
      containingBranches: [],
      signature: "N",
      signer: "",
      key: "",
      fingerprint: "",
    })),
  }));
  api.cancel.mockReset().mockResolvedValue(undefined);
  useVcs.setState((s) => ({ repo: "/repo", root: "/repo", version: s.version + 1 }));
});
describe("commit detail jobs", () => {
  it("reloads expired signature results and retains unsigned results", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const signed = commit("signature-expiration");
      const unsigned = commit("unsigned-expiration");
      api.batch.mockImplementation(async (_repo: string, ids: string[]) => ({
        status: "ok",
        data: ids.map((id) => ({ signature: id === signed.id ? "E" : "N" })),
      }));
      await Promise.all([loadLogDetails(signed), loadLogDetails(unsigned)]);
      now.mockReturnValue(59_999);
      await loadLogDetails(signed);
      expect(api.batch).toHaveBeenCalledTimes(1);
      now.mockReturnValue(60_000);
      await Promise.all([loadLogDetails(signed), loadLogDetails(unsigned)]);
      expect(api.batch).toHaveBeenCalledTimes(2);
      expect(api.batch.mock.calls[1]![1]).toEqual([signed.id]);
    } finally {
      now.mockRestore();
    }
  });

  it("retries immediately after the last consumer cancels without losing the replacement cache entry", async () => {
    let rejectOld!: (error: Error) => void;
    api.batch.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectOld = reject;
        }),
    );
    const controller = new AbortController();
    const old = loadLogDetails(commit("retry-cancelled"), controller.signal).catch((error: unknown) => error);
    await vi.waitFor(() => expect(api.batch).toHaveBeenCalledTimes(1));
    controller.abort();
    const replacement = loadLogDetails(commit("retry-cancelled"));
    await vi.waitFor(() => expect(api.batch).toHaveBeenCalledTimes(2));
    await expect(replacement).resolves.toMatchObject({ message: "retry-cancelled" });
    rejectOld(new Error("Cancelled"));
    await old;
    await loadLogDetails(commit("retry-cancelled"));
    expect(api.batch).toHaveBeenCalledTimes(2);
  });
  it("batches rows and reuses results across log generations", async () => {
    const [a, b] = await Promise.all([loadLogDetails(commit("batch-a")), loadLogDetails(commit("batch-b"))]);
    expect([a.message, b.message]).toEqual(["batch-a", "batch-b"]);
    expect(api.batch).toHaveBeenCalledTimes(1);
    expect(api.batch.mock.calls[0]![1]).toEqual(["batch-a", "batch-b"]);
    useGitLog.setState((s) => ({ generation: s.generation + 1 }));
    await loadLogDetails(commit("batch-a"));
    expect(api.batch).toHaveBeenCalledTimes(1);
  });
  it("cancels running native work only when its last consumer leaves", async () => {
    let finish!: (value: unknown) => void;
    api.batch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const a = new AbortController(),
      b = new AbortController();
    const first = loadLogDetails(commit("shared"), a.signal);
    const second = loadLogDetails(commit("shared"), b.signal);
    await vi.waitFor(() => expect(api.batch).toHaveBeenCalledTimes(1));
    a.abort();
    expect(api.cancel).not.toHaveBeenCalled();
    b.abort();
    expect(api.cancel).toHaveBeenCalledWith(api.batch.mock.calls[0]![2]);
    finish({ status: "ok", data: [{ message: "shared" }] });
    await Promise.all([first, second]);
  });

  it("normalizes missing or non-array containingBranches and rejects non-array batch payloads", async () => {
    api.batch.mockResolvedValueOnce({
      status: "ok",
      data: [
        { message: "missing-branches", signature: "N", signer: "", key: "", fingerprint: "" },
        { message: "null-branches", containingBranches: null, signature: "N", signer: "", key: "", fingerprint: "" },
      ],
    });
    const [missing, nonArray] = await Promise.all([
      loadLogDetails(commit("missing-branches")),
      loadLogDetails(commit("null-branches")),
    ]);
    expect(missing.containingBranches).toEqual([]);
    expect(nonArray.containingBranches).toEqual([]);

    api.batch.mockResolvedValueOnce({ status: "ok", data: "unexpected-string" });
    await expect(loadLogDetails(commit("bad-batch"))).rejects.toThrow();
  });
});

describe("useCommitDetails", () => {
  it("keeps the shown details while a repository refresh reloads them", async () => {
    const c = commit("kept-on-refresh");
    const { result, rerender } = renderHook(({ c }) => useCommitDetails(c), { initialProps: { c } });
    await vi.waitFor(() => expect(result.current.details?.message).toBe("kept-on-refresh"));
    let finish!: () => void;
    api.batch.mockImplementationOnce(
      (_repo: string, ids: string[]) =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              status: "ok",
              data: ids.map(() => ({
                message: "reloaded",
                containingBranches: ["main"],
                signature: "N",
                signer: "",
                key: "",
                fingerprint: "",
              })),
            });
        }),
    );
    act(() => useVcs.setState((s) => ({ version: s.version + 1 })));
    await vi.waitFor(() => expect(api.batch).toHaveBeenCalledTimes(2));
    expect(result.current.details?.message).toBe("kept-on-refresh");
    await act(async () => finish());
    await vi.waitFor(() => expect(result.current.details?.message).toBe("reloaded"));
    // Another commit shows nothing until its own details arrive.
    api.batch.mockImplementationOnce(() => new Promise(() => {}));
    rerender({ c: commit("another") });
    expect(result.current.details).toBeNull();
  });
});
