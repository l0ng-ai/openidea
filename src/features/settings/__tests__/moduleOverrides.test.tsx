import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { commands, type Settings } from "@/platform/ipc";

const open = vi.fn();
const imported = vi.fn();

vi.mock("@/platform/dialog", () => ({ open: (...args: unknown[]) => open(...args) }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      settingsSet: vi.fn(async () => ({ status: "ok", data: {} })),
      settingsGet: vi.fn(async () => ({})),
      settingsGetGlobal: vi.fn(async () => ({})),
      buildModel: vi.fn(async () => ({ status: "error", error: "no build model" })),
    },
  };
});

import { registerAction } from "@/platform/actions";
import { useBuildModel } from "@/platform/buildModel";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { DEFAULT_SETTINGS } from "../model/schema";
import { openModuleSettings, openProjectStructure, useSettingsDialog } from "../model/staging";
import { ProjectStructureDialog, moduleOfPath } from "../languages/ProjectStructurePage";
import { useContextMenuStore } from "@/ui/Menu";

/** The Modules toolbar's + menu, then its `label` entry. */
function addMenuItem(label: string) {
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  const item = useContextMenuStore.getState().menu?.items.find((i) => "label" in i && i.label === label) as
    | { run?: () => void }
    | undefined;
  expect(item?.run).toBeDefined();
  item!.run!();
}

let disposeAction: () => void = () => {};

beforeEach(() => {
  open.mockReset();
  imported.mockReset();
  useProject.setState({
    settings: structuredClone(DEFAULT_SETTINGS) as Settings,
    project: { name: "demo", root: "/project" } as never,
  });
  setContext("projectOpen", true);
  setContext("workspaceOpen", false);
  disposeAction = registerAction({
    id: "maven.importExternal",
    title: "Import Module from Existing Sources",
    when: "projectOpen && !workspaceOpen",
    run: () => imported(),
  });
  render(<ProjectStructureDialog />);
  act(() => openProjectStructure("modules"));
});

afterEach(() => {
  disposeAction();
  act(() => useSettingsDialog.setState({ projectStructureOpen: false }));
  useBuildModel.setState({ root: null, model: null });
  useProject.setState({ project: null, settings: null });
  setContext("projectOpen", false);
});

describe("Project Structure module overrides", () => {
  it("creates a child module through the shared wizard and stages its Maven link until Apply", async () => {
    const create = vi.fn();
    const dispose = registerAction({ id: "project.newModule", title: "New Module…", run: ({ arg }) => create(arg) });
    try {
      await act(async () => addMenuItem("New Module…"));
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ directory: "/project" }));
      const options = create.mock.calls[0]![0] as { onCreated: (dir: string, files: string[]) => Promise<void> };
      await act(async () => options.onCreated("/project/api", ["pom.xml", "src"]));
      expect(screen.getByRole("button", { name: "apicustom" })).toBeInTheDocument();
      expect(Object.values(useSettingsDialog.getState().staged)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            key: "projectStructure.modules",
            value: expect.objectContaining({ api: expect.any(Object) }),
          }),
          expect.objectContaining({ key: "languages.java.maven.linkedProjects", value: ["/project/api/pom.xml"] }),
        ]),
      );
      expect(commands.settingsSet).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("offers every framework and edits a module's Web descriptor version in place", async () => {
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const items = useContextMenuStore.getState().menu!.items;
    const labels = items.flatMap((i) => ("label" in i ? [i.label] : []));
    expect(labels).toEqual(
      expect.arrayContaining(["Groovy", "Hibernate", "JPA", "JavaEE Application", "Kotlin", "Spring", "Web"]),
    );
    await act(async () => addMenuItem("Web"));
    const version = screen.getByLabelText("Deployment descriptor version");
    expect(version).toHaveTextContent("6.1");
    fireEvent.click(version);
    fireEvent.click(screen.getByRole("option", { name: "4.0" }));
    expect(version).toHaveTextContent("4.0");
    expect(Object.values(useSettingsDialog.getState().staged)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "projectStructure.facets",
          value: [expect.objectContaining({ kind: "web", module: ".", descriptorVersion: "4.0" })],
        }),
      ]),
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove Facet" }));
    expect(screen.queryByLabelText("Deployment descriptor version")).not.toBeInTheDocument();
  });

  it("keeps descriptor paths relative to the selected child module when browsing", async () => {
    open.mockResolvedValue("/project/mod");
    await act(async () => addMenuItem("Add Module Overrides…"));
    await act(async () => addMenuItem("Web"));
    expect(screen.getByLabelText("Facet module")).toHaveAttribute("readonly");
    open.mockResolvedValue("/project/mod/web/WEB-INF/web.xml");
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Browse…" })[0]!));
    expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ defaultPath: "/project/mod/web/WEB-INF/web.xml" }));
    expect(screen.getByDisplayValue("web/WEB-INF/web.xml")).toBeInTheDocument();
  });

  it("keeps an outside directory out of module overrides and names the import action", async () => {
    open.mockResolvedValue("/sibling/B");
    await act(async () => {
      addMenuItem("Add Module Overrides…");
    });
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ directory: true, title: "Select Module Directory", defaultPath: "/project" }),
    );
    const note = screen.getByText(/Module overrides only apply to a directory inside the opened project/);
    expect(note).toHaveTextContent("Import Module from Existing Sources");
    expect(screen.queryByText("B")).not.toBeInTheDocument();
    expect(imported).not.toHaveBeenCalled();
  });

  it("still stores an in-project directory as a module override", async () => {
    open.mockResolvedValue("/project/mod");
    await act(async () => {
      addMenuItem("Add Module Overrides…");
    });
    expect(screen.queryByText(/Module overrides only apply/)).not.toBeInTheDocument();
    expect(screen.getAllByText("mod").length).toBeGreaterThan(0);
  });

  it("imports an external Maven project from this page without the directory override picker", async () => {
    imported.mockImplementationOnce(() => {
      useBuildModel.setState({
        root: "/project",
        model: { maven: { projects: [{ dir: "/inventory", artifactId: "inventory" }] } } as never,
      });
    });
    await act(async () => {
      addMenuItem("Import Module from Existing Sources…");
    });
    expect(imported).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "inventorymaven" })).toBeInTheDocument();
  });

  it("keeps the new build when the initial read finishes late or another project loads", async () => {
    act(() => useSettingsDialog.setState({ projectStructureOpen: false }));
    let finish!: () => void;
    vi.mocked(commands.buildModel).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ status: "ok", data: { maven: null } });
      }),
    );
    act(() => openProjectStructure("modules"));
    act(() => {
      useBuildModel.setState({
        root: "/project",
        model: { maven: null, gradle: [{ projects: [{ dir: "api", name: "api" }] }] } as never,
      });
    });
    await act(async () => finish());
    act(() => useBuildModel.setState({ root: "/other", model: { maven: null } }));
    expect(screen.getByRole("button", { name: "apigradle" })).toBeInTheDocument();
  });

  it("selects the innermost module holding a path, like IDEA's Open Module Settings", () => {
    const mods = [{ key: "." }, { key: "a" }, { key: "a/b" }, { key: "ab" }];
    expect(moduleOfPath(mods, "a/b/src/X.java")).toBe("a/b");
    expect(moduleOfPath(mods, "a/c")).toBe("a");
    expect(moduleOfPath(mods, "ab")).toBe("ab");
    expect(moduleOfPath(mods, "abc/x")).toBe(".");
    expect(moduleOfPath(mods, "")).toBe(".");
  });

  it("opens Modules on the module of the given path and keeps a later manual pick", async () => {
    open.mockResolvedValue("/project/mod");
    await act(async () => {
      addMenuItem("Add Module Overrides…");
    });
    // Module list rows read "<name><build tool>".
    const row = (name: string) => screen.getByRole("button", { name: `${name}custom` });
    const isActive = (name: string) => /sideItemActive/.test(row(name).className);
    fireEvent.click(row("demo"));
    expect(isActive("demo")).toBe(true);
    act(() => openModuleSettings("/project/mod/src/A.java"));
    expect(useSettingsDialog.getState().projectStructureSection).toBe("modules");
    expect(isActive("mod")).toBe(true);
    fireEvent.click(row("demo"));
    expect(useSettingsDialog.getState().projectStructureModule).toBeNull();
    expect(isActive("demo")).toBe(true);
  });

  it("keeps Artifacts read-only when Maven or Gradle packs the project", async () => {
    act(() => useSettingsDialog.setState({ projectStructureOpen: false }));
    vi.mocked(commands.buildModel).mockResolvedValue({
      status: "ok",
      data: { maven: { projects: [] }, gradle: [] },
    } as never);
    try {
      await act(async () => openProjectStructure("artifacts"));
      expect(await screen.findByText(/built by Maven or Gradle/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "JAR" })).toBeDisabled();
    } finally {
      vi.mocked(commands.buildModel).mockResolvedValue({ status: "error", error: "no build model" } as never);
    }
  });
  it("uses custom verbatim tooltips for content roots and enables custom module test output paths", async () => {
    act(() => useSettingsDialog.setState({ projectStructureOpen: false }));
    const longRoot = "/Users/dream-mini/Main/xlrj/ejsh/EJSH-very-long-project-directory";
    useProject.setState({
      settings: structuredClone(DEFAULT_SETTINGS) as Settings,
      project: { name: "EJSH", root: longRoot } as never,
    });
    await act(async () => openProjectStructure("modules"));

    const marked = screen.getByRole("region", { name: "Marked folders" });
    const rootPathEl = within(marked).getByText(longRoot);
    expect(rootPathEl).toHaveAttribute("data-tooltip", longRoot);
    expect(rootPathEl).toHaveAttribute("data-tooltip-verbatim", "");
    expect(rootPathEl).not.toHaveAttribute("title");

    // In Paths tab, a custom (non-Maven/Gradle) root module can edit both Output path and Test output path.
    fireEvent.click(screen.getByRole("tab", { name: "Paths" }));
    const outputInput = screen.getByLabelText("Output path");
    const testOutputInput = screen.getByLabelText("Test output path");
    expect(outputInput).toBeEnabled();
    expect(testOutputInput).toBeEnabled();
    fireEvent.change(outputInput, { target: { value: "WebRoot/WEB-INF/classes" } });
    fireEvent.change(testOutputInput, { target: { value: "out/test-classes" } });
    expect(outputInput).toHaveValue("WebRoot/WEB-INF/classes");
    expect(testOutputInput).toHaveValue("out/test-classes");

    // When Maven owns the build, Test output path stays disabled.
    act(() => useSettingsDialog.setState({ projectStructureOpen: false }));
    vi.mocked(commands.buildModel).mockResolvedValue({
      status: "ok",
      data: { maven: { projects: [] }, gradle: [] },
    } as never);
    try {
      await act(async () => openProjectStructure("modules"));
      fireEvent.click(screen.getByRole("tab", { name: "Paths" }));
      expect(await screen.findByText(/Maven and Gradle manage their own test output/)).toBeInTheDocument();
      expect(screen.getByLabelText("Test output path")).toBeDisabled();
    } finally {
      vi.mocked(commands.buildModel).mockResolvedValue({ status: "error", error: "no build model" } as never);
    }
  });
});
