import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { AndroidModule, ProjectInfo, RunConfig } from "@/platform/ipc";
import { onActionExecuted, registerAction } from "@/platform/actions";
import { useAndroidModules } from "@/platform/android";
import { useProject } from "@/platform/project";
import { AndroidVariantChooser } from "./AndroidVariantChooser";
import { CMakeProfileChooser } from "./CMakeProfileChooser";
import { FlutterDeviceChooser } from "./FlutterDeviceChooser";
import { resetRuns, useRun } from "./store";

vi.mock("@/workbench/flutterDevices", async (original) => ({
  ...(await original<typeof import("@/workbench/flutterDevices")>()),
  watchFlutterDevices: () => () => {},
}));

const config = (kind: string, params: RunConfig["params"]): RunConfig => ({
  id: kind,
  name: kind,
  kind,
  command: kind,
  args: [],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
  params,
});
const androidApp = {
  path: ":app",
  kind: "application",
  variants: [{ name: "debug", buildType: "debug", flavors: [] }],
  selected: "debug",
} as unknown as AndroidModule;

beforeEach(() => {
  resetRuns();
  useProject.setState({ project: { root: "/p" } as ProjectInfo });
  useRun.setState({ configs: [config("cmake", { cmakeProfile: "Debug" }), config("flutter", {})] });
});
afterEach(cleanup);

it.each([
  { id: "run.androidChooseVariant", button: /^Build variant:/, Chooser: AndroidVariantChooser },
  { id: "run.cmakeChooseProfile", button: /^CMake profile:/, Chooser: CMakeProfileChooser },
  { id: "run.flutterChooseDevice", button: /^Flutter device:/, Chooser: FlutterDeviceChooser },
])("reports a click on the chooser as a toolbar click ($id)", ({ id, button, Chooser }) => {
  const listener = vi.fn();
  const disposers = [registerAction({ id, title: id, run: () => {} }), onActionExecuted(listener)];
  try {
    render(<Chooser />);
    act(() => useAndroidModules.setState({ modules: [androidApp] }));
    fireEvent.click(screen.getByRole("button", { name: button }));
    expect(listener.mock.calls).toEqual([[id, undefined, "toolbar"]]);
  } finally {
    disposers.forEach((dispose) => dispose());
  }
});
