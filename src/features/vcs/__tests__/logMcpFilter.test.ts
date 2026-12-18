import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const vcsLog = vi.hoisted(() =>
  vi.fn((_repo: string | null, _query: unknown) => Promise.resolve({ status: "ok" as const, data: [] })),
);

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsLog,
      vcsConfigGet: () => Promise.resolve({ status: "ok", data: null }),
    },
  };
});

import { emitLocalIdeEvent } from "@/platform/ipc";
import { emptyFilters, installGitLog, useGitLog } from "../logStore";
import { useVcs } from "../store";

let dispose: (() => void) | undefined;

beforeEach(() => {
  vcsLog.mockClear();
  localStorage.clear();
  useVcs.setState({ root: "/p", repo: "/p" });
  dispose = installGitLog();
  useGitLog.setState({ filters: { ...emptyFilters(), authors: ["someone"], repositories: ["/old"] } });
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
});

describe("the set_log_filter backend event", () => {
  it("replaces the Branch filter and leaves the other filters alone", () => {
    emitLocalIdeEvent({ type: "vcsLogFilterChanged", root: "/p", branches: ["main", "origin/main"] });
    expect(useGitLog.getState().filters.branches).toEqual(["main", "origin/main"]);
    expect(useGitLog.getState().filters.authors).toEqual(["someone"]);
    expect(useGitLog.getState().filters.repositories).toEqual(["/old"]);
  });

  it("replaces the Paths filter", () => {
    emitLocalIdeEvent({ type: "vcsLogFilterChanged", root: "/p", repositories: ["/a", "/b"] });
    expect(useGitLog.getState().filters.repositories).toEqual(["/a", "/b"]);
    expect(useGitLog.getState().filters.branches).toEqual([]);
  });

  it("clears a filter given an empty list", () => {
    useGitLog.setState({ filters: { ...emptyFilters(), branches: ["main"], repositories: ["/old"] } });
    emitLocalIdeEvent({ type: "vcsLogFilterChanged", root: "/p", branches: [], repositories: [] });
    expect(useGitLog.getState().filters.branches).toEqual([]);
    expect(useGitLog.getState().filters.repositories).toEqual([]);
  });

  it("sets both filters at once", () => {
    emitLocalIdeEvent({ type: "vcsLogFilterChanged", root: "/p", branches: ["dev"], repositories: ["/a"] });
    expect(useGitLog.getState().filters.branches).toEqual(["dev"]);
    expect(useGitLog.getState().filters.repositories).toEqual(["/a"]);
  });

  it("replaces the Paths filter's paths and drops the single-path form", () => {
    useGitLog.setState({ filters: { ...emptyFilters(), paths: ["/old"], path: "/old-single" } });
    emitLocalIdeEvent({ type: "vcsLogFilterChanged", root: "/p", paths: ["/a", "/b"] });
    expect(useGitLog.getState().filters.paths).toEqual(["/a", "/b"]);
    expect(useGitLog.getState().filters.path).toBeNull();
    expect(useGitLog.getState().filters.branches).toEqual([]);
  });

  it("clears the Paths filter given an empty list", () => {
    useGitLog.setState({ filters: { ...emptyFilters(), paths: ["/old"], path: "/old-single" } });
    emitLocalIdeEvent({ type: "vcsLogFilterChanged", root: "/p", paths: [] });
    expect(useGitLog.getState().filters.paths).toEqual([]);
    expect(useGitLog.getState().filters.path).toBeNull();
  });

  it("ignores the event of another project", () => {
    emitLocalIdeEvent({ type: "vcsLogFilterChanged", root: "/other", branches: ["main"], repositories: ["/a"] });
    expect(useGitLog.getState().filters.branches).toEqual([]);
    expect(useGitLog.getState().filters.repositories).toEqual(["/old"]);
  });

  it("stops applying once the Log is disposed", () => {
    dispose?.();
    dispose = undefined;
    emitLocalIdeEvent({ type: "vcsLogFilterChanged", root: "/p", branches: ["main"] });
    expect(useGitLog.getState().filters.branches).toEqual([]);
  });
});
