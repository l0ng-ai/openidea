import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { commands, type Settings } from "@/platform/ipc";
import { useContextMenuStore } from "@/ui/Menu";
import { useSdks } from "../languages/api";
import { useProject } from "@/platform/project";
import { DEFAULT_SETTINGS, setAt } from "../model/schema";
import { applySettings, closeProjectStructure, openProjectStructure } from "../model/staging";
import { PageContext } from "../components/context";
import { RustPage } from "../languages/LanguagePages";
import { ProjectStructureDialog } from "../languages/ProjectStructurePage";

const rustContext = { pageId: "languages.rust", scope: "project" } as const;
const pickPath = vi.hoisted(() => vi.fn());
vi.mock("@/platform/choosePath", () => ({ choosePath: pickPath }));

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      settingsGetGlobal: vi.fn(async () => DEFAULT_SETTINGS),
      settingsGet: vi.fn(async () => DEFAULT_SETTINGS),
      settingsSet: vi.fn(async () => ({ status: "ok", data: DEFAULT_SETTINGS })),
      sdkInspect: vi.fn(async (kind: string, path: string) => ({
        status: "ok",
        data: {
          name: kind + " " + path,
          path,
          version: "1.90.0",
          home: null,
          extra: kind === "rust" ? "/stdlib" : null,
          source: "added",
        },
      })),
      sdkDetect: vi.fn(async () => ({ status: "ok", data: [] })),
    },
  };
});

beforeEach(() => {
  vi.resetAllMocks();
  useSdks.setState({ byKind: {}, probed: {}, loading: {}, errors: {} });
  useProject.setState({
    project: { name: "example", root: "/work/example" } as never,
    settings: structuredClone(DEFAULT_SETTINGS) as Settings,
  });
});
afterEach(() => {
  act(closeProjectStructure);
  useProject.setState({ project: null, settings: null });
});

async function addRust(path: string) {
  pickPath.mockResolvedValueOnce(path);
  fireEvent.click(screen.getByRole("button", { name: "Add SDK" }));
  const item = useContextMenuStore
    .getState()
    .menu!.items.find((item) => "label" in item && item.label === "Add Rust from Disk…");
  if (!item || !("run" in item)) throw Error("Missing Rust action");
  await act(async () => {
    item.run?.();
  });
  expect(commands.sdkInspect).toHaveBeenCalledWith("rust", path);
}

const useSelected = () => fireEvent.click(screen.getByRole("button", { name: "Use as Project SDK" }));

it("edits the shared installation and only changes the current project's active toolchain", async () => {
  let global = await commands.settingsGetGlobal();
  const selected = new Map<string, string>();
  const root = () => useProject.getState().project!.root;
  const effective = () => setAt(global, "languages.rust.toolchain", selected.get(root()) ?? "");
  vi.mocked(commands.settingsGetGlobal).mockImplementation(async () => global);
  vi.mocked(commands.settingsGet).mockImplementation(async () => effective());
  vi.mocked(commands.settingsSet).mockImplementation(async (scope, key, json) => {
    if (scope === "global") global = setAt(global, key, JSON.parse(json));
    else if (key === "languages.rust.toolchain") selected.set(root(), JSON.parse(json));
    return { status: "ok", data: effective() };
  });

  render(<ProjectStructureDialog />);
  async function open(root: string) {
    await act(async () => {
      closeProjectStructure();
      useProject.setState({ project: { root, name: root } as never });
      useProject.setState({ settings: effective() });
      openProjectStructure("sdks");
    });
  }
  async function apply() {
    await act(async () => {
      expect(await applySettings()).toBe(true);
    });
  }

  await open("/a");
  await addRust("/stable/bin");
  await addRust("/old/bin");
  useSelected();
  await apply();

  await open("/b");
  fireEvent.click(screen.getByRole("option", { name: /old/ }));
  useSelected();
  await apply();
  expect(selected.get("/a")).toBe("/old/bin");
  expect(selected.get("/b")).toBe("/old/bin");

  await open("/a");
  fireEvent.click(screen.getByRole("option", { name: /old/ }));
  pickPath.mockResolvedValueOnce("/new/bin");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Edit SDK…" })));
  await apply();
  expect(global.languages?.sdks?.rust).toEqual(["/stable/bin", "/new/bin"]);
  expect(selected.get("/a")).toBe("/new/bin");

  await open("/b");
  expect(selected.get("/b")).toBe("/old/bin");
  const page = render(
    <PageContext.Provider value={rustContext}>
      <RustPage />
    </PageContext.Provider>,
  );
  const field = page.getByLabelText("Toolchain location");
  expect(field).toHaveTextContent("/old/bin");
  fireEvent.click(field);
  const options = within(screen.getByRole("listbox", { name: "Toolchain location" }));
  expect(options.getByRole("option", { name: /new\/bin/ })).toBeVisible();
});

it("discards staged registrations, removals and selections on Cancel", async () => {
  render(<ProjectStructureDialog />);
  await act(async () => openProjectStructure("sdks"));
  await addRust("/stable/bin");
  fireEvent.click(screen.getByRole("button", { name: "Remove SDK" }));
  expect(screen.queryByRole("option", { name: /stable/ })).toBeNull();
  await addRust("/nightly/bin");
  useSelected();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await act(async () => openProjectStructure("sdks"));
  expect(screen.queryByRole("option", { name: /nightly/ })).toBeNull();
  expect(commands.settingsSet).not.toHaveBeenCalled();
});
