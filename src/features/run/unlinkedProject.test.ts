import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectInfo, RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useEditorBanners } from "@/workbench/contributions";
import { useRun } from "./store";
import { registerUnlinkedProject } from "./unlinkedProject";

const mocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), read: vi.fn(), configs: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    call: (value: unknown) => value,
    commands: {
      ...real.commands,
      settingsGet: mocks.get,
      settingsSet: mocks.set,
      runLinkableConfigs: mocks.read,
      runConfigs: mocks.configs,
      runTemplates: async () => [],
    },
  };
});

const config = (id: string, cwd: string | null) => ({ id, name: id, kind: "npm", cwd, detected: true }) as RunConfig;
const WEBAPP = "/p/src/main/resources/webapp/package.json";
let dispose: () => void;

beforeEach(() => {
  localStorage.clear();
  mocks.get.mockResolvedValue({ projectStructure: { linkedProjects: ["old"] } });
  mocks.set.mockReset().mockResolvedValue({});
  mocks.read.mockReset().mockResolvedValue(["npm:src/main/resources/webapp:start"]);
  mocks.configs.mockReset().mockResolvedValue([config("npm:src/main/resources/webapp:start", null)]);
  useProject.setState({ project: { root: "/p", trusted: true } as ProjectInfo, settings: null });
  useRun.setState({ loaded: true, configs: [config("npm:web:start", "web"), config("npm:member:start", "libs/m")] });
  dispose = registerUnlinkedProject();
});
afterEach(() => {
  dispose();
  useProject.setState({ project: null });
});

const banner = (path: string) => {
  const { useBanner } = useEditorBanners.getState().banners.get("run.unlinkedProject")!;
  return renderHook(() => useBanner(path)).result;
};

it("updates the load offer when run configuration detection changes", async () => {
  const shown = banner(WEBAPP);
  await waitFor(() => expect(shown.current).not.toBeNull());
  const settings = (run: unknown) =>
    act(() => {
      useProject.setState({ settings: { run } as never });
    });
  settings({ autoDetectConfigurations: false });
  expect(shown.current).toBeNull();
  mocks.read.mockResolvedValue([]);
  settings({ excludedConfigurationTypes: ["npm"] });
  await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(2));
  expect(shown.current).toBeNull();
  mocks.read.mockResolvedValue(["npm:src/main/resources/webapp:start"]);
  settings({});
  await waitFor(() => expect(shown.current).not.toBeNull());
});

it("offers to load a project detection did not reach", async () => {
  const shown = banner(WEBAPP);
  await waitFor(() => expect(shown.current?.text).toBe("This project is not loaded"));
  await act(async () => shown.current!.actions![0]!.run());
  await waitFor(() =>
    expect(mocks.set).toHaveBeenCalledWith(
      "project",
      "projectStructure.linkedProjects",
      '["old","src/main/resources/webapp"]',
    ),
  );
  await waitFor(() => expect(shown.current).toBeNull());
});

it("offers build files of every language, but not Go and .NET ones or sources", async () => {
  mocks.read.mockResolvedValue(["some:config"]);
  const files = ["pyproject.toml", "Cargo.toml", "composer.json", "Gemfile", "CMakeLists.txt", "Makefile"];
  const shown = files.map((file) => banner(`/p/a/b/c/d/${file}`));
  await waitFor(() => expect(shown.map((s) => s.current?.text)).toEqual(files.map(() => "This project is not loaded")));
  mocks.read.mockClear();
  for (const file of ["go.mod", "App.csproj", "main.py", "pom.xml", "build.gradle", "build.sbt"])
    expect(banner(`/p/a/b/c/d/${file}`).current).toBeNull();
  expect(mocks.read).not.toHaveBeenCalled();
});

it("stays quiet for loaded, root, dependency and empty projects", async () => {
  for (const path of ["/p/package.json", "/p/a/node_modules/x/package.json", "/p/src/test/resources/x/Cargo.toml"])
    expect(banner(path).current).toBeNull();
  expect(mocks.read).not.toHaveBeenCalled();
  const ids: Record<string, string[]> = {
    "/p/web": ["npm:web:start"],
    "/p/libs/m": ["npm:libs/m:start"],
  };
  mocks.read.mockImplementation(async (dir: string) => ids[dir] ?? []);
  const shown = ["/p/web/package.json", "/p/libs/m/package.json", WEBAPP].map(banner);
  await act(async () => {});
  expect(shown.map((s) => s.current)).toEqual([null, null, null]);
  expect(mocks.read).toHaveBeenCalledTimes(3);
});

it("remembers a skipped folder", async () => {
  const shown = banner(WEBAPP);
  await waitFor(() => expect(shown.current).not.toBeNull());
  act(() => shown.current!.actions![1]!.run());
  expect(shown.current).toBeNull();
  const again = banner(WEBAPP);
  await act(async () => {});
  expect(again.current).toBeNull();
});
