import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_CMAKE_PROFILE } from "@/platform/cmakeSettings";
import { parseArgs } from "@/platform/commandLine";
import { PageContext } from "../components/context";
import { validateSettings } from "../model/schema";
import { useSettingsDialog } from "../model/staging";
import { CMakeProfiles } from "../pages/cmake";

const presets = vi.hoisted(() => ({ result: { status: "ok", data: { profiles: [], presetsError: null } } as object }));
const presetProfiles = (names: string[]) => ({
  status: "ok",
  data: { profiles: names.map((name) => ({ name, enabled: false, preset: { configure: name } })), presetsError: null },
});
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, cmakeProfiles: vi.fn(async () => presets.result) } };
});

const savedDialog = useSettingsDialog.getState();
const CMAKE_CONTEXT = { pageId: "build.cmake", scope: "project" } as const;
afterEach(() => {
  cleanup();
  presets.result = { status: "ok", data: { profiles: [], presetsError: null } };
  useSettingsDialog.setState(savedDialog, true);
});

it.each([
  ["CMake arguments", "cmakeArgs"],
  ["Build arguments", "buildArgs"],
] as const)("round-trips spaces, quotes and empty values in %s", async (label, key) => {
  const args = ["two words", 'a "quote"', "it's", "", String.raw`C:\some path\file`];
  useSettingsDialog.setState({
    base: validateSettings({ cmake: { profiles: [{ ...DEFAULT_CMAKE_PROFILE, [key]: args }] } }),
    staged: {},
  });
  const mount = () =>
    render(
      <PageContext.Provider value={CMAKE_CONTEXT}>
        <CMakeProfiles />
      </PageContext.Provider>,
    );
  const view = mount();
  const input = screen.getByLabelText<HTMLInputElement>(label);
  expect(parseArgs(input.value)).toEqual(args);
  await userEvent.clear(input);
  const text = String.raw`-DNAME="two words" "-DQUOTE=it's" ""`;
  await userEvent.type(input, text);
  expect(input).toHaveValue(text);
  fireEvent.blur(input);
  const expected = ["-DNAME=two words", "-DQUOTE=it's", ""];
  expect(parseArgs(input.value)).toEqual(expected);
  expect(useSettingsDialog.getState().staged["project|cmake.profiles"]?.value).toEqual([
    { ...DEFAULT_CMAKE_PROFILE, [key]: expected },
  ]);
  view.unmount();
  mount();
  expect(parseArgs(screen.getByLabelText<HTMLInputElement>(label).value)).toEqual(expected);
});

it("displays each profile's arguments when switching profiles", () => {
  useSettingsDialog.setState({
    base: validateSettings({
      cmake: {
        profiles: [
          { ...DEFAULT_CMAKE_PROFILE, name: "Debug" },
          { ...DEFAULT_CMAKE_PROFILE, name: "Release", cmakeArgs: ["-DMESSAGE=release build"] },
        ],
      },
    }),
    staged: {},
  });
  render(
    <PageContext.Provider value={CMAKE_CONTEXT}>
      <CMakeProfiles />
    </PageContext.Provider>,
  );
  fireEvent.change(screen.getByLabelText("CMake arguments"), { target: { value: '"unfinished ' } });
  fireEvent.click(screen.getByRole("option", { name: "Release" }));
  expect(parseArgs(screen.getByLabelText<HTMLInputElement>("CMake arguments").value)).toEqual([
    "-DMESSAGE=release build",
  ]);
});

it("lists the project's presets and saves which ones are used", async () => {
  presets.result = presetProfiles(["dev", "release"]);
  useSettingsDialog.setState({ base: validateSettings({ cmake: { enabledPresets: ["dev"] } }), staged: {} });
  render(
    <PageContext.Provider value={CMAKE_CONTEXT}>
      <CMakeProfiles />
    </PageContext.Provider>,
  );
  const dev = await screen.findByRole("checkbox", { name: "dev" });
  expect(dev).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "release" })).not.toBeChecked();
  // Presets are disabled until checked, as in CLion.
  await userEvent.click(screen.getByRole("checkbox", { name: "release" }));
  expect(useSettingsDialog.getState().staged["project|cmake.enabledPresets"]?.value).toEqual(["dev", "release"]);
  await userEvent.click(screen.getByRole("switch", { name: "Use CMakePresets.json" }));
  expect(useSettingsDialog.getState().staged["project|cmake.ignorePresets"]?.value).toBe(true);
  expect(screen.getByRole("checkbox", { name: "release" })).toBeDisabled();
});

it("shows why the presets file cannot be used", async () => {
  presets.result = { status: "ok", data: { profiles: [], presetsError: "duplicate preset 'dev'" } };
  useSettingsDialog.setState({ base: validateSettings({}), staged: {} });
  render(
    <PageContext.Provider value={CMAKE_CONTEXT}>
      <CMakeProfiles />
    </PageContext.Provider>,
  );
  expect(await screen.findByText("duplicate preset 'dev'")).toBeInTheDocument();
});

it("says the default profile is not used until it is saved", () => {
  useSettingsDialog.setState({ base: validateSettings({}), staged: {} });
  const view = render(
    <PageContext.Provider value={CMAKE_CONTEXT}>
      <CMakeProfiles />
    </PageContext.Provider>,
  );
  expect(screen.getByText(/Not saved yet/)).toBeInTheDocument();
  view.unmount();
  useSettingsDialog.setState({ base: validateSettings({ cmake: { profiles: [DEFAULT_CMAKE_PROFILE] } }), staged: {} });
  render(
    <PageContext.Provider value={CMAKE_CONTEXT}>
      <CMakeProfiles />
    </PageContext.Provider>,
  );
  expect(screen.queryByText(/Not saved yet/)).toBeNull();
});

it("hides the presets of a remote server that predates them", async () => {
  presets.result = {
    status: "error",
    error: { kind: "protocol", message: "command cmake_profiles is not available remotely", data: null },
  };
  useSettingsDialog.setState({ base: validateSettings({}), staged: {} });
  render(
    <PageContext.Provider value={CMAKE_CONTEXT}>
      <CMakeProfiles />
    </PageContext.Provider>,
  );
  await act(async () => {});
  expect(screen.queryByText(/not available remotely/)).toBeNull();
  expect(screen.queryByRole("switch", { name: "Use CMakePresets.json" })).toBeNull();
});
