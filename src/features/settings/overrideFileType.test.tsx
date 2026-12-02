import { act, fireEvent, render, screen } from "@testing-library/react";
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

import { onActionExecuted } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { ContextMenuHost, showContextMenu } from "@/ui";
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
let stopRecording: () => void;
const recorded: unknown[] = [];

function Workbench() {
  return (
    <>
      <button type="button">notes.txt</button>
      <ContextMenuHost />
      {[...useContributions.getState().overlays.values()].map(({ id, component: C }) => (
        <C key={id} />
      ))}
    </>
  );
}

/** Right-click the file, choose Override File Type: returns the popup's filter field. */
async function openPopup(menu: "projectView" | "editorTab" = "projectView") {
  render(<Workbench />);
  const owner = screen.getByRole("button", { name: "notes.txt" });
  owner.focus();
  const ctx = { paths: [PATH], dirs: [false] };
  await prepareMenuGroups(menu, ctx);
  act(() => showContextMenu({ x: 10, y: 10 }, menuGroupItems(menu, ctx), { owner }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Override File Type" }));
  return screen.findByLabelText("Filter languages");
}

const names = () => screen.getAllByRole("option").map((o) => o.textContent);

beforeEach(async () => {
  api.languages.mockReset().mockResolvedValue(LANGS);
  api.settingsSet.mockReset().mockResolvedValue({ status: "ok", data: null });
  recorded.length = 0;
  stopRecording = onActionExecuted((id, arg) => recorded.push([id, arg]));
  useProject.setState({
    project: { root: "/p" } as never,
    settings: { files: { fileTypeOverrides: { "src/notes.txt": "plaintext" } } } as never,
  });
  dispose = activateFileTypes();
  await act(async () => {});
});

afterEach(() => {
  // The popup's state outlives the rendered tree: close one a test left open.
  const open = screen.queryByLabelText("Filter languages");
  if (open) fireEvent.keyDown(open, { key: "Escape" });
  stopRecording();
  act(() => dispose());
  useProject.setState({ project: null, settings: null });
});

describe("Override File Type (#7553)", () => {
  it.each(["projectView", "editorTab"] as const)(
    "opens a list from the %s menu that filters as you type",
    async (menu) => {
      const search = await openPopup(menu);
      expect(names()).toEqual(LANGS.map((l) => l.name));
      fireEvent.change(search, { target: { value: "typ" } });
      expect(names()).toEqual(["TypeScript", "Typst"]);
    },
  );

  it("marks the current override and keeps Revert in the menu", async () => {
    const ctx = { paths: [PATH], dirs: [false] };
    await prepareMenuGroups("projectView", ctx);
    expect(menuGroupItems("projectView", ctx).map((i) => ("label" in i ? i.label : i.kind))).toEqual([
      "Override File Type",
      "Revert File Type Override",
      "separator",
    ]);
    await openPopup();
    const marked = screen.getAllByRole("option").filter((o) => o.querySelector("svg"));
    expect(marked.map((o) => o.textContent)).toEqual(["Plain Text"]);
  });

  it("applies the highlighted language on Enter, records one macro step and gives focus back", async () => {
    const search = await openPopup();
    fireEvent.change(search, { target: { value: "zeph" } });
    await act(async () => void fireEvent.keyDown(search, { key: "Enter" }));
    expect(screen.queryByLabelText("Filter languages")).not.toBeInTheDocument();
    expect(api.settingsSet).toHaveBeenCalledWith(
      "project",
      "files.fileTypeOverrides",
      JSON.stringify({ "src/notes.txt": "my-plugin-lang" }),
    );
    expect(recorded).toEqual([["file.overrideFileType", { path: PATH, language: "my-plugin-lang" }]]);
    expect(screen.getByRole("button", { name: "notes.txt" })).toHaveFocus();
  });

  it("closes on Escape without a change and gives focus back", async () => {
    const search = await openPopup();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Override File Type" })).not.toBeInTheDocument();
    expect(api.settingsSet).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(screen.getByRole("button", { name: "notes.txt" })).toHaveFocus();
  });
});
