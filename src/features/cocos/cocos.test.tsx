import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectInfo } from "@/bindings";
import { getContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { useWebConnection } from "@/platform/webBridge";
import { cocos } from "@/test/cocos";
import { onRunConfigurationsChanged, useContributions, useRunConfigTypes } from "@/workbench/contributions";
import config from "@/platform/cocosDebug.json";
import { activate } from "./index";

const project = { root: "/game", name: "Game", trusted: true, cocos } as ProjectInfo;
const previews = [config.debugConfiguration, config.gameViewConfiguration];
const registeredPreviews = () => previews.flatMap(({ id }) => useRunConfigTypes.getState().types.get(id) ?? []);
const previousProject = useProject.getState();
const previousSession = useRemote.getState().session;
const titleItems = useContributions.getState().titleItems;
let dispose: () => void;

beforeEach(() => {
  useProject.setState({ project, opening: false });
  dispose = activate();
});

afterEach(() => {
  dispose();
  useProject.setState(previousProject, true);
  useRemote.setState({ session: previousSession });
});

it("registers both debug-only previews without changing the title bar", () => {
  expect(getContext()["cocos.project"]).toBe(true);
  expect(registeredPreviews()).toMatchObject(previews.map((preview) => ({ ...preview, debugOnly: true })));
  expect(useContributions.getState().titleItems).toBe(titleItems);
  useProject.setState({ opening: true });
  expect(getContext()["cocos.project"]).toBe(false);
  expect(registeredPreviews()).toHaveLength(0);
  useProject.setState({ opening: false });
  expect(registeredPreviews()).toHaveLength(2);
  dispose();
  expect(getContext()["cocos.project"]).toBeUndefined();
  expect(getContext()["cocos.previewAvailable"]).toBeUndefined();
  expect(getContext()["cocos.nativeSupport"]).toBeUndefined();
  expect(registeredPreviews()).toHaveLength(0);
});

it("reloads run configurations when engine markers change in place, without reloading on version updates", () => {
  const changed = vi.fn();
  const unsubscribe = onRunConfigurationsChanged(changed);
  try {
    useProject.setState({ project: { ...project, cocos: null } });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(registeredPreviews()).toHaveLength(0);
    useProject.setState({ project });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(registeredPreviews()).toHaveLength(2);
    useProject.setState({ project: { ...project, cocos: { ...cocos, editorVersion: "3.8.9" } } });
    expect(changed).toHaveBeenCalledTimes(2);
    useProject.setState({
      project: { ...project, unity: { editorVersion: null, package: "installed", projects: [], solutions: [] } },
    });
    expect(changed).toHaveBeenCalledTimes(3);
    expect(registeredPreviews()).toHaveLength(0);
  } finally {
    unsubscribe();
  }
});

it("keeps the tree in a web window and hides desktop previews", () => {
  const { active } = useWebConnection.getState();
  try {
    expect(getContext()["cocos.previewAvailable"]).toBe(true);
    useWebConnection.setState({ active: true });
    expect(getContext()["cocos.project"]).toBe(true);
    expect(getContext()["cocos.previewAvailable"]).toBe(false);
    expect(registeredPreviews()).toHaveLength(0);
  } finally {
    useWebConnection.setState({ active });
  }
});

it("keeps the project view available in a remote window without a local debugger", () => {
  useRemote.setState({ session: { root: project.root } as NonNullable<typeof previousSession> });
  expect(getContext()["cocos.project"]).toBe(true);
  expect(registeredPreviews()).toHaveLength(0);
  useRemote.setState({ session: null });
  expect(registeredPreviews()).toHaveLength(2);
});

it.each([
  { name: "an untrusted project", value: { ...project, trusted: false } },
  {
    name: "Unity",
    value: { ...project, unity: { editorVersion: null, package: "installed" as const, projects: [], solutions: [] } },
  },
  { name: "Unreal", value: { ...project, unreal: { engine: null } } },
  { name: "a plain project", value: { ...project, cocos: null } },
  { name: "a closed project", value: null },
])("clears the Creator context and both previews for $name", ({ value }) => {
  useProject.setState({ project: value });
  expect(getContext()["cocos.nativeSupport"]).toBe(true);
  expect(getContext()["cocos.project"]).toBe(false);
  expect(registeredPreviews()).toHaveLength(0);
});
