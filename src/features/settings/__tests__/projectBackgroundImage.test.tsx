import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { PageContext } from "../components/context";
import { getAt, validateSettings } from "../model/schema";
import { applySettings, pendingChanges, resetPage, useSettingsDialog } from "../model/staging";
import { BEHAVIOR_PAGES } from "../pages/behavior";

const KEY = "appearance.backgroundImage";
const backend = vi.hoisted(() => ({
  global: {},
  project: undefined as unknown,
  fails: false,
  reading: Promise.resolve(),
}));

const settings = (image: unknown) => validateSettings({ appearance: { backgroundImage: image } } as never);
const globalSettings = () => settings(backend.global) as unknown as Settings;
const effective = () =>
  settings({ ...backend.global, ...(backend.project as object | undefined) }) as unknown as Settings;

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      fsReadImage: async () => ({ status: "ok", data: "data:image/png;base64,AA==" }),
      settingsGet: async () => effective(),
      settingsGetGlobal: async () => globalSettings(),
      settingsProjectHas: async () => {
        await backend.reading;
        if (backend.fails) throw new Error("not valid TOML");
        return { status: "ok", data: backend.project !== undefined };
      },
      settingsSet: async (scope: "global" | "project", _key: string, json: string) => {
        backend[scope] = JSON.parse(json) ?? undefined;
        return { status: "ok", data: effective() };
      },
    },
  };
});

const savedDialog = useSettingsDialog.getState();
const savedProject = useProject.getState();
const savedRemote = useRemote.getState();
const PAGE = { pageId: "appearance", scope: "global" } as const;

const option = BEHAVIOR_PAGES.find((p) => p.id === "appearance")
  ?.sections?.find((s) => s.title === "Background Image")
  ?.options.find((o) => o.kind === "custom");
if (option?.kind !== "custom") throw new Error("option missing");
const BackgroundImageRows = option.component;

const mount = () =>
  act(async () => {
    render(
      <PageContext.Provider value={PAGE}>
        <BackgroundImageRows />
      </PageContext.Provider>,
    );
  });

async function show(global: string, project?: string) {
  backend.global = { path: global };
  backend.project = project === undefined ? undefined : { path: project };
  useSettingsDialog.setState({
    globalBase: validateSettings(globalSettings()),
    base: validateSettings(effective()),
    staged: {},
    projectHas: {},
    newProjects: false,
  });
  await mount();
}

const path = () => screen.getByRole("textbox", { name: "Image" });
const only = () => screen.getByRole("checkbox", { name: "This project only" });
const type = (value: string) => fireEvent.change(path(), { target: { value } });
const apply = () => act(async () => void (await applySettings()));
const writes = () =>
  pendingChanges(useSettingsDialog.getState()).map((c) => [
    c.scope,
    c.key,
    c.value === null ? null : getAt(c.value, "path"),
  ]);

beforeEach(() => {
  backend.fails = false;
  backend.reading = Promise.resolve();
  useProject.setState({ project: { root: "/work/a", name: "a" } as never });
});

afterEach(() => {
  cleanup();
  useSettingsDialog.setState(savedDialog, true);
  useProject.setState(savedProject, true);
  useRemote.setState(savedRemote, true);
});

it("writes the image to the project's settings and leaves the global one", async () => {
  await show("/pics/all.png");
  expect(only()).not.toBeChecked();
  fireEvent.click(only());
  expect(path()).toHaveValue("/pics/all.png");
  type("/pics/a.png");
  expect(writes()).toEqual([["project", KEY, "/pics/a.png"]]);
  await apply();
  expect(only()).toBeChecked();
  expect(path()).toHaveValue("/pics/a.png");
  expect(getAt(backend.global, "path")).toBe("/pics/all.png");
});

it("keeps the global image for the project when nothing else is edited", async () => {
  await show("/pics/all.png");
  fireEvent.click(only());
  expect(writes()).toEqual([["project", KEY, "/pics/all.png"]]);
  await apply();
  expect(only()).toBeChecked();
  expect(writes()).toEqual([]);
});

it("shows and removes a project image equal to the global one", async () => {
  await show("/pics/all.png", "/pics/all.png");
  expect(only()).toBeChecked();
  fireEvent.click(only());
  expect(writes()).toEqual([["project", KEY, null]]);
  await apply();
  expect(only()).not.toBeChecked();
  expect(backend.project).toBeUndefined();
});

it("stays on the project while the typed path passes through the global one", async () => {
  await show("/pics/a.png");
  fireEvent.click(only());
  type("/pics/a.pn");
  type("/pics/a.png");
  expect(only()).toBeChecked();
  type("/pics/a.pngx");
  expect(writes()).toEqual([["project", KEY, "/pics/a.pngx"]]);
});

it("stays on after another settings page was shown", async () => {
  await show("/pics/all.png");
  fireEvent.click(only());
  cleanup();
  await mount();
  expect(only()).toBeChecked();
  type("/pics/a.png");
  expect(writes()).toEqual([["project", KEY, "/pics/a.png"]]);
});

it("turns an unapplied global edit into the project's", async () => {
  await show("");
  type("/pics/a.png");
  expect(writes()).toEqual([["global", KEY, "/pics/a.png"]]);
  fireEvent.click(only());
  expect(path()).toHaveValue("/pics/a.png");
  expect(writes()).toEqual([["project", KEY, "/pics/a.png"]]);
});

it("shows a project's own image, and removes it when turned off", async () => {
  await show("/pics/all.png", "/pics/a.png");
  expect(only()).toBeChecked();
  expect(path()).toHaveValue("/pics/a.png");
  fireEvent.click(only());
  expect(path()).toHaveValue("/pics/all.png");
  type("/pics/new.png");
  expect(writes()).toEqual([
    ["global", KEY, "/pics/new.png"],
    ["project", KEY, null],
  ]);
});

it("turned on again, keeps the project's image and the global edit", async () => {
  await show("/pics/all.png", "/pics/a.png");
  fireEvent.click(only());
  type("/pics/new.png");
  fireEvent.click(only());
  expect(path()).toHaveValue("/pics/a.png");
  expect(writes()).toEqual([["global", KEY, "/pics/new.png"]]);
});

it("turned on and off without a project image, writes nothing", async () => {
  await show("/pics/all.png");
  fireEvent.click(only());
  type("/pics/a.png");
  fireEvent.click(only());
  expect(path()).toHaveValue("/pics/all.png");
  expect(writes()).toEqual([]);
});

it("turned off again, puts back the global edit it started from", async () => {
  await show("/pics/all.png");
  type("/pics/new.png");
  fireEvent.click(only());
  type("/pics/a.png");
  fireEvent.click(only());
  expect(path()).toHaveValue("/pics/new.png");
  expect(writes()).toEqual([["global", KEY, "/pics/new.png"]]);
});

it("takes no edit until it is known whose image is shown", async () => {
  let answer!: () => void;
  backend.reading = new Promise<void>((resolve) => (answer = resolve));
  await show("/pics/all.png", "/pics/a.png");
  expect(path()).toHaveValue("/pics/a.png");
  expect(only()).toBeDisabled();
  type("/pics/b.png");
  expect(writes()).toEqual([]);
  await act(async () => answer());
  expect(only()).toBeChecked();
  type("/pics/b.png");
  expect(writes()).toEqual([["project", KEY, "/pics/b.png"]]);
});

it("doesn't fall back to the global image while Apply re-reads the project", async () => {
  await show("/pics/all.png");
  fireEvent.click(only());
  type("/pics/a.png");
  backend.reading = new Promise<void>(() => {});
  await apply();
  expect(only()).toBeChecked();
  expect(path()).toHaveValue("/pics/a.png");
});

it("a project can show no image while the others show the global one", async () => {
  await show("/pics/all.png");
  fireEvent.click(only());
  type("");
  expect(writes()).toEqual([["project", KEY, ""]]);
});

it.each([undefined, "/pics/a.png"])("Reset returns to what is saved (project image: %s)", async (project) => {
  await show("/pics/all.png", project);
  fireEvent.click(only());
  type("/pics/new.png");
  act(() => resetPage("appearance"));
  expect((only() as HTMLInputElement).checked).toBe(project !== undefined);
  expect(path()).toHaveValue(project ?? "/pics/all.png");
  expect(writes()).toEqual([]);
});

it("can't be changed while the project's settings can't be read", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  backend.fails = true;
  await show("/pics/all.png");
  expect(only()).toBeDisabled();
});

it("isn't offered without a project, for new projects or in a remote window", async () => {
  await show("/pics/all.png");
  const offered = () => screen.queryByRole("checkbox", { name: "This project only" }) !== null;
  expect(offered()).toBe(true);
  act(() => useSettingsDialog.setState({ newProjects: true }));
  expect(offered()).toBe(false);
  act(() => useSettingsDialog.setState({ newProjects: false }));
  act(() => useRemote.setState({ session: { host: "box" } as never }));
  expect(offered()).toBe(false);
  act(() => useRemote.setState({ session: null }));
  act(() => useProject.setState({ project: null }));
  expect(offered()).toBe(false);
  type("/pics/new.png");
  expect(writes()).toEqual([["global", KEY, "/pics/new.png"]]);
});
