import { beforeEach, expect, it, vi } from "vitest";

const { entries, pythonNear, locate } = vi.hoisted(() => ({
  locate: vi.fn(),
  entries: new Map<string, string[]>(),
  pythonNear: vi.fn(),
}));
vi.mock("@/platform/ipc", () => ({
  isTauri: () => true,
  call: (promise: Promise<unknown>) => promise,
  commands: {
    fsReadDir: async (dir: string) => (entries.get(dir) ?? []).map((name) => ({ name })),
    sdkPythonEffective: pythonNear,
    sdkLocateTools: locate,
  },
}));
import { useProject } from "@/platform/project";
import { clearRuntimeCache, rootMarkers, toolEnv } from "./runtimes";

beforeEach(() => {
  useProject.setState({ settings: null });
  entries.clear();
  locate.mockReset().mockResolvedValue({ compileDir: "/tmp/run", tools: [] });
  pythonNear.mockReset().mockResolvedValue("/env/python");
  clearRuntimeCache();
});

it("a nested runtime wins and a package boundary blocks a parent's runtime", async () => {
  entries.set("/repo", ["deno.json"]);
  entries.set("/repo/apps/node", ["package.json"]);
  entries.set("/repo/apps/bun", ["bun.lock", "package.json"]);
  expect(await rootMarkers("/repo", "/repo/apps/node/src/main.ts")).toEqual({ deno: false, bun: false });
  expect(await rootMarkers("/repo", "/repo/apps/bun/src/main.ts")).toEqual({ deno: false, bun: true });
  expect(await rootMarkers("/repo", "/repo/apps/deno/src/main.ts")).toEqual({ deno: true, bun: false });
});

it("a nested Deno project is discovered under a Node root", async () => {
  entries.set("/repo", ["package.json"]);
  entries.set("/repo/apps/deno", ["deno.jsonc"]);
  expect(await rootMarkers("/repo", "/repo/apps/deno/main.ts")).toEqual({ deno: true, bun: false });
});

it("the preferred runtime overrides the project's markers", async () => {
  entries.set("/repo", ["deno.json"]);
  useProject.setState({ settings: { languages: { node: { runtime: "bun" } } } } as never);
  expect(await rootMarkers("/repo", "/repo/main.ts")).toEqual({ deno: false, bun: true, preferred: true });
  expect(await rootMarkers(null, "/tmp/scratch.ts")).toEqual({ deno: false, bun: true, preferred: true });
  useProject.setState({ settings: { languages: { node: { runtime: "node" } } } } as never);
  expect(await rootMarkers("/repo", "/repo/main.ts")).toEqual({ deno: false, bun: false, preferred: true });
});

it("the production Python runtime query includes the source directory", async () => {
  const env = await toolEnv(["python3"], "/repo/apps/python/src/main.py", "/repo", true);
  expect(pythonNear).toHaveBeenCalledWith("/repo/apps/python/src");
  expect(env.python).toBe("/env/python");
});

it("target PHP and Node runs do not require locally installed interpreters", async () => {
  useProject.setState({
    settings: { languages: { php: { runTarget: "plugin-target:php" }, node: { runTarget: "plugin-target:node" } } },
  });
  const env = await toolEnv(["php", "node", "npx", "tsx"], "/repo/main.php", "/repo", false, true);
  expect(env.php).toBe("php");
  expect(env.tool("node")).toBeUndefined();
  expect(env.tool("npx")).toBeUndefined();
  expect(env.tool("tsx")).toBeUndefined();
});

it("a failed lookup is reported and tried again, never replaced with a shared folder", async () => {
  locate.mockRejectedValueOnce(new Error("no temp folder"));
  await expect(toolEnv(["rustc"], "/repo/a.rs", "/repo", false)).rejects.toThrow("no temp folder");
  expect((await toolEnv(["rustc"], "/repo/a.rs", "/repo", false)).compileDir).toBe("/tmp/run");
});
