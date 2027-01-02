import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const preview = vi.hoisted(() => ({ resolve: (_: string | null) => {} }));
vi.mock("./ipc", () => ({
  isTauri: () => true,
  commands: { appIconPreview: () => new Promise<string | null>((r) => (preview.resolve = r)) },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
  emit: vi.fn(() => Promise.resolve()),
}));

import { appIconChanged, useCustomAppIcon } from "./appIcon";

describe("useCustomAppIcon", () => {
  it("keeps a change made before the stored icon was read", async () => {
    const { result } = renderHook(() => useCustomAppIcon());
    appIconChanged("data:image/png;base64,new");
    preview.resolve("old");
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(result.current).toBe("data:image/png;base64,new");
  });
});
