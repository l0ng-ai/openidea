import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectInfo } from "@/bindings";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { cocos } from "@/test/cocos";
import { activate } from "./index";
import { useProjectTree } from "./store";

const current = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      projectCurrent: current,
      projectRoots: async () => ({ status: "ok", data: { roots: [], detected: [] } }),
    },
  };
});

const project = (root = "/game"): ProjectInfo => ({
  root,
  name: "Game",
  trusted: false,
  isGit: false,
  settings: {} as ProjectInfo["settings"],
  unity: { editorVersion: "2022.3.62f1", projects: [], solutions: [], package: "installed" },
});
let dispose: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  current.mockReset();
  useProject.setState({ project: project() });
  dispose = activate();
});
afterEach(() => {
  dispose();
  useProject.setState({ project: null });
  vi.useRealTimers();
});
it("prefers Unity as soon as its marker appears in an open Cocos project", async () => {
  const creator = { ...project(), unity: null, cocos };
  useProject.setState({ project: creator });
  expect(useProjectTree.getState().mode).toBe("cocos");
  current.mockResolvedValue({ ...project(), cocos });
  emitLocalIdeEvent({
    type: "fsChanged",
    created: ["/game/ProjectSettings/ProjectVersion.txt"],
    modified: [],
    removed: [],
  });
  await vi.advanceTimersByTimeAsync(160);
  expect(useProjectTree.getState()).toMatchObject({ mode: "unity", cocos: null });
  useProject.setState({ project: creator });
  expect(useProjectTree.getState().mode).toBe("cocos");
});

it("refreshes the Creator version in place while retaining the selected project name", async () => {
  const creator = { ...project(), unity: null, cocos };
  useProject.setState({ project: creator });
  current.mockResolvedValue({ ...creator, cocos: { ...cocos, editorVersion: "3.8.9" } });
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: ["/game/package.json"], removed: [] });
  useProject.setState({ project: { ...creator, name: "Renamed" } });
  await vi.advanceTimersByTimeAsync(160);
  expect(useProjectTree.getState()).toMatchObject({
    name: "Renamed",
    mode: "cocos",
    cocos: { editorVersion: "3.8.9" },
  });
});

it("does not probe for Creator on TypeScript, metadata or generated file changes", async () => {
  const plain = { ...project(), unity: null };
  useProject.setState({ project: plain });
  current.mockResolvedValue({ ...plain, cocos });
  emitLocalIdeEvent({
    type: "fsChanged",
    created: ["/game/temp/tsconfig.cocos.json"],
    modified: ["/game/tsconfig.json", "/game/assets/Player.ts.meta", "/game/extensions/foo/package.json"],
    removed: ["/game/assets/Art.meta"],
  });
  emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: ["/game/temp"] });
  await vi.advanceTimersByTimeAsync(160);
  expect(current).not.toHaveBeenCalled();
  expect(useProjectTree.getState()).toMatchObject({ mode: "project", cocos: null });
});

it("updates generated type status only for an identified Creator project", async () => {
  const creator = { ...project(), unity: null, cocos };
  const missing = { ...cocos, hasTypes: false };
  useProject.setState({ project: { ...creator, cocos: missing } });
  current.mockResolvedValueOnce(creator).mockResolvedValueOnce({ ...creator, cocos: missing });
  emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: ["/game/temp"] });
  await vi.advanceTimersByTimeAsync(160);
  expect(useProjectTree.getState()).toMatchObject({ mode: "cocos", cocos });
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: ["/game/temp/tsconfig.cocos.json"] });
  await vi.advanceTimersByTimeAsync(160);
  expect(useProjectTree.getState()).toMatchObject({ mode: "cocos", cocos: missing });
  emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: ["/game/temp/chunks"] });
  emitLocalIdeEvent({
    type: "fsChanged",
    created: [],
    modified: ["/game/tsconfig.json", "/game/assets/Art.meta"],
    removed: [],
  });
  await vi.advanceTimersByTimeAsync(160);
  expect(current).toHaveBeenCalledTimes(2);
});

it("rechecks Creator when the root assets directory is added or removed", async () => {
  const plain = { ...project(), unity: null };
  useProject.setState({ project: plain });
  current.mockResolvedValueOnce({ ...plain, cocos }).mockResolvedValueOnce(plain);
  emitLocalIdeEvent({ type: "fsChanged", created: ["/game/assets"], modified: [], removed: [] });
  await vi.advanceTimersByTimeAsync(160);
  expect(useProjectTree.getState()).toMatchObject({ mode: "cocos", cocos });
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: ["/game/assets"] });
  await vi.advanceTimersByTimeAsync(160);
  expect(useProjectTree.getState()).toMatchObject({ mode: "project", cocos: null });
});

it("follows Creator and Unity exclusion markers when branches change within the same root", async () => {
  const plain = { ...project(), unity: null };
  useProject.setState({ project: plain });
  const creator = { ...plain, cocos };
  current.mockResolvedValueOnce(creator).mockResolvedValueOnce(plain).mockResolvedValueOnce(creator);
  emitLocalIdeEvent({ type: "fsChanged", created: ["/game/package.json"], modified: [], removed: [] });
  await vi.advanceTimersByTimeAsync(160);
  expect(useProjectTree.getState()).toMatchObject({ mode: "cocos", cocos });
  const marker = "/game/ProjectSettings/ProjectSettings.asset";
  emitLocalIdeEvent({ type: "fsChanged", created: [marker], modified: [], removed: [] });
  await vi.advanceTimersByTimeAsync(160);
  expect(useProjectTree.getState()).toMatchObject({ mode: "project", cocos: null });
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [marker] });
  await vi.advanceTimersByTimeAsync(160);
  expect(useProjectTree.getState()).toMatchObject({ mode: "cocos", cocos });
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: ["/game/extensions/foo/package.json"], removed: [] });
  await vi.advanceTimersByTimeAsync(160);
  expect(current).toHaveBeenCalledTimes(3);
});
