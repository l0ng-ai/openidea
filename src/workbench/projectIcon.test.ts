import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasCustomProjectIcon, projectIconCandidates, setProjectIcon, useProjectIcon } from "./projectIcon";

/** The disk: each file's base64 content. */
const files = new Map<string, string>();
let full = false;

function backend(cmd: string, args: Record<string, string>): unknown {
  const read = (path: string) => {
    const data = files.get(path);
    if (data === undefined) throw { kind: "notFound", message: "missing", data: null };
    return data;
  };
  const save = (path: string, data: string) => {
    if (full) throw { kind: "io", message: "No space left", data: null };
    files.set(path, data);
    return null;
  };
  switch (cmd) {
    case "fs_read_image":
      return `data:${read(args.path!)}`;
    case "fs_read_range":
      return { offset: 0, data: read(args.path!), total: atob(read(args.path!)).length };
    case "fs_copy":
      return save(args.to!, read(args.from!));
    case "fs_replace_file_bytes":
      return save(args.path!, args.data!);
    case "fs_delete":
      files.delete(args.path!);
  }
  return null;
}

beforeEach(() => {
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke: async (cmd: string, args: Record<string, string>) => backend(cmd, args),
  });
});

afterEach(() => {
  files.clear();
  full = false;
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.theme;
});

describe("project icon", () => {
  it("looks in .openidea, then IntelliJ's .idea; the dark variant first in a dark theme", () => {
    expect(projectIconCandidates("/work/app", false)).toEqual([
      "/work/app/.openidea/icon.svg",
      "/work/app/.openidea/icon.png",
      "/work/app/.idea/icon.svg",
      "/work/app/.idea/icon.png",
    ]);
    expect(projectIconCandidates("C:\\work\\app\\", true).slice(0, 2)).toEqual([
      "C:\\work\\app\\.openidea\\icon_dark.svg",
      "C:\\work\\app\\.openidea\\icon.svg",
    ]);
  });

  it("shows an IntelliJ project's icon, and one set by Change Project Icon… over it until reset", async () => {
    files.set("/work/idea/.idea/icon.svg", "aWRlYQ==");
    const { result } = renderHook(() => useProjectIcon("/work/idea"));
    await waitFor(() => expect(result.current).toBe("data:aWRlYQ=="));
    // IntelliJ's own icon is not ours to reset.
    expect(hasCustomProjectIcon("/work/idea")).toBe(false);

    files.set("/pics/logo.SVG", "bG9nbw==");
    files.set("/work/idea/.openidea/icon_dark.png", "b2xk");
    await act(() => setProjectIcon("/work/idea", "/pics/logo.SVG"));
    await waitFor(() => expect(result.current).toBe("data:bG9nbw=="));
    expect([...files.keys()]).toEqual(["/work/idea/.idea/icon.svg", "/pics/logo.SVG", "/work/idea/.openidea/icon.svg"]);
    expect(hasCustomProjectIcon("/work/idea")).toBe(true);

    await act(() => setProjectIcon("/work/idea", null));
    await waitFor(() => expect(result.current).toBe("data:aWRlYQ=="));
    await expect(setProjectIcon("/work/idea", "/pics/logo.gif")).rejects.toThrow("SVG or PNG");
  });

  it("keeps the icon when the new one can't be read or written", async () => {
    files.set("/work/app/.openidea/icon.png", "b2xk");
    await expect(setProjectIcon("/work/app", "/pics/gone.svg")).rejects.toThrow();
    expect(files.get("/work/app/.openidea/icon.png")).toBe("b2xk");
    files.set("/pics/logo.svg", "bG9nbw==");
    full = true;
    await expect(setProjectIcon("/work/app", "/pics/logo.svg")).rejects.toThrow();
    expect(files.get("/work/app/.openidea/icon.png")).toBe("b2xk");
  });

  it("keeps the icon when it is picked again", async () => {
    files.set("/work/app/.openidea/icon.svg", "b2xk");
    await setProjectIcon("/work/app", "/work/app/.openidea/icon.svg");
    expect([...files]).toEqual([["/work/app/.openidea/icon.svg", "b2xk"]]);
  });

  it("has none for a remote project or one without an icon", async () => {
    const { result } = renderHook(() => useProjectIcon("ssh://host/work/app"));
    const plain = renderHook(() => useProjectIcon("/work/plain"));
    await waitFor(() => expect(plain.result.current).toBeNull());
    expect(result.current).toBeNull();
  });
});
