import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ settingsSet: vi.fn(), languages: vi.fn(), notify: vi.fn() }));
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
const floating = vi.hoisted(() => ({ references: [] as unknown[] }));
vi.mock("@floating-ui/react-dom", async (original) => {
  const real = await original<typeof import("@floating-ui/react-dom")>();
  return {
    ...real,
    useFloating: (options: Parameters<typeof real.useFloating>[0]) => {
      floating.references.push(options?.elements?.reference);
      return real.useFloating(options);
    },
  };
});
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: api.notify }),
}));
vi.mock("@/platform/project", async (original) => ({
  ...(await original<typeof import("@/platform/project")>()),
  loadSettings: vi.fn(async () => {}),
}));

import { onActionExecuted } from "@/platform/actions";
import { notifyFilesMoved } from "@/platform/fileOps";
import { languageListChanged } from "@/platform/languageList";
import { useProject } from "@/platform/project";
import { ContextMenuHost, showContextMenu } from "@/ui";
import { menuGroupItems, prepareMenuGroups, useContributions } from "@/workbench/contributions";
import { activateFileTypes } from "./fileTypesRuntime";

const PATH = "/p/src/notes.txt";
// Alphabetical, as the popup lists them.
const LANGS = [
  { id: "plaintext", name: "Plain Text", extensions: ["txt"] },
  { id: "python", name: "Python", extensions: [] },
  { id: "typescript", name: "TypeScript", extensions: [] },
  { id: "typst", name: "Typst", extensions: [] },
  { id: "my-plugin-lang", name: "Zephyr (plugin)", extensions: [] },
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
async function openPopup(
  menu: "projectView" | "editorTab" = "projectView",
  how: "hover and click" | "click" | "hover and Enter" = "hover and click",
) {
  render(<Workbench />);
  const owner = screen.getByRole("button", { name: "notes.txt" });
  owner.focus();
  const ctx = { paths: [PATH], dirs: [false] };
  await prepareMenuGroups(menu, ctx);
  // Another row comes first, as in the real menus: the menu focuses it on opening.
  const items = [{ label: "Copy Path/Reference…", run: () => {} }, ...menuGroupItems(menu, ctx)];
  act(() => showContextMenu({ x: 10, y: 10 }, items, { owner }));
  const row = screen.getByRole("menuitem", { name: "Override File Type" });
  row.getBoundingClientRect = () => new DOMRect(40, 200, 180, 24);
  // The pointer highlights the row without focusing it; a quick click can land before it does.
  if (how !== "click") fireEvent.pointerEnter(row, { clientX: 60, clientY: 210 });
  // Enter goes to the focused row, which hovering doesn't change.
  if (how === "hover and Enter") fireEvent.keyDown(document.activeElement!, { key: "Enter" });
  else fireEvent.click(row);
  return screen.findByLabelText("Filter languages");
}

const names = () => screen.getAllByRole("option").map((o) => o.textContent);

beforeEach(async () => {
  api.languages.mockReset().mockResolvedValue(LANGS);
  api.settingsSet.mockReset().mockResolvedValue({ status: "ok", data: null });
  api.notify.mockReset();
  recorded.length = 0;
  stopRecording = onActionExecuted((id, arg) => recorded.push([id, arg]));
  useProject.setState({
    project: { root: "/p" } as never,
    settings: { files: { fileTypeOverrides: { "src/notes.txt": "plaintext" } } } as never,
  });
  dispose = activateFileTypes();
  languageListChanged();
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

  it("distinguishes languages from plugins with the same display name", async () => {
    api.languages.mockResolvedValue([...LANGS, { id: "plugin-python", name: "Python", extensions: [] }]);
    languageListChanged();
    const search = await openPopup();
    fireEvent.change(search, { target: { value: "plugin-python" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByRole("option")).toHaveTextContent("plugin-python");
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

  it("opens next to the row the pointer chose", async () => {
    await openPopup();
    const anchored = floating.references.at(-1) as { getBoundingClientRect(): DOMRect };
    expect(anchored.getBoundingClientRect()).toMatchObject({ left: 40, top: 200, right: 220 });
  });

  it("opens next to the clicked row while another row is still the active one", async () => {
    await openPopup("projectView", "click");
    const anchored = floating.references.at(-1) as { getBoundingClientRect(): DOMRect };
    expect(anchored.getBoundingClientRect()).toMatchObject({ left: 40, top: 200, right: 220 });
  });

  it("opens next to the hovered row chosen with Enter", async () => {
    await openPopup("projectView", "hover and Enter");
    const anchored = floating.references.at(-1) as { getBoundingClientRect(): DOMRect };
    expect(anchored.getBoundingClientRect()).toMatchObject({ left: 40, top: 200, right: 220 });
  });

  it("records choosing the current language again, as the submenu did", async () => {
    const search = await openPopup();
    fireEvent.change(search, { target: { value: "plain" } });
    await act(async () => void fireEvent.keyDown(search, { key: "Enter" }));
    expect(recorded).toEqual([["file.overrideFileType", { path: PATH, language: "plaintext" }]]);
  });

  it("closes on Escape without a change and gives focus back", async () => {
    const search = await openPopup();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Override File Type" })).not.toBeInTheDocument();
    expect(api.settingsSet).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
    expect(screen.getByRole("button", { name: "notes.txt" })).toHaveFocus();
  });

  it("keeps the filter focused on an empty result and supports choosing with the arrow keys", async () => {
    const search = await openPopup();
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: "xyzxyz" } });
    expect(screen.getByText("No languages match.")).toBeInTheDocument();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(api.settingsSet).not.toHaveBeenCalled();
    expect(search).toHaveFocus();

    fireEvent.change(search, { target: { value: "typ" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    await act(async () => void fireEvent.keyDown(search, { key: "Enter" }));
    expect(recorded).toEqual([["file.overrideFileType", { path: PATH, language: "typst" }]]);
  });
});

describe("Override File Type after Rename and Move", () => {
  const overrides = (value: Record<string, string>) =>
    useProject.setState({ settings: { files: { fileTypeOverrides: value } } as never });
  const written = () => JSON.parse(api.settingsSet.mock.calls.at(-1)![2] as string) as Record<string, string>;

  it("follows a renamed file", async () => {
    await notifyFilesMoved([{ from: PATH, to: "/p/src/readme.md" }]);
    expect(api.settingsSet).toHaveBeenCalledWith(
      "project",
      "files.fileTypeOverrides",
      JSON.stringify({ "src/readme.md": "plaintext" }),
    );
  });

  it("follows the files of a moved folder and leaves the others", async () => {
    overrides({ "src/a/x.txt": "python", "src2/y.txt": "typst", "other.txt": "typescript" });
    await notifyFilesMoved([{ from: "/p/src", to: "/p/lib/src" }]);
    expect(written()).toEqual({ "lib/src/a/x.txt": "python", "src2/y.txt": "typst", "other.txt": "typescript" });
  });

  it("keeps the override of a file moved out of the project and back", async () => {
    await notifyFilesMoved([{ from: PATH, to: "/elsewhere/notes.txt" }]);
    expect(written()).toEqual({ "/elsewhere/notes.txt": "plaintext" });
    overrides(written());
    await notifyFilesMoved([{ from: "/elsewhere/notes.txt", to: PATH }]);
    expect(written()).toEqual({ "src/notes.txt": "plaintext" });
  });

  it("follows the moves in order, as Undo of a swap makes them", async () => {
    overrides({ "a.txt": "python", "b.txt": "typst" });
    await notifyFilesMoved([
      { from: "/p/a.txt", to: "/p/tmp.txt" },
      { from: "/p/b.txt", to: "/p/a.txt" },
      { from: "/p/tmp.txt", to: "/p/b.txt" },
    ]);
    expect(written()).toEqual({ "b.txt": "python", "a.txt": "typst" });
  });

  it("writes nothing when no file with an override moved", async () => {
    await notifyFilesMoved([{ from: "/p/src/other.txt", to: "/p/src/renamed.txt" }]);
    await notifyFilesMoved([{ from: "/p/src/notes.txt.bak", to: "/p/notes.txt.bak" }]);
    await notifyFilesMoved([]);
    expect(api.settingsSet).not.toHaveBeenCalled();
  });

  it("saves moves that overlap one after another, each from the last saved overrides", async () => {
    overrides({ "a.txt": "python", "b.txt": "typst" });
    api.settingsSet.mockImplementation(async (_scope: string, _key: string, json: string) => {
      await new Promise((r) => setTimeout(r, 5));
      overrides(JSON.parse(json) as Record<string, string>);
      return { status: "ok", data: null };
    });
    await Promise.all([
      notifyFilesMoved([{ from: "/p/a.txt", to: "/p/lib/a.txt" }]),
      notifyFilesMoved([{ from: "/p/b.txt", to: "/p/lib/b.txt" }]),
    ]);
    expect(api.settingsSet).toHaveBeenCalledTimes(2);
    expect(written()).toEqual({ "lib/a.txt": "python", "lib/b.txt": "typst" });
  });

  it("reports a failed save and still saves the next move", async () => {
    api.settingsSet.mockRejectedValueOnce(new Error("settings.toml is read-only"));
    await notifyFilesMoved([{ from: PATH, to: "/p/src/readme.md" }]);
    expect(api.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", body: "Error: settings.toml is read-only" }),
    );
    await notifyFilesMoved([{ from: PATH, to: "/p/src/other.md" }]);
    expect(written()).toEqual({ "src/other.md": "plaintext" });
  });

  it("leaves an absolute key inside the project alone when another file moves", async () => {
    overrides({ "/p/src/a.txt": "python", "src/b.txt": "typst" });
    await notifyFilesMoved([{ from: "/p/src/b.txt", to: "/p/src/c.txt" }]);
    expect(written()).toEqual({ "/p/src/a.txt": "python", "src/c.txt": "typst" });
  });

  it("drops a move queued behind a save once another project is open", async () => {
    let release = () => {};
    api.settingsSet.mockImplementationOnce(() => new Promise((r) => (release = () => r({ status: "ok", data: null }))));
    const first = notifyFilesMoved([{ from: PATH, to: "/p/src/readme.md" }]);
    await vi.waitFor(() => expect(api.settingsSet).toHaveBeenCalled());
    overrides({ "/p/src/readme.md": "plaintext" });
    const second = notifyFilesMoved([{ from: "/p/src/readme.md", to: "/p/src/b.md" }]);
    useProject.setState({ project: { root: "/q" } as never });
    release();
    await Promise.all([first, second]);
    expect(api.settingsSet).toHaveBeenCalledTimes(1);
  });

  it("stops following moves once deactivated", async () => {
    act(() => dispose());
    try {
      await notifyFilesMoved([{ from: PATH, to: "/p/src/readme.md" }]);
      expect(api.settingsSet).not.toHaveBeenCalled();
    } finally {
      dispose = activateFileTypes();
    }
  });
});
