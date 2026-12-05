import { beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { configsForActiveRoot } from "./activeRootFilter";
import type { RunConfig } from "@/platform/ipc";

vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => false,
}));

const config = (id: string, extra: Partial<RunConfig> = {}): RunConfig =>
  ({
    id,
    name: id,
    kind: "npm",
    command: "npm",
    args: [],
    cwd: null,
    env: {},
    detected: true,
    isTest: false,
    debugAdapter: null,
    ...extra,
  }) as RunConfig;

const workspace = { version: 1, name: "ws", projects: ["/ws/a", "/ws/b"] };

function setProject(ws: object | null) {
  useProject.setState({
    project: {
      root: "/ws/a",
      name: "a",
      settings: {},
      trusted: true,
      isGit: false,
      workspace: ws ?? undefined,
    } as never,
  });
}

beforeEach(() => {
  useProject.setState({ project: null, settings: {}, lightEdit: false });
});

describe("configsForActiveRoot", () => {
  it("lists everything without a workspace", () => {
    setProject(null);
    const configs = [config("a"), config("b")];
    expect(configsForActiveRoot(configs, "/ws/b/src/x.ts")).toBe(configs);
  });

  it("filters to the root holding the active file in a multi-root workspace", () => {
    setProject(workspace);
    const a = config("a:dev", { cwd: "/ws/a" });
    const b = config("b:dev", { cwd: "/ws/b" });
    const module = config("b:test", { module: "/ws/b/tests" });
    const out = configsForActiveRoot([a, b, module], "/ws/b/src/x.ts");
    expect(out.map((c) => c.id)).toEqual(["b:dev", "b:test"]);
  });

  it("keeps cwd relative to the primary root inside that root only", () => {
    setProject(workspace);
    const a = config("a:dev", { cwd: "app" });
    const b = config("b:dev", { cwd: "/ws/b" });
    expect(configsForActiveRoot([a, b], "/ws/b/x.ts").map((c) => c.id)).toEqual(["b:dev"]);
  });

  it("shows every configuration when the active root has none", () => {
    setProject(workspace);
    const a = config("a:dev", { cwd: "/ws/a" });
    const out = configsForActiveRoot([a], "/ws/b/src/x.ts");
    expect(out.map((c) => c.id)).toEqual(["a:dev"]);
  });

  it("shows everything when the active file matches no root", () => {
    setProject(workspace);
    const a = config("a:dev", { cwd: "/ws/a" });
    expect(configsForActiveRoot([a], null).map((c) => c.id)).toEqual(["a:dev"]);
  });
});
