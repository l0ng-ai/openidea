import { afterEach, expect, it, vi } from "vitest";
import type { AndroidModule, ProjectInfo } from "./ipc";
import { getContext } from "./context";
import { initAndroidModules, useAndroidModules } from "./android";
import { commands } from "./ipc";
import { useProject } from "./project";

const modules = vi.hoisted(() => ({ current: [] as unknown[] }));
vi.mock("./ipc", async (original) => ({
  ...(await original<typeof import("./ipc")>()),
  isTauri: () => true,
  commands: { androidModules: vi.fn(async () => ({ status: "ok", data: modules.current })) },
}));

let dispose: (() => void) | undefined;
afterEach(() => dispose?.());

it("sets `androidProject` only when a module has build variants", async () => {
  useProject.setState({ project: { root: "/p" } as ProjectInfo });
  modules.current = [{ path: ":newkmp", variants: [] }];
  dispose = initAndroidModules();
  await vi.waitFor(() => expect(useAndroidModules.getState().modules).toHaveLength(1));
  expect(getContext().androidProject).toBe(false);
  dispose();
  modules.current = [
    { path: ":app", variants: [{ name: "debug", buildType: "debug", flavors: [] }] } as unknown as AndroidModule,
  ];
  dispose = initAndroidModules();
  await vi.waitFor(() => expect(getContext().androidProject).toBe(true));
});

it("drops the previous project's modules as soon as another project opens", async () => {
  useProject.setState({ project: { root: "/p" } as ProjectInfo });
  modules.current = [
    { path: ":app", variants: [{ name: "debug", buildType: "debug", flavors: [] }] } as unknown as AndroidModule,
  ];
  dispose = initAndroidModules();
  await vi.waitFor(() => expect(useAndroidModules.getState().modules).toHaveLength(1));
  let answer: (v: unknown) => void = () => {};
  vi.mocked(commands.androidModules).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)) as never);
  useProject.setState({ project: { root: "/other" } as ProjectInfo });
  expect(useAndroidModules.getState().modules).toHaveLength(0);
  expect(getContext().androidProject).toBe(false);
  answer({ status: "ok", data: [] });
});
