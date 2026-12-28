import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useProjectIcon } from "./projectIcon";

const CACHE_KEY = "openidea.projectIcon.cache.v1";
const calls: string[] = [];

beforeEach(() => {
  localStorage.clear();
  calls.length = 0;
  vi.stubGlobal("__TAURI_INTERNALS__", {
    transformCallback: () => 0,
    invoke: async (cmd: string) => {
      calls.push(cmd);
      if (cmd === "project_detect_icon")
        return { src: "data:image/png;base64,bmV3", source: "file", label: "favicon.png" };
      if (cmd === "fs_read_image") throw { kind: "notFound", message: "missing", data: null };
      return null;
    },
  });
});

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.theme;
});

it("reuses a cached icon without probing the project", async () => {
  const src = "data:image/png;base64,aWRlYQ==";
  localStorage.setItem(
    CACHE_KEY,
    JSON.stringify({
      "/work/cached|light": {
        url: src,
        path: "",
        kind: "detected",
        origin: "file",
        source: "favicon.png",
        savedAt: Date.now(),
      },
    }),
  );
  const { result } = renderHook(() => useProjectIcon("/work/cached"));
  expect(result.current).toBe(src);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(calls).toEqual([]);
});

it("refreshes an expired cached icon", async () => {
  localStorage.setItem(
    CACHE_KEY,
    JSON.stringify({
      "/work/stale|light": {
        url: "data:image/png;base64,b2xk",
        path: "",
        kind: "detected",
        origin: "file",
        source: "favicon.png",
        savedAt: Date.now() - 8 * 24 * 60 * 60 * 1000,
      },
    }),
  );
  const { result } = renderHook(() => useProjectIcon("/work/stale"));
  await waitFor(() => expect(result.current).toBe("data:image/png;base64,bmV3"));
  expect(calls).toContain("project_detect_icon");
});

it("persists a freshly detected icon", async () => {
  const { result } = renderHook(() => useProjectIcon("/work/fresh"));
  await waitFor(() => expect(result.current).toBe("data:image/png;base64,bmV3"));
  const cache = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "{}") as Record<string, { url: string }>;
  expect(cache["/work/fresh|light"]?.url).toBe("data:image/png;base64,bmV3");
});
