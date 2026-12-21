import { describe, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { configWorkspaceRoot } from "./configRoot";

vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => false,
}));

const config = (extra: Partial<Pick<RunConfig, "module" | "cwd">> = {}): Pick<RunConfig, "module" | "cwd"> => ({
  module: null,
  cwd: null,
  ...extra,
});

describe("configWorkspaceRoot", () => {
  const roots = ["/ws/a", "/ws/b"];

  it("returns null outside a multi-root workspace", () => {
    expect(configWorkspaceRoot(config({ cwd: "/ws/a" }), "/ws/a", null)).toBe(null);
    expect(configWorkspaceRoot(config({ cwd: "/ws/a" }), "/ws/a", ["/ws/a"])).toBe(null);
  });

  it("prefers the module, absolute or relative to the project root", () => {
    expect(configWorkspaceRoot(config({ module: "/ws/b/app", cwd: "/ws/a" }), "/ws/a", roots)).toBe("/ws/b");
    expect(configWorkspaceRoot(config({ module: "app" }), "/ws/b", roots)).toBe("/ws/b");
  });

  it("falls back to the working directory", () => {
    expect(configWorkspaceRoot(config({ cwd: "/ws/b/app" }), "/ws/a", roots)).toBe("/ws/b");
    expect(configWorkspaceRoot(config({ cwd: "app" }), "/ws/b", roots)).toBe("/ws/b");
  });

  it("treats an empty module and cwd as the project root", () => {
    expect(configWorkspaceRoot(config(), "/ws/b", roots)).toBe("/ws/b");
    expect(configWorkspaceRoot(config({ module: "" }), "/ws/b", roots)).toBe("/ws/b");
  });

  it("matches on path-segment boundaries", () => {
    expect(configWorkspaceRoot(config({ cwd: "/ws/ab" }), "/ws/a", ["/ws/a", "/ws/ab"])).toBe("/ws/ab");
  });

  it("keeps the longest matching root", () => {
    expect(configWorkspaceRoot(config({ cwd: "/ws/a/sub" }), "/ws/a", ["/ws/a", "/ws/a/sub"])).toBe("/ws/a/sub");
  });

  it("returns null when no root owns the configuration", () => {
    expect(configWorkspaceRoot(config({ cwd: "/elsewhere" }), "/ws/a", roots)).toBe(null);
  });
});
