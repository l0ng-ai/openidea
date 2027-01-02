import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => ({
  global: {} as Record<string, object>,
  project: {} as Record<string, object>,
  settingsSet: vi.fn(),
  notify: vi.fn(),
  activePath: null as string | null,
}));

const LANGS = [
  { id: "plaintext", name: "Plain Text", extensions: ["txt"], filenames: ["LICENSE"] },
  { id: "python", name: "Python", extensions: ["py"], filenames: [] },
  { id: "typescript", name: "TypeScript", extensions: ["ts"], filenames: [] },
  { id: "go.mod", name: "Go Module", extensions: [], filenames: ["go.mod"] },
];

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    call: (p: unknown) => p,
    commands: {
      ...real.commands,
      languages: async () => LANGS,
      settingsSet: (...args: unknown[]) => backend.settingsSet(...args),
      settingsGetGlobal: async () => ({ files: { fileTypes: backend.global } }),
      // Layers merge per list: a project's own list replaces the global one.
      settingsGet: async () => {
        const fileTypes = { ...backend.global };
        for (const [id, own] of Object.entries(backend.project)) fileTypes[id] = { ...fileTypes[id], ...own };
        return { files: { fileTypes } };
      },
    },
  };
});
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: backend.notify }),
  maybeEditorService: () => ({ activePath: () => backend.activePath }),
}));

import { executeAction, getAction } from "@/platform/actions";
import { fileTypeDetector, suggestPatterns, userFileType, validateFileTypes } from "@/platform/fileTypes";
import { IDEA_ACTIONS } from "@/platform/ideaActions";
import { languageListChanged } from "@/platform/languageList";
import { loadSettings, useProject } from "@/platform/project";
import {
  menuGroupItems,
  prepareMenuGroups,
  registerExternalFileOpenHandler,
  registerFileEditorProvider,
  useContributions,
} from "@/workbench/contributions";
import { activateFileTypes } from "../fileTypesRuntime";
import { useAssociateFileType } from "../associateFileTypeStore";

const TITLE = "Associate with File Type…";
let dispose: () => void;

async function offered(path: string, menu: "projectView" | "editorTab" = "projectView", dir = false) {
  const ctx = { paths: [path], dirs: [dir] };
  await prepareMenuGroups(menu, ctx);
  return menuGroupItems(menu, ctx).some((i) => "label" in i && i.label === TITLE);
}

const typeOf = (path: string) => fileTypeDetector(LANGS, useProject.getState().settings?.files, "/p")(path);

async function openDialog(path: string) {
  render([...useContributions.getState().overlays.values()].map(({ id, component: C }) => <C key={id} />));
  await act(async () => void (await executeAction("file.associateFileType", { path })));
  return (await screen.findByRole("combobox", { name: "File name pattern" })) as HTMLInputElement;
}

async function chooseType(name: string) {
  fireEvent.click(screen.getByRole("button", { name: /File type/ }));
  fireEvent.click(await screen.findByRole("option", { name }));
}

const ok = () => screen.getByRole("button", { name: "OK" });

beforeEach(async () => {
  backend.global = {};
  backend.project = {};
  backend.activePath = null;
  backend.notify.mockReset();
  backend.settingsSet.mockReset().mockImplementation(async (scope: "global" | "project", key: string, json: string) => {
    // As the backend does: a dotted key is a path of tables.
    const layer = structuredClone({ files: { fileTypes: backend[scope] } }) as Record<string, unknown>;
    const path = key.split(".");
    let node = layer;
    for (const segment of path.slice(0, -1)) node = (node[segment] ??= {}) as Record<string, unknown>;
    node[path.at(-1)!] = JSON.parse(json);
    backend[scope] = (layer.files as { fileTypes: Record<string, object> }).fileTypes;
  });
  useProject.setState({ project: { root: "/p" } as never });
  await loadSettings();
  dispose = activateFileTypes();
  languageListChanged();
  await act(async () => {});
});

afterEach(() => {
  act(() => {
    useAssociateFileType.setState({ request: null });
    dispose();
  });
  useProject.setState({ project: null, settings: null });
});

describe("suggestPatterns", () => {
  it.each([
    ["schema.acme", ["*.acme", "schema.acme"]],
    ["page.tpl.acme", ["*.acme", "*.tpl.acme", "page.tpl.acme"]],
    ["Buildfile", ["Buildfile"]],
    [".acmerc", [".acmerc"]],
    [".acme.local", [".acme.local"]],
    ["notes.", ["notes."]],
  ])("%s", (name, patterns) => expect(suggestPatterns(name)).toEqual(patterns));
});

describe("Associate with File Type…", () => {
  it.each(["projectView", "editorTab"] as const)("is in the %s menu of a file with an unknown name", async (menu) => {
    expect(await offered("/p/schema.acme", menu)).toBe(true);
    expect(await offered("/p/Buildfile", menu)).toBe(true);
  });

  it("is not offered for recognized names, folders and virtual files", async () => {
    expect(await offered("/p/main.py")).toBe(false);
    expect(await offered("/p/LICENSE")).toBe(false);
    expect(await offered("/p/dir.acme", "projectView", true)).toBe(false);
    expect(await offered("jdt://contents/A.acme")).toBe(false);
    expect(await offered("untitled:Untitled-1")).toBe(false);
  });

  it("is not offered for files a viewer or another application opens", async () => {
    const viewer = registerFileEditorProvider({ id: "t", matches: (p) => p.endsWith(".img"), resolve: () => null });
    const app = registerExternalFileOpenHandler({ id: "t", matches: (p) => p.endsWith(".office"), open: () => true });
    expect(await offered("/p/a.img")).toBe(false);
    expect(await offered("/p/a.office")).toBe(false);
    viewer();
    app();
    expect(await offered("/p/a.img")).toBe(true);
  });

  it("works on the open file from Find Action", async () => {
    const action = getAction(IDEA_ACTIONS.AssociateWithFileType!)!;
    const enabled = () => action.enabled!({ arg: undefined } as never);
    expect(enabled()).toBe(false);
    backend.activePath = "/p/main.py";
    expect(enabled()).toBe(false);
    backend.activePath = "/p/schema.acme";
    expect(enabled()).toBe(true);
    await executeAction(action.id);
    expect(useAssociateFileType.getState().request?.name).toBe("schema.acme");
  });

  it("adds the suggested pattern to the chosen type in all projects", async () => {
    backend.global = { python: { patterns: ["*.pyx"], removedPatterns: [], hashbangs: ["py"] } };
    const pattern = await openDialog("/p/schema.acme");
    expect(pattern).toHaveValue("*.acme");
    expect(ok()).toBeDisabled();
    await chooseType("Python");
    await act(async () => void fireEvent.click(ok()));
    await waitFor(() => expect(typeOf("/p/other.acme")).toBe("python"));
    expect(backend.global).toEqual({
      python: { patterns: ["*.pyx", "*.acme"], removedPatterns: [], hashbangs: ["py"] },
    });
    expect(backend.settingsSet).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(await offered("/p/schema.acme")).toBe(false);
  });

  it("takes a typed pattern away from the type that had it", async () => {
    const pattern = await openDialog("/p/schema.acme");
    fireEvent.change(pattern, { target: { value: " *.ts " } });
    await chooseType("Python");
    await act(async () => void fireEvent.click(ok()));
    await waitFor(() => expect(typeOf("/p/a.ts")).toBe("python"));
    expect(backend.global).toMatchObject({ typescript: { removedPatterns: ["*.ts"] } });
  });

  it("writes only the list that changes", async () => {
    backend.global = { typescript: { patterns: ["*.g"] } };
    await openDialog("/p/schema.acme");
    await chooseType("Python");
    await act(async () => void fireEvent.click(ok()));
    await waitFor(() => expect(typeOf("/p/schema.acme")).toBe("python"));
    expect(backend.settingsSet.mock.calls).toEqual([["global", "files.fileTypes.python.patterns", '["*.acme"]']]);
  });

  it("saves a type whose id has a dot", async () => {
    await openDialog("/p/deps.acme");
    await chooseType("Go Module");
    await act(async () => void fireEvent.click(ok()));
    await waitFor(() => expect(typeOf("/p/deps.acme")).toBe("go.mod"));
    expect(Object.keys(backend.global)).toEqual(["go.mod"]);
  });

  it("takes the pattern away from a type that is gone", async () => {
    backend.global = { "acme-lang": { patterns: ["*.acme", "*.acm"] } };
    await loadSettings();
    await openDialog("/p/schema.acme");
    await chooseType("Python");
    await act(async () => void fireEvent.click(ok()));
    await waitFor(() => expect(userFileType(validateFileTypes(backend.global), "schema.acme")).toBe("python"));
    expect(backend.global).toMatchObject({ "acme-lang": { patterns: ["*.acm"] } });
  });

  it("says when the project's own list hides the pattern, and leaves the project's settings alone", async () => {
    backend.project = { python: { patterns: ["*.own"] } };
    await loadSettings();
    await openDialog("/p/schema.acme");
    await chooseType("Python");
    await act(async () => void fireEvent.click(ok()));
    await waitFor(() =>
      expect(backend.notify).toHaveBeenCalledWith(
        expect.objectContaining({ level: "warning", title: "*.acme is not used in this project" }),
      ),
    );
    expect(backend.global).toMatchObject({ python: { patterns: ["*.acme"] } });
    expect(backend.project).toEqual({ python: { patterns: ["*.own"] } });
  });

  it("keeps both of two associations saved in quick succession", async () => {
    const write = backend.settingsSet.getMockImplementation()!;
    backend.settingsSet.mockImplementation(async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return write(...args) as unknown;
    });
    for (const path of ["/p/a.acme", "/p/b.other"]) {
      // oxlint-disable-next-line no-await-in-loop -- one dialog at a time
      await openDialog(path);
      // oxlint-disable-next-line no-await-in-loop
      await chooseType("Python");
      fireEvent.click(ok());
      cleanup();
    }
    await waitFor(() => expect(backend.global).toMatchObject({ python: { patterns: ["*.acme", "*.other"] } }));
  });

  it("starts from the file's override and needs a pattern", async () => {
    useProject.setState({ settings: { files: { fileTypeOverrides: { "schema.acme": "python" } } } as never });
    const pattern = await openDialog("/p/schema.acme");
    expect(ok()).toBeEnabled();
    fireEvent.change(pattern, { target: { value: "  " } });
    expect(ok()).toBeDisabled();
    fireEvent.keyDown(pattern, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(backend.settingsSet).not.toHaveBeenCalled();
  });

  it("selects no type for an override whose type is gone", async () => {
    useProject.setState({ settings: { files: { fileTypeOverrides: { "schema.acme": "custom-gone" } } } as never });
    await openDialog("/p/schema.acme");
    expect(ok()).toBeDisabled();
  });

  it("reports a failed save", async () => {
    backend.settingsSet.mockRejectedValue(new Error("read-only"));
    await openDialog("/p/schema.acme");
    await chooseType("Python");
    await act(async () => void fireEvent.click(ok()));
    await waitFor(() =>
      expect(backend.notify).toHaveBeenCalledWith(
        expect.objectContaining({ level: "error", body: expect.stringContaining("read-only") }),
      ),
    );
  });
});
