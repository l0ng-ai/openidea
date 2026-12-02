import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ settingsSet: vi.fn(), languages: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    call: (p: unknown) => p,
    commands: {
      ...real.commands,
      languages: () => api.languages(),
      settingsSet: (...args: unknown[]) => api.settingsSet(...args),
    },
  };
});
vi.mock("@/platform/project", async (original) => ({
  ...(await original<typeof import("@/platform/project")>()),
  loadSettings: vi.fn(async () => {}),
}));

import { executeAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import type { MenuItem } from "@/ui";
import { menuGroupItems, prepareMenuGroups, useContributions } from "@/workbench/contributions";
import { activateFileTypes } from "./fileTypesRuntime";

const PATH = "/p/src/notes.txt";
// Alphabetical, as the popup lists them.
const LANGS = [
  { id: "plaintext", name: "Plain Text" },
  { id: "python", name: "Python" },
  { id: "typescript", name: "TypeScript" },
  { id: "typst", name: "Typst" },
  { id: "my-plugin-lang", name: "Zephyr (plugin)" },
];

let dispose: () => void;

async function overrideItem(menu: "projectView" | "editorTab") {
  const ctx = { paths: [PATH], dirs: [false] };
  await prepareMenuGroups(menu, ctx);
  return menuGroupItems(menu, ctx).find((i) => "label" in i && i.label === "Override File Type") as
    | Extract<MenuItem, { kind: "action" }>
    | undefined;
}

function Overlays() {
  return (
    <>
      {[...useContributions.getState().overlays.values()].map(({ id, component: C }) => (
        <C key={id} />
      ))}
    </>
  );
}

beforeEach(async () => {
  api.languages.mockReset().mockResolvedValue(LANGS);
  api.settingsSet.mockReset().mockResolvedValue({ status: "ok", data: null });
  useProject.setState({
    project: { root: "/p" } as never,
    settings: { files: { fileTypeOverrides: { "src/notes.txt": "plaintext" } } } as never,
  });
  dispose = activateFileTypes();
  await act(async () => {});
});

afterEach(() => {
  act(() => dispose());
  useProject.setState({ project: null, settings: null });
});

describe("Override File Type (#7553)", () => {
  it.each(["projectView", "editorTab"] as const)("opens a filterable list from the %s menu", async (menu) => {
    const item = await overrideItem(menu);
    expect(item).toMatchObject({ kind: "action", action: "file.overrideFileType", arg: { path: PATH } });
    render(<Overlays />);
    await act(async () => void executeAction(item!.action, item!.arg));
    const search = screen.getByLabelText("Filter languages");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(LANGS.map((l) => l.name));
    fireEvent.change(search, { target: { value: "typ" } });
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["TypeScript", "Typst"]);
  });

  it("marks the current override and keeps Revert in the menu", async () => {
    const ctx = { paths: [PATH], dirs: [false] };
    await prepareMenuGroups("projectView", ctx);
    expect(menuGroupItems("projectView", ctx).map((i) => ("label" in i ? i.label : i.kind))).toEqual([
      "Override File Type",
      "Revert File Type Override",
      "separator",
    ]);
    render(<Overlays />);
    await act(async () => void executeAction("file.overrideFileType", { path: PATH }));
    const marked = screen.getAllByRole("option").filter((o) => o.querySelector("svg"));
    expect(marked.map((o) => o.textContent)).toEqual(["Plain Text"]);
  });

  it("applies the highlighted language on Enter", async () => {
    render(<Overlays />);
    await act(async () => void executeAction("file.overrideFileType", { path: PATH }));
    const search = screen.getByLabelText("Filter languages");
    fireEvent.change(search, { target: { value: "zeph" } });
    await act(async () => void fireEvent.keyDown(search, { key: "Enter" }));
    expect(screen.queryByLabelText("Filter languages")).not.toBeInTheDocument();
    expect(api.settingsSet).toHaveBeenCalledWith(
      "project",
      "files.fileTypeOverrides",
      JSON.stringify({ "src/notes.txt": "my-plugin-lang" }),
    );
  });

  it("closes on Escape without a change", async () => {
    render(<Overlays />);
    await act(async () => void executeAction("file.overrideFileType", { path: PATH }));
    const dialog = screen.getByRole("dialog", { name: "Override File Type" });
    fireEvent.keyDown(within(dialog).getByLabelText("Filter languages"), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Override File Type" })).not.toBeInTheDocument();
    expect(api.settingsSet).not.toHaveBeenCalled();
  });
});
