import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileMove } from "@/bindings";

const tree = vi.hoisted(() => ({ loadDir: vi.fn(async () => {}), revealPath: vi.fn() }));
vi.mock("@/features/project-tree/store", async (original) => ({
  ...(await original<typeof import("@/features/project-tree/store")>()),
  ...tree,
}));

import { setRefactorBackendForTests } from "@/features/project-tree/fileRefactor";
import { registerActions } from "@/platform/actions";
import { commands, type LanguageInfo_Serialize as LanguageInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { ContextMenuHost, showContextMenu } from "@/ui";
import {
  menuGroupItems,
  prepareMenuGroups,
  provideEditorService,
  provideNotificationService,
  useProjectViewRoots,
  type EditorService,
} from "@/workbench/contributions";
import { LanguagePopupHost } from "@/workbench/LanguagePopup";
import { notificationServiceImpl } from "@/workbench/notificationStore";
import { activate } from "..";
import { changeScratchLanguage } from "../changeLanguage";
import { scratchBackend, setScratchBackend, tauriScratchBackend } from "../scratches";

const DIR = "/data/scratches";
const language = (id: string, name: string, extensions: string[], filenames: string[] = []) =>
  ({ id, name, extensions, filenames }) as unknown as LanguageInfo;
const LANGS = [
  language("plaintext", "Plain Text", ["txt"]),
  language("python", "Python", ["py", "pyi"]),
  language("typescript", "TypeScript", ["ts", "mts", "cts"]),
  language("html", "HTML", ["html"]),
  language("blade", "Blade", ["blade.php"]),
  language("php", "PHP", ["php"]),
  language("dockerfile", "Dockerfile", ["dockerfile"], ["Dockerfile"]),
  language("gomod", "Go Module", [], ["go.mod"]),
  language("json", "JSON", ["json"]),
  language("jsonc", "JSON with Comments", ["jsonc"], ["launch.json"]),
];

let names: string[];
let moves: FileMove[];
let actions: unknown[];
let failMove: Error | null;
let activePath: string | null;
const notify = vi.fn();
const openFile = vi.fn(async () => {});
const disposers: (() => void)[] = [];

const settings = (files: object) =>
  useProject.setState({ project: { root: "/p" } as never, settings: { files } as never });
const change = (name: string, to: string) => changeScratchLanguage(`${DIR}/${name}`, to, LANGS);

beforeEach(() => {
  names = [];
  moves = [];
  actions = [];
  failMove = null;
  activePath = null;
  tree.loadDir.mockClear();
  tree.revealPath.mockClear();
  notify.mockReset();
  openFile.mockClear();
  settings({});
  setScratchBackend({ ...tauriScratchBackend, scratchesDir: async () => DIR, listNames: async () => names });
  setRefactorBackendForTests({
    edits: async () => {
      throw new Error("a scratch has no references to update");
    },
    move: async (m) => {
      if (failMove) throw failMove;
      moves.push(...m);
      return 1;
    },
    undo: async () => ({ moves: [], conflicts: [] }),
  });
  provideNotificationService({ notify });
  const record = (id: string) => ({ id, title: id, run: ({ arg }: { arg?: unknown }) => void actions.push([id, arg]) });
  disposers.push(registerActions([record("file.overrideFileType"), record("file.revertFileTypeOverride")]));
});

afterEach(() => {
  disposers.splice(0).forEach((d) => act(d));
  setScratchBackend(tauriScratchBackend);
  setRefactorBackendForTests(null);
  provideNotificationService(notificationServiceImpl);
  useProject.setState({ project: null, settings: null });
  vi.restoreAllMocks();
});

describe("changing a scratch's language", () => {
  it.each([
    ["scratch.txt", "python", "scratch.py"],
    ["scratch_2.py", "typescript", "scratch_2.ts"],
    ["Notes.v1.TXT", "python", "Notes.v1.py"],
    // The whole compound extension goes, not only its last part.
    ["page.blade.php", "html", "page.html"],
    ["page.html", "blade", "page.blade.php"],
  ])("renames %s to %s: %s", async (from, to, expected) => {
    names = [from];
    expect(await change(from, to)).toBe(`${DIR}/${expected}`);
    expect(moves).toEqual([{ from: `${DIR}/${from}`, to: `${DIR}/${expected}` }]);
    expect(actions).toEqual([]);
  });

  it("takes the next free name, ignoring case", async () => {
    names = ["scratch.txt", "Scratch.py", "scratch_1.py"];
    expect(await change("scratch.txt", "python")).toBe(`${DIR}/scratch_2.py`);
    names = ["scratch_1.txt", "scratch_1.py"];
    expect(await change("scratch_1.txt", "python")).toBe(`${DIR}/scratch_2.py`);
    // A number of the user's own is not a counter.
    names = ["report_2024.txt", "report_2024.py"];
    expect(await change("report_2024.txt", "python")).toBe(`${DIR}/report_2024_1.py`);
  });

  it.each([
    ["a name without an extension", "scratch", "python"],
    ["an extension of no language", "data.xyz", "python"],
    ["a name that is only an extension", ".txt", "python"],
    ["a file name of its own", "Dockerfile", "python"],
    ["a language without an extension", "scratch.txt", "gomod"],
    ["a name that would open as another language", "launch.txt", "json"],
  ])("keeps %s and overrides the type", async (_, name, to) => {
    expect(await change(name, to)).toBe(`${DIR}/${name}`);
    expect(moves).toEqual([]);
    expect(actions).toEqual([["file.overrideFileType", { path: `${DIR}/${name}`, language: to }]]);
  });

  it("changes only the override of a file that had another one", async () => {
    settings({ fileTypeOverrides: { [`${DIR}/scratch.txt`]: "python" } });
    await change("scratch.txt", "html");
    expect(moves).toEqual([]);
    expect(actions).toEqual([["file.overrideFileType", { path: `${DIR}/scratch.txt`, language: "html" }]]);
  });

  it("drops an override that would hide the new extension", async () => {
    // Left by a deleted a.py.
    settings({ fileTypeOverrides: { [`${DIR}/a.py`]: "html" } });
    await change("a.txt", "python");
    expect(actions).toEqual([["file.revertFileTypeOverride", { path: `${DIR}/a.py` }]]);
  });

  it("follows the user's File Types", async () => {
    settings({
      fileTypes: {
        html: { patterns: ["*.py", "*.tpl"], removedPatterns: [], hashbangs: [] },
      },
    });
    expect(await change("page.tpl", "typescript")).toBe(`${DIR}/page.ts`);
    // *.py opens as HTML here, so the name can't say Python.
    await change("scratch.txt", "python");
    expect(moves).toHaveLength(1);
    expect(actions).toEqual([["file.overrideFileType", { path: `${DIR}/scratch.txt`, language: "python" }]]);
  });

  it("does nothing for the language the file already has", async () => {
    settings({ fileTypeOverrides: { [`${DIR}/a.txt`]: "html" } });
    await change("scratch.py", "python");
    await change("a.txt", "html");
    expect([moves, actions]).toEqual([[], []]);
  });

  it("reports a failed rename and leaves the overrides alone", async () => {
    settings({ fileTypeOverrides: { [`${DIR}/scratch.py`]: "html" } });
    failMove = new Error("disk is read-only");
    expect(await change("scratch.txt", "python")).toBeNull();
    expect(actions).toEqual([]);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ level: "error", title: "Cannot rename scratch.txt", body: "disk is read-only" }),
    );
  });
});

describe("Change Language in the menus", () => {
  const items = async (menu: "projectView" | "editorTab", paths: string[], dirs = paths.map(() => false)) => {
    await prepareMenuGroups(menu, { paths, dirs }, 10_000);
    return menuGroupItems(menu, { paths, dirs }).filter((i) => "label" in i && i.label === "Change Language");
  };

  beforeEach(async () => {
    vi.spyOn(commands, "languages").mockResolvedValue(LANGS);
    provideEditorService({
      activePath: () => activePath,
      saveAll: async () => {},
      openFile,
    } as unknown as EditorService);
    disposers.push(activate());
    await vi.waitFor(() => expect(useProjectViewRoots.getState().roots.get("scratches")?.path).toBe(DIR));
  });

  it("is there for one scratch file only", async () => {
    expect(await items("projectView", [`${DIR}/scratch.txt`])).toHaveLength(1);
    expect(await items("editorTab", [`${DIR}/sub/a.py`])).toHaveLength(1);
    expect(await items("projectView", ["/p/src/a.py"])).toEqual([]);
    expect(await items("projectView", [`${DIR}-old/a.py`])).toEqual([]);
    expect(await items("projectView", [DIR], [true])).toEqual([]);
    expect(await items("projectView", [`${DIR}/sub`], [true])).toEqual([]);
    expect(await items("projectView", [`${DIR}/a.py`, `${DIR}/b.py`])).toEqual([]);
  });

  /** Picks Python for scratch.txt, from the menu row to the list. */
  async function pickPython(menu: "projectView" | "editorTab") {
    render(
      <>
        <ContextMenuHost />
        <LanguagePopupHost />
      </>,
    );
    const found = await items(menu, [`${DIR}/scratch.txt`]);
    act(() => showContextMenu({ x: 10, y: 10 }, found));
    fireEvent.click(screen.getByRole("menuitem", { name: "Change Language" }));
    const filter = await screen.findByLabelText("Filter languages");
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Plain Text");
    fireEvent.change(filter, { target: { value: "pyth" } });
    fireEvent.keyDown(filter, { key: "Enter" });
  }
  const renamed = () =>
    vi.waitFor(() => expect(moves).toEqual([{ from: `${DIR}/scratch.txt`, to: `${DIR}/scratch.py` }]));

  it("selects the renamed file in the Project view", async () => {
    await pickPython("projectView");
    await renamed();
    await vi.waitFor(() => expect(tree.revealPath).toHaveBeenCalledWith(`${DIR}/scratch.py`, true));
    expect(tree.loadDir).toHaveBeenCalledWith(DIR, true);
    expect(openFile).not.toHaveBeenCalled();
  });

  it("focuses the renamed file's editor when its tab was the active one", async () => {
    activePath = `${DIR}/scratch.txt`;
    await pickPython("editorTab");
    await renamed();
    await vi.waitFor(() => expect(openFile).toHaveBeenCalledWith(`${DIR}/scratch.py`, { focus: true }));
  });

  it("leaves another active tab alone", async () => {
    activePath = "/p/main.go";
    await pickPython("editorTab");
    await renamed();
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(openFile).not.toHaveBeenCalled();
    expect(tree.revealPath).not.toHaveBeenCalled();
  });

  it("reports a scratches folder it cannot read", async () => {
    vi.spyOn(scratchBackend(), "listNames").mockRejectedValue(new Error("connection lost"));
    await pickPython("editorTab");
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          level: "error",
          title: "Cannot change the language of the scratch file",
          body: "connection lost",
        }),
      ),
    );
    expect(moves).toEqual([]);
  });
});
