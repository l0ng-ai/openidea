import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { FileEntry, Settings } from "@/platform/ipc";
import { DEFAULT_PROJECT_STRUCTURE, validateProjectStructure } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import { touchesConfiguredLibrary } from "@/features/libraries";
import { registerProjectViewRoot } from "@/workbench/contributions";
import {
  canAddAsLibrary,
  clearLibraryProbeCache,
  closeAddAsLibraryDialog,
  isConfiguredLibraryDirectory,
  isLibraryNode,
  openAddAsLibraryDialog,
  pendingAddLibraryDialog,
  prepareLibraryTargets,
  suggestLibraryName,
} from "./addLibrary";
import { AddLibraryDialogHost } from "./AddLibraryDialog";
import type { ProjectNode } from "./model";
import { selectModel, useProjectTree } from "./store";

const ipcMocks = vi.hoisted(() => ({
  fsReadDir: vi.fn(),
  settingsSet: vi.fn(),
  settingsGet: vi.fn(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      fsReadDir: (...args: unknown[]) => ipcMocks.fsReadDir(...args),
      settingsSet: (...args: unknown[]) => ipcMocks.settingsSet(...args),
      settingsGet: (...args: unknown[]) => ipcMocks.settingsGet(...args),
    },
  };
});

const ROOT = "/app";

const node = (path: string, dir = false, extra: Partial<ProjectNode> = {}): ProjectNode => ({
  key: path,
  path,
  chain: [path],
  label: path.slice(path.lastIndexOf("/") + 1),
  dir,
  root: false,
  entry: null,
  ignored: false,
  excluded: false,
  symlink: false,
  ...extra,
});

const fileEntry = (path: string, kind: "file" | "dir" = "file"): FileEntry => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  path,
  kind,
  size: kind === "dir" ? 0 : 128,
  mtimeMs: 0,
  ignored: false,
  excluded: false,
  hidden: false,
});

function setLibraries(
  libraries: Array<{ name: string; classes: string[]; sources?: string[]; javadocs?: string[]; scope?: string }>,
) {
  const settings = {
    projectStructure: {
      ...structuredClone(DEFAULT_PROJECT_STRUCTURE),
      libraries: libraries.map((l) => ({
        name: l.name,
        classes: l.classes,
        sources: l.sources ?? [],
        javadocs: l.javadocs ?? [],
        scope: (l.scope ?? "compile") as "compile" | "test" | "runtime" | "provided",
      })),
    },
  } as unknown as Settings;
  useProject.setState({
    project: { name: "app", root: ROOT, trusted: true, isGit: false, settings } as never,
    settings,
  });
}

beforeEach(() => {
  ipcMocks.fsReadDir.mockReset();
  ipcMocks.settingsSet.mockReset();
  ipcMocks.settingsGet.mockReset();
  clearLibraryProbeCache();
  closeAddAsLibraryDialog();
  setLibraries([]);
  useProjectTree.setState({ root: ROOT, name: "app", listings: new Map() });
});

afterEach(() => {
  cleanup();
  clearLibraryProbeCache();
  closeAddAsLibraryDialog();
  useProject.setState({ project: null, settings: null });
  useProjectTree.setState({ root: null, name: "", listings: new Map() });
});

describe("addLibrary candidate detection", () => {
  it("recognizes WEB-INF/lib even before its listing is loaded or when empty", () => {
    expect(canAddAsLibrary([node(`${ROOT}/WebContent/WEB-INF/lib`, true)])).toBe(true);
    expect(canAddAsLibrary([node(`${ROOT}/WebRoot/WEB-INF/lib`, true)])).toBe(true);
    expect(canAddAsLibrary([node(`${ROOT}/WEB-INF/lib`, true)])).toBe(true);
  });

  it("recognizes single and multiple .jar files and rejects mixed non-library selections", () => {
    expect(canAddAsLibrary([node(`${ROOT}/lib/spring-core.jar`)])).toBe(true);
    expect(canAddAsLibrary([node(`${ROOT}/lib/spring-core.jar`), node(`${ROOT}/lib/mybatis.jar`)])).toBe(true);
    expect(canAddAsLibrary([node(`${ROOT}/lib/spring-core.jar`), node(`${ROOT}/README.md`)])).toBe(false);
    expect(canAddAsLibrary([node(`${ROOT}/src/Main.java`)])).toBe(false);
    expect(canAddAsLibrary([node(ROOT, true, { root: true })])).toBe(false);
    expect(canAddAsLibrary([node("/outside/other.jar")])).toBe(false);
  });

  it("probes collapsed directories via fsReadDir without false positives on WEB-INF or source folders", async () => {
    ipcMocks.fsReadDir.mockImplementation(async (dir: string) => {
      if (dir === `${ROOT}/vendor/jars`) {
        return { status: "ok", data: [{ name: "gson.jar", path: `${dir}/gson.jar`, kind: "file", targetKind: null }] };
      }
      if (dir === `${ROOT}/nested-lib`) {
        return { status: "ok", data: [{ name: "spring", path: `${dir}/spring`, kind: "dir", targetKind: null }] };
      }
      if (dir === `${ROOT}/nested-lib/spring`) {
        return {
          status: "ok",
          data: [{ name: "spring-core.jar", path: `${dir}/spring-core.jar`, kind: "file", targetKind: null }],
        };
      }
      if (dir === `${ROOT}/WebContent/WEB-INF`) {
        return {
          status: "ok",
          data: [
            { name: "web.xml", path: `${dir}/web.xml`, kind: "file", targetKind: null },
            { name: "lib", path: `${dir}/lib`, kind: "dir", targetKind: null },
          ],
        };
      }
      if (dir === `${ROOT}/ts-lib`) {
        return { status: "ok", data: [{ name: "index.ts", path: `${dir}/index.ts`, kind: "file", targetKind: null }] };
      }
      return { status: "ok", data: [] };
    });

    const jarsDir = node(`${ROOT}/vendor/jars`, true);
    expect(canAddAsLibrary([jarsDir])).toBe(false);
    await prepareLibraryTargets([jarsDir]);
    expect(canAddAsLibrary([jarsDir])).toBe(true);

    const nestedLib = node(`${ROOT}/nested-lib`, true);
    await prepareLibraryTargets([nestedLib]);
    expect(canAddAsLibrary([nestedLib])).toBe(true);

    // Parent WEB-INF holds web.xml directly, so it must not be treated as a JAR folder.
    const webInf = node(`${ROOT}/WebContent/WEB-INF`, true);
    await prepareLibraryTargets([webInf]);
    expect(canAddAsLibrary([webInf])).toBe(false);

    const tsLib = node(`${ROOT}/ts-lib`, true);
    await prepareLibraryTargets([tsLib]);
    expect(canAddAsLibrary([tsLib])).toBe(false);
  });

  it("recognizes already-loaded tree listings holding .jar or .class files synchronously", () => {
    useProjectTree.setState({
      listings: new Map([
        [`${ROOT}/ext`, [fileEntry(`${ROOT}/ext/servlet-api.jar`)]],
        [`${ROOT}/classes`, [fileEntry(`${ROOT}/classes/App.class`)]],
      ]),
    });
    expect(canAddAsLibrary([node(`${ROOT}/ext`, true)])).toBe(true);
    expect(canAddAsLibrary([node(`${ROOT}/classes`, true)])).toBe(true);
  });

  it("hides Add as Library once a folder or JAR is already configured, and flags it as a library node", () => {
    setLibraries([{ name: "lib", classes: ["WebContent/WEB-INF/lib"] }]);
    const dir = node(`${ROOT}/WebContent/WEB-INF/lib`, true);
    const jarInside = node(`${ROOT}/WebContent/WEB-INF/lib/spring-core.jar`);
    const readmeInside = node(`${ROOT}/WebContent/WEB-INF/lib/README.txt`);
    const otherJar = node(`${ROOT}/extra/other.jar`);

    expect(canAddAsLibrary([dir])).toBe(false);
    expect(canAddAsLibrary([jarInside])).toBe(false);
    expect(isLibraryNode(dir)).toBe(true);
    expect(isLibraryNode(jarInside)).toBe(true);
    expect(isLibraryNode(readmeInside)).toBe(false);
    expect(
      isConfiguredLibraryDirectory(
        dir.path,
        ROOT,
        validateProjectStructure(useProject.getState().settings?.projectStructure).libraries,
      ),
    ).toBe(true);
    expect(canAddAsLibrary([otherJar])).toBe(true);
    expect(isLibraryNode(otherJar)).toBe(false);
  });

  it("suggests unique default library names", () => {
    expect(suggestLibraryName([`${ROOT}/WebContent/WEB-INF/lib`], ROOT, [])).toBe("lib");
    expect(
      suggestLibraryName([`${ROOT}/WebContent/WEB-INF/lib`], ROOT, [
        { name: "lib", classes: ["lib"], sources: [], javadocs: [], scope: "compile" },
      ]),
    ).toBe("lib (2)");
    expect(suggestLibraryName([`${ROOT}/lib/spring-core-5.3.jar`], ROOT, [])).toBe("spring-core-5.3");
    expect(suggestLibraryName([`${ROOT}/deps/a.jar`, `${ROOT}/deps/b.jar`], ROOT, [])).toBe("deps");
  });
});

describe("AddLibraryDialogHost", () => {
  it("validates the name, saves the new project library, and reloads settings", async () => {
    setLibraries([{ name: "existing", classes: ["other/a.jar"] }]);
    ipcMocks.settingsSet.mockResolvedValue({ status: "ok", data: useProject.getState().settings });
    ipcMocks.settingsGet.mockResolvedValue(useProject.getState().settings);

    render(<AddLibraryDialogHost />);
    act(() => openAddAsLibraryDialog([node(`${ROOT}/WebContent/WEB-INF/lib`, true)]));

    const dialog = screen.getByRole("dialog", { name: "Create Library" });
    expect(dialog).toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: "Library name" }) as HTMLInputElement;
    expect(input.value).toBe("lib");
    expect(screen.getByText("WebContent/WEB-INF/lib")).toBeInTheDocument();

    const okBtn = screen.getByRole("button", { name: "OK" });
    expect(okBtn).not.toBeDisabled();

    // Empty name disables OK.
    fireEvent.change(input, { target: { value: "   " } });
    expect(okBtn).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Library name cannot be empty.");

    // Duplicate name disables OK.
    fireEvent.change(input, { target: { value: "existing" } });
    expect(okBtn).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("A library with this name already exists.");

    // Valid name submits to settingsSet and closes.
    fireEvent.change(input, { target: { value: "web-lib" } });
    expect(okBtn).not.toBeDisabled();
    fireEvent.click(okBtn);

    await waitFor(() => expect(ipcMocks.settingsSet).toHaveBeenCalledTimes(1));
    expect(ipcMocks.settingsSet).toHaveBeenCalledWith(
      "project",
      "projectStructure.libraries",
      JSON.stringify([
        { name: "existing", classes: ["other/a.jar"], sources: [], javadocs: [], scope: "compile" },
        { name: "web-lib", classes: ["WebContent/WEB-INF/lib"], sources: [], javadocs: [], scope: "compile" },
      ]),
    );
    await waitFor(() => expect(pendingAddLibraryDialog()).toBeNull());
  });
});

describe("External Libraries live refresh and project tree writability", () => {
  it("refreshes External Libraries when a JAR is added or removed inside a configured library directory", () => {
    setLibraries([{ name: "web-lib", classes: ["WebContent/WEB-INF/lib"] }]);
    expect(touchesConfiguredLibrary([`${ROOT}/WebContent/WEB-INF/lib/spring-mvc.jar`])).toBe(true);
    expect(touchesConfiguredLibrary([`${ROOT}/WebContent/WEB-INF/lib/sub/extra.jar`])).toBe(true);
    expect(touchesConfiguredLibrary([`${ROOT}/WebContent/WEB-INF/lib/notes.txt`])).toBe(false);
    expect(touchesConfiguredLibrary([`${ROOT}/other/foo.jar`])).toBe(false);
  });

  it("keeps a configured project library folder writable in the Project tree even when empty", () => {
    setLibraries([{ name: "lib", classes: ["WebContent/WEB-INF/lib"] }]);
    const dispose = registerProjectViewRoot({
      id: "externalLibraries",
      label: "External Libraries",
      icon: "library",
      order: 5,
      readOnly: true,
      children: [
        {
          label: "lib",
          icon: "library",
          children: [{ label: "lib", icon: "folder-library", path: `${ROOT}/WebContent/WEB-INF/lib` }],
        },
      ],
    });
    try {
      useProjectTree.setState({
        root: ROOT,
        name: "app",
        listings: new Map([
          [ROOT, [fileEntry(`${ROOT}/WebContent`, "dir")]],
          [`${ROOT}/WebContent`, [fileEntry(`${ROOT}/WebContent/WEB-INF`, "dir")]],
          [`${ROOT}/WebContent/WEB-INF`, [fileEntry(`${ROOT}/WebContent/WEB-INF/lib`, "dir")]],
          [`${ROOT}/WebContent/WEB-INF/lib`, []],
        ]),
      });
      const model = selectModel(useProjectTree.getState());
      const key = model.keyOfPath.get(`${ROOT}/WebContent/WEB-INF/lib`);
      expect(key).toBeTruthy();
      expect(model.byKey.get(key!)?.readOnly).toBeFalsy();
    } finally {
      dispose();
    }
  });
});
