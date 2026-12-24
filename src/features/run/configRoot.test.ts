import { describe, expect, it } from "vitest";
import type { ProjectInfo } from "@/platform/ipc";
import { configFolder } from "./configRoot";

const project = (root: string, projects?: string[]) =>
  ({ root, name: "ws", workspace: projects ? { projects } : null }) as unknown as ProjectInfo;
const rootOf = (config: { name?: string; module?: string; cwd?: string }, p: ProjectInfo) =>
  configFolder({ name: "app", module: null, cwd: null, ...config }, p)?.root ?? null;

describe("configFolder", () => {
  const roots = ["/ws/a", "/ws/b"];

  it("names no folder outside a multi-root workspace", () => {
    expect(rootOf({ cwd: "/ws/a" }, project("/ws/a"))).toBeNull();
    expect(rootOf({ cwd: "/ws/a" }, project("/ws/a", ["/ws/a"]))).toBeNull();
  });

  it("prefers the module over the working directory, absolute or relative to the project root", () => {
    expect(rootOf({ module: "/ws/b/app", cwd: "/ws/a" }, project("/ws/a", roots))).toBe("/ws/b");
    expect(rootOf({ module: "app" }, project("/ws/b", roots))).toBe("/ws/b");
    expect(rootOf({ cwd: "/ws/b/app" }, project("/ws/a", roots))).toBe("/ws/b");
    expect(rootOf({ cwd: "app" }, project("/ws/b", roots))).toBe("/ws/b");
  });

  it("takes the project root without either, and the innermost folder of nested ones", () => {
    expect(rootOf({ module: "" }, project("/ws/b", roots))).toBe("/ws/b");
    expect(rootOf({ cwd: "/ws/ab" }, project("/ws/a", ["/ws/a", "/ws/ab"]))).toBe("/ws/ab");
    expect(rootOf({ cwd: "/ws/a/sub/x" }, project("/ws/a", ["/ws/a", "/ws/a/sub"]))).toBe("/ws/a/sub");
  });

  it("does not repeat the folder a detected configuration's name starts with", () => {
    expect(rootOf({ name: "b / npm run start", cwd: "/ws/b" }, project("/ws/a", roots))).toBeNull();
    expect(rootOf({ name: "b", cwd: "/ws/b" }, project("/ws/a", roots))).toBe("/ws/b");
  });

  it("names no folder for a configuration outside every one", () => {
    expect(rootOf({ cwd: "/elsewhere" }, project("/ws/a", roots))).toBeNull();
  });
});
