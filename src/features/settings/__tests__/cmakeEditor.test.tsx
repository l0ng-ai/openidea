import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_CMAKE_PROFILE, type CMakeProfileValid } from "@/platform/cmakeSettings";
import { parseArgs } from "@/platform/commandLine";
import { PageContext } from "../components/context";
import { validateSettings } from "../model/schema";
import { useSettingsDialog } from "../model/staging";
import { cacheOverride, CMakeProfiles, withCacheValue } from "../pages/cmake";

const cache = vi.hoisted(() => ({ entries: [] as object[] }));
const presets = vi.hoisted(() => ({ result: { status: "ok", data: { profiles: [], presetsError: null } } as object }));
const presetProfiles = (names: string[]) => ({
  status: "ok",
  data: {
    profiles: names.map((name) => ({
      name,
      buildType: "Debug",
      generator: "Ninja",
      cmakeArgs: [],
      buildDir: `out/${name}`,
      buildArgs: [],
      env: { FROM: name },
      enabled: false,
      toolchain: "",
      preset: { configure: name },
    })),
    presetsError: null,
  },
});
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      cmakeProfiles: vi.fn(async () => presets.result),
      cmakeCache: vi.fn(async () => ({ status: "ok", data: cache.entries })),
    },
  };
});

const savedDialog = useSettingsDialog.getState();
const profileActions = () => within(screen.getByRole("toolbar", { name: "CMake profile actions" }));
const CMAKE_CONTEXT = { pageId: "build.cmake", scope: "project" } as const;
afterEach(() => {
  cleanup();
  presets.result = { status: "ok", data: { profiles: [], presetsError: null } };
  cache.entries = [];
  useSettingsDialog.setState(savedDialog, true);
});

it.each([
  ["CMake options", "cmakeArgs"],
  ["Build options", "buildArgs"],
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
  fireEvent.change(screen.getByLabelText("CMake options"), { target: { value: '"unfinished ' } });
  fireEvent.click(screen.getByRole("option", { name: "Release" }));
  expect(parseArgs(screen.getByLabelText<HTMLInputElement>("CMake options").value)).toEqual([
    "-DMESSAGE=release build",
  ]);
});

it("lists presets with the profiles, read-only, enabled one by one and copied to edit", async () => {
  presets.result = presetProfiles(["dev", "release"]);
  useSettingsDialog.setState({
    base: validateSettings({ cmake: { profiles: [DEFAULT_CMAKE_PROFILE], enabledPresets: ["dev"] } }),
    staged: {},
  });
  render(
    <PageContext.Provider value={CMAKE_CONTEXT}>
      <CMakeProfiles />
    </PageContext.Provider>,
  );
  await screen.findByRole("option", { name: /^release/ });
  expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Debug", "devpreset", "releasepreset"]);
  // Presets are disabled until enabled, as in CLion.
  fireEvent.click(screen.getByRole("option", { name: /^release/ }));
  const enable = screen.getByRole("checkbox", { name: "Enable profile" });
  expect(enable).not.toBeChecked();
  expect(screen.getByLabelText<HTMLInputElement>("Build directory")).toHaveAttribute("readonly");
  expect(profileActions().getByRole("button", { name: "Remove" })).toBeDisabled();
  await userEvent.click(enable);
  expect(useSettingsDialog.getState().staged["project|cmake.enabledPresets"]?.value).toEqual(["dev", "release"]);
  // A copy is a profile of one's own, editable.
  fireEvent.keyDown(screen.getByRole("listbox", { name: "CMake profiles" }), { key: "d", ctrlKey: true });
  const copied = useSettingsDialog.getState().staged["project|cmake.profiles"]?.value as CMakeProfileValid[];
  expect(copied.map((p) => p.name)).toEqual(["Debug", "release-copy"]);
  expect(copied[1]).toMatchObject({ buildDir: "out/release", generator: "Ninja", env: { FROM: "release" } });
  expect(screen.getByLabelText<HTMLInputElement>("Build directory")).not.toHaveAttribute("readonly");
  await userEvent.click(screen.getByRole("switch", { name: "Use CMakePresets.json" }));
  expect(useSettingsDialog.getState().staged["project|cmake.ignorePresets"]?.value).toBe(true);
  expect(screen.queryByRole("option", { name: /^dev/ })).toBeNull();
});

it("disables, moves and removes saved profiles", async () => {
  const profile = (name: string) => ({ ...DEFAULT_CMAKE_PROFILE, name });
  useSettingsDialog.setState({
    base: validateSettings({ cmake: { profiles: [profile("A"), profile("B")] } }),
    staged: {},
  });
  render(
    <PageContext.Provider value={CMAKE_CONTEXT}>
      <CMakeProfiles />
    </PageContext.Provider>,
  );
  const staged = () => useSettingsDialog.getState().staged["project|cmake.profiles"]?.value as CMakeProfileValid[];
  await userEvent.click(screen.getByRole("checkbox", { name: "Enable profile" }));
  expect(staged()[0]!.enabled).toBe(false);
  fireEvent.click(profileActions().getByRole("button", { name: "Move Down" }));
  expect(staged().map((p) => p.name)).toEqual(["B", "A"]);
  fireEvent.click(profileActions().getByRole("button", { name: "Remove" }));
  expect(staged().map((p) => p.name)).toEqual(["B"]);
});

it("enables every preset until one is turned off", async () => {
  presets.result = presetProfiles(["dev", "release"]);
  useSettingsDialog.setState({ base: validateSettings({}), staged: {} });
  render(
    <PageContext.Provider value={CMAKE_CONTEXT}>
      <CMakeProfiles />
    </PageContext.Provider>,
  );
  await screen.findByRole("option", { name: /^release/ });
  fireEvent.click(screen.getByRole("option", { name: /^release/ }));
  const enable = screen.getByRole("checkbox", { name: "Enable profile" });
  expect(enable).toBeChecked();
  await userEvent.click(enable);
  expect(useSettingsDialog.getState().staged["project|cmake.enabledPresets"]?.value).toEqual(["dev"]);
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

it("edits cache variables through the profile's CMake options, as CLion", async () => {
  const entry = (name: string, kind: string, value: string, advanced = false) => ({
    name,
    kind,
    value,
    help: "",
    advanced,
  });
  cache.entries = [
    entry("CMAKE_BUILD_TYPE", "STRING", "Debug"),
    entry("BUILD_TESTS", "BOOL", "ON"),
    entry("CMAKE_AR", "FILEPATH", "/usr/bin/ar", true),
  ];
  useSettingsDialog.setState({
    base: validateSettings({ cmake: { profiles: [{ ...DEFAULT_CMAKE_PROFILE, cmakeArgs: ["-DMINE=1"] }] } }),
    staged: {},
  });
  render(
    <PageContext.Provider value={CMAKE_CONTEXT}>
      <CMakeProfiles />
    </PageContext.Provider>,
  );
  const table = await screen.findByRole("table", { name: "Cache variables" });
  // Advanced variables are hidden until asked for; set-but-unknown ones are listed too.
  expect(within(table).queryByText("CMAKE_AR")).toBeNull();
  expect(within(table).getByText("MINE")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("checkbox", { name: "Show advanced" }));
  expect(within(table).getByText("CMAKE_AR")).toBeInTheDocument();
  const args = () => {
    const staged = useSettingsDialog.getState().staged["project|cmake.profiles"];
    return (staged!.value as CMakeProfileValid[])[0]!.cmakeArgs;
  };
  fireEvent.change(within(table).getByLabelText("CMAKE_BUILD_TYPE"), { target: { value: "Release" } });
  expect(args()).toEqual(["-DMINE=1", "-DCMAKE_BUILD_TYPE:STRING=Release"]);
  await userEvent.click(within(table).getByRole("checkbox", { name: "BUILD_TESTS" }));
  expect(args()).toContain("-DBUILD_TESTS:BOOL=OFF");
  fireEvent.click(within(table).getAllByRole("button", { name: "Revert" })[0]!);
  expect(args()).not.toContain("-DCMAKE_BUILD_TYPE:STRING=Release");
});

it("reads and rewrites -D options", () => {
  expect(cacheOverride("-DNAME=a=b")).toEqual({ name: "NAME", value: "a=b" });
  expect(cacheOverride("-DNAME:BOOL=ON")).toEqual({ name: "NAME", value: "ON" });
  expect(cacheOverride("-G")).toBeNull();
  const entry = { name: "NAME", kind: "STRING" };
  expect(withCacheValue(["-DNAME=old", "-DOTHER=1"], entry, "new")).toEqual(["-DOTHER=1", "-DNAME:STRING=new"]);
  expect(withCacheValue(["-DNAME:STRING=old"], entry, null)).toEqual([]);
});
