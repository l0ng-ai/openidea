import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { AndroidModule, ProjectInfo } from "@/platform/ipc";
import { commands } from "@/platform/ipc";
import { chooseVariant, mainAndroidModule, useAndroidModules } from "@/platform/android";
import { useProject } from "@/platform/project";
import {
  AndroidVariantChooser,
  selectAndroidVariant,
  toggleAndroidVariants,
  useAndroidVariantMenu,
} from "./AndroidVariantChooser";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      androidModules: vi.fn(async () => ({ status: "ok", data: [] })),
      settingsSet: vi.fn(async (_scope: string, _key: string, value: string) => ({
        status: "ok",
        data: { languages: { android: { sdk: "", buildVariants: JSON.parse(value) } } },
      })),
    },
  };
});

const variant = (name: string, buildType: string, flavors: string[] = []) => ({ name, buildType, flavors });
const module = (path: string, kind: string, selected: string, variants: string[]): AndroidModule => ({
  path,
  dir: `/p/${path.slice(1)}`,
  kind,
  namespace: null,
  compileSdk: "android-36",
  minSdk: 24,
  targetSdk: 36,
  variants: variants.map((v) => variant(v, v.endsWith("Release") || v === "release" ? "release" : "debug")),
  selected,
  applicationId: null,
  assembleTask: null,
  unitTestTask: null,
  androidTestTask: null,
  launcherActivity: null,
  sourceRoots: [],
});
const app = module(":app", "application", "freeDebug", ["freeDebug", "freeRelease", "paidDebug", "paidRelease"]);
const core = module(":core", "library", "debug", ["debug", "release"]);

beforeEach(() => {
  useAndroidVariantMenu.setState({ open: false });
  const settings = { languages: { android: { sdk: "", buildVariants: { ":core": "release" } } } };
  useProject.setState({ project: { root: "/p" } as ProjectInfo, settings: settings as never });
  useAndroidModules.setState({ modules: [] });
  vi.mocked(commands.settingsSet).mockClear();
});
afterEach(cleanup);

describe("Build Variant chooser", () => {
  it("shows nothing until a Gradle sync reports an Android module", () => {
    const { container } = render(<AndroidVariantChooser />);
    expect(container).toBeEmptyDOMElement();
  });

  it("names the application's variant, not a library's", () => {
    render(<AndroidVariantChooser />);
    act(() => useAndroidModules.setState({ modules: [core, app] }));
    expect(screen.getByRole("button", { name: "Build variant: freeDebug" })).toHaveTextContent("freeDebug");
    expect(mainAndroidModule([core])?.path).toBe(":core");
    expect(mainAndroidModule([])).toBeUndefined();
  });

  it("lists one module's variants directly, checked on the selected one", async () => {
    render(<AndroidVariantChooser />);
    act(() => useAndroidModules.setState({ modules: [app] }));
    act(() => toggleAndroidVariants());
    const items = await screen.findAllByRole("menuitemcheckbox");
    expect(items.map((i) => i.textContent)).toEqual(["freeDebug", "freeRelease", "paidDebug", "paidRelease"]);
    expect(items[0]).toHaveAttribute("aria-checked", "true");
  });

  it("saves a module's variant without touching the other modules' choices", async () => {
    useAndroidModules.setState({ modules: [app, core] });
    await selectAndroidVariant(":app", "paidRelease");
    expect(commands.settingsSet).toHaveBeenCalledWith(
      "project",
      "languages.android.buildVariants",
      JSON.stringify({ ":core": "release", ":app": "paidRelease" }),
    );
    expect(useProject.getState().settings?.languages?.android?.buildVariants).toEqual({
      ":core": "release",
      ":app": "paidRelease",
    });
    expect(useAndroidVariantMenu.getState().open).toBe(false);
  });

  it("drops a queued choice when another project opened before it was saved", async () => {
    useAndroidModules.setState({ modules: [app, core] });
    const first = selectAndroidVariant(":app", "paidRelease");
    const second = selectAndroidVariant(":core", "debug");
    useProject.setState({ project: { root: "/other" } as ProjectInfo });
    await Promise.all([first, second]);
    expect(commands.settingsSet).not.toHaveBeenCalled();
  });

  it("keeps both choices when the second is made before the first is saved", async () => {
    useAndroidModules.setState({ modules: [app, core] });
    const first = selectAndroidVariant(":app", "paidRelease");
    const second = selectAndroidVariant(":core", "debug");
    await Promise.all([first, second]);
    expect(vi.mocked(commands.settingsSet).mock.calls.at(-1)?.[2]).toBe(
      JSON.stringify({ ":core": "debug", ":app": "paidRelease" }),
    );
    expect(useProject.getState().settings?.languages?.android?.buildVariants).toEqual({
      ":core": "debug",
      ":app": "paidRelease",
    });
  });

  it("never opens the menu in a project without build variants", () => {
    toggleAndroidVariants();
    expect(useAndroidVariantMenu.getState().open).toBe(false);
    useAndroidModules.setState({ modules: [module(":newkmp", "kmp-library", "", [])] });
    toggleAndroidVariants();
    expect(useAndroidVariantMenu.getState().open).toBe(false);
    useAndroidModules.setState({ modules: [app] });
    toggleAndroidVariants();
    expect(useAndroidVariantMenu.getState().open).toBe(true);
  });

  it("sets every module having the variant from All Modules", () => {
    expect(chooseVariant({ ":core": "release" }, [app, core], "freeRelease")).toEqual({
      ":core": "release",
      ":app": "freeRelease",
    });
    expect(chooseVariant({}, [app, core], "debug")).toEqual({ ":core": "debug" });
    expect(chooseVariant({ ":x": "a" }, [], "debug")).toEqual({ ":x": "a" });
  });
});
