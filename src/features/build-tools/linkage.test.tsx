import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { _emitEditorEvent } from "@/editor/api";
import { useDocMeta, type DocMeta } from "@/editor/core/model/docMeta";
import { executeAction, registerAction, allActions, isActionEnabled } from "@/platform/actions";
import { useBuildSync } from "@/platform/buildSync";
import { setContext } from "@/platform/context";
import type { BuildModel, GradleModel, ProjectInfo, RunConfig, SyncProgress } from "@/platform/ipc";
import type { Channel } from "@tauri-apps/api/core";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { usePlatform } from "@/platform/platformInfo";
import { GradleView, MavenView } from "./BuildToolView";
import { activate } from "./index";
import { expandableKeys, gradleChildren, gradleRoots, gradleProjectKey } from "./model";
import { executeBuildLine } from "./runAnything";
import {
  cancelSync,
  classifyPickedPoms,
  loadModel,
  mavenPomForImport,
  noteExternalBuildChange,
  requestSync,
  suggestsLoadingPom,
  syncTool,
  unlinkGradleProjects,
  useBuild,
} from "./store";
import {
  menuGroupItems,
  prepareMenuGroups,
  provideEditorService,
  useEditorBanners,
  type EditorService,
} from "@/workbench/contributions";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  model: vi.fn(),
  configs: vi.fn(),
  open: vi.fn(),
  readDir: vi.fn(),
  confirm: vi.fn(),
  menu: vi.fn(),
  link: vi.fn(),
  notify: vi.fn(),
  expire: vi.fn(),
  unlink: vi.fn(),
  show: vi.fn(),
  sync: vi.fn(),
  kind: vi.fn(),
  canonical: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    call: (value: unknown) => value,
    commands: {
      ...real.commands,
      settingsGet: mocks.get,
      settingsSet: mocks.set,
      buildModel: mocks.model,
      runConfigs: mocks.configs,
      gradleLinkProjects: mocks.link,
      gradleUnlinkProjects: mocks.unlink,
      buildSync: mocks.sync,
      fsEntryKind: mocks.kind,
      fsCanonicalize: mocks.canonical,
      fsReadDir: (path: string) => mocks.readDir(path),
      cancelRequest: () => Promise.resolve(),
    },
  };
});
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: unknown = null;
  },
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  toolWindowService: () => ({ show: mocks.show }),
  notifications: () => ({ notify: mocks.notify, expire: mocks.expire }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open }));
vi.mock("@/workbench/messages", () => ({ confirm: mocks.confirm }));
vi.mock("@/ui", async (original) => ({
  ...(await original<typeof import("@/ui")>()),
  showContextMenu: mocks.menu,
}));

const model: BuildModel = {
  gradle: [],
  maven: {
    syncedAt: 1,
    stale: false,
    syncError: null,
    profiles: [],
    projects: [
      {
        pom: "a/pom.xml",
        dir: "a",
        groupId: "example",
        artifactId: "a",
        version: "1",
        packaging: "pom",
        displayName: "project-a",
        parent: null,
        modules: [],
        aggregated: false,
        plugins: [],
        dependencies: [],
        profiles: [],
        javaVersion: null,
        sourceEncoding: null,
        command: "mvn",
        options: [],
        env: {},
      },
    ],
  },
};
let dispose: () => void;
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.canonical.mockImplementation(async (path: string) => path);
  mocks.get.mockResolvedValue({
    languages: { java: { maven: { unlinkedProjects: [] } } },
  });
  mocks.set.mockResolvedValue({});
  mocks.model.mockResolvedValue(model);
  mocks.configs.mockResolvedValue([]);
  mocks.confirm.mockResolvedValue(true);
  useProject.setState({ project: { root: "/p" } as ProjectInfo });
  setContext("projectOpen", true);
  setContext("workspaceOpen", false);
  await act(async () => {
    dispose = activate();
  });
});
afterEach(() => {
  dispose();
  useProject.setState({ project: null });
  setContext("projectOpen", false);
});

it.each(["files.exclude", "files.ignoredNames", "files"])("refreshes Maven discovery when %s changes", async (key) => {
  vi.useFakeTimers();
  try {
    mocks.model.mockResolvedValue({ ...model, maven: null });
    await act(async () => {
      emitLocalIdeEvent({ type: "settingsChanged", key });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(useBuild.getState().model?.maven).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["/p/build.gradle.kts", "/p/gradle/libs.versions.toml", "/p/build.sbt"])(
  "reads the build model after saving %s without a watcher event",
  async (path) => {
    mocks.model.mockClear().mockResolvedValue(model);
    vi.useFakeTimers();
    try {
      await act(async () => {
        _emitEditorEvent({ type: "docSaved", doc: 1, path });
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(mocks.model).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([false, true])("offers a Maven reload after a POM save (watcher event: %s)", async (watched) => {
  const path = "/p/a/pom.xml";
  const { useBanner } = useEditorBanners.getState().banners.get("buildTools.loadChanges")!;
  const { result } = renderHook(() => useBanner(path));
  expect(result.current).toBeNull();
  mocks.model.mockClear().mockResolvedValue({ ...model, maven: { ...model.maven!, stale: true } });
  vi.useFakeTimers();
  try {
    await act(async () => {
      _emitEditorEvent({ type: "docSaved", doc: 1, path });
      if (watched) emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [path], removed: [] });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(mocks.model).toHaveBeenCalledTimes(1);
    expect(result.current?.actions?.[0]?.label).toBe("Load Maven Changes");
    expect(mocks.sync).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

/** The model with project a read from `pom`, a file with another name than `pom.xml`. */
const alternateModel = (pom: string, stale: boolean): BuildModel => ({
  ...model,
  maven: { ...model.maven!, stale, projects: [{ ...model.maven!.projects[0]!, pom }] },
});

// `<module>a/build-a.xml</module>` can name any file, so only the model knows that one.
it.each([
  ["a/pom-xc.xml", false],
  ["a/pom-xc.xml", true],
  ["a/build-a.xml", false],
  ["a/build-a.xml", true],
])("offers a Maven reload after saving the alternate POM %s (watcher event: %s)", async (pom, watched) => {
  mocks.model.mockResolvedValue(alternateModel(pom, false));
  await act(() => loadModel());
  const path = `/p/${pom}`;
  const { useBanner } = useEditorBanners.getState().banners.get("buildTools.loadChanges")!;
  const { result } = renderHook(() => useBanner(path));
  expect(result.current).toBeNull();
  mocks.model.mockClear().mockResolvedValue(alternateModel(pom, true));
  vi.useFakeTimers();
  try {
    await act(async () => {
      _emitEditorEvent({ type: "docSaved", doc: 1, path });
      if (watched) emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [path], removed: [] });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(mocks.model).toHaveBeenCalledTimes(1);
    expect(result.current?.actions?.[0]?.label).toBe("Load Maven Changes");
    expect(mocks.sync).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["modified", "/p/a/build-a.xml", 1],
  ["removed", "/p/a/build-a.xml", 1],
  // Back after a branch switch: the model no longer lists it, only its name tells.
  ["created", "/p/b/pom-xc.xml", 1],
  ["modified", "/p/a/logback.xml", 0],
  ["modified", "/p/a/mypom-xc.xml", 0],
] as const)("reloads Maven after an outside change of an alternate POM: %s %s", async (kind, path, reloads) => {
  mocks.model.mockResolvedValue(alternateModel("a/build-a.xml", false));
  await act(() => loadModel());
  mocks.model.mockClear().mockResolvedValue(alternateModel("a/build-a.xml", true));
  if (reloads) mocks.sync.mockResolvedValueOnce(model);
  vi.useFakeTimers();
  try {
    await act(async () => {
      emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [], [kind]: [path] });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(mocks.model).toHaveBeenCalledTimes(reloads);
    expect(mocks.sync).toHaveBeenCalledTimes(reloads);
  } finally {
    vi.useRealTimers();
  }
});

it("re-reads the build model when an applied Groovy or Kotlin script changes", async () => {
  vi.useFakeTimers();
  try {
    for (const path of ["/p/gradle/dependencies.gradle", "/p/gradle/dependencies.gradle.kts"]) {
      const calls = mocks.model.mock.calls.length;
      // oxlint-disable-next-line no-await-in-loop -- fake-timer steps and call-count assertions stay in path order
      await act(async () => {
        emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [path], removed: [] });
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(mocks.model).toHaveBeenCalledTimes(calls + 1);
    }
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["/p/a/.mvn/maven.config", false],
  ["/p/a/.mvn/jvm.config", true],
] as const)("offers a Maven reload after saving %s (watcher event: %s)", async (path, watched) => {
  const { useBanner } = useEditorBanners.getState().banners.get("buildTools.loadChanges")!;
  const { result } = renderHook(() => useBanner("/p/a/pom.xml"));
  expect(result.current).toBeNull();
  mocks.model.mockClear().mockResolvedValue({ ...model, maven: { ...model.maven!, stale: true } });
  vi.useFakeTimers();
  try {
    await act(async () => {
      _emitEditorEvent({ type: "docSaved", doc: 1, path });
      if (watched) emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [path], removed: [] });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(mocks.model).toHaveBeenCalledTimes(1);
    expect(result.current?.actions?.[0]?.label).toBe("Load Maven Changes");
    expect(mocks.sync).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["created", "/p/.mvn/maven.config", 1],
  ["modified", "C:\\p\\a\\.mvn\\jvm.config", 1],
  ["removed", "/p/a/.mvn/extensions.xml", 1],
  ["modified", "/p/a/extensions.xml", 0],
  ["modified", "/p/a/.mvn/other.config", 0],
] as const)("checks for external Maven option changes: %s %s", async (kind, path, reloads) => {
  mocks.model.mockClear().mockResolvedValue({ ...model, maven: { ...model.maven!, stale: true } });
  if (reloads) mocks.sync.mockResolvedValueOnce(model);
  vi.useFakeTimers();
  try {
    await act(async () => {
      emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [], [kind]: [path] });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(mocks.model).toHaveBeenCalledTimes(reloads);
    expect(mocks.sync).toHaveBeenCalledTimes(reloads);
  } finally {
    vi.useRealTimers();
  }
});

it("offers unlink on a root's context menu and persists a confirmed project setting", async () => {
  render(<MavenView />);
  fireEvent.contextMenu(screen.getByText("project-a"));
  expect(mocks.menu).toHaveBeenCalledWith(
    expect.anything(),
    expect.arrayContaining([
      expect.objectContaining({
        action: "maven.unlinkProjects",
        arg: { pom: "a/pom.xml" },
      }),
    ]),
  );
  await act(async () => {
    await executeAction("maven.unlinkProjects", { pom: "a/pom.xml" });
  });
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Unlink Maven projects?" }));
  expect(mocks.set).toHaveBeenCalledWith("project", "languages.java.maven.unlinkedProjects", '["a/pom.xml"]');
  expect(mocks.model).toHaveBeenCalledTimes(2);
});

it("does not write after cancelled confirmation", async () => {
  mocks.confirm.mockResolvedValue(false);
  await executeAction("maven.unlinkProjects", { pom: "a/pom.xml" });
  expect(mocks.confirm).toHaveBeenCalledTimes(1);
  expect(mocks.set).not.toHaveBeenCalled();
});

it("unlinks a module of a linked reactor so only the modules in use are imported", async () => {
  const root = model.maven!.projects[0]!;
  const child = {
    ...root,
    pom: "a/child/pom.xml",
    dir: "a/child",
    artifactId: "child",
    displayName: "child-module",
    packaging: "jar",
    parent: "a/pom.xml",
    aggregated: true,
  };
  const reactor: BuildModel = {
    ...model,
    maven: {
      ...model.maven!,
      projects: [{ ...root, modules: ["a/child/pom.xml"] }, child],
    },
  };
  mocks.model.mockResolvedValue(reactor);
  mocks.get.mockResolvedValue({
    languages: { java: { maven: { unlinkedProjects: ["b/pom.xml"] } } },
  });
  await act(async () => {
    useBuild.setState({ model: reactor });
  });
  render(<MavenView />);
  fireEvent.contextMenu(await screen.findByText("child-module"));
  expect(mocks.menu).toHaveBeenCalledWith(
    expect.anything(),
    expect.arrayContaining([
      expect.objectContaining({
        action: "maven.unlinkProjects",
        arg: { pom: "a/child/pom.xml" },
      }),
    ]),
  );
  await act(async () => {
    await executeAction("maven.unlinkProjects", { pom: "a/child/pom.xml" });
  });
  expect(mocks.confirm).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringContaining("Java language server stops importing them"),
    }),
  );
  expect(mocks.set).toHaveBeenCalledWith(
    "project",
    "languages.java.maven.unlinkedProjects",
    '["b/pom.xml","a/child/pom.xml"]',
  );
});

function manualReactor() {
  const app = { ...model.maven!.projects[0]!, pom: "app/pom.xml", dir: "app" };
  const core = { ...app, pom: "app/core/pom.xml", dir: "app/core", aggregated: true, parent: app.pom };
  const maven = { autoDiscover: false, linkedProjects: [] as string[], unlinkedProjects: [] as string[] };
  mocks.get.mockResolvedValue({ languages: { java: { maven } } });
  mocks.set.mockImplementation(async (_scope: string, key: string, value: string) => {
    if (key === "languages.java.maven.linkedProjects") maven.linkedProjects = JSON.parse(value);
    if (key === "languages.java.maven.unlinkedProjects") maven.unlinkedProjects = JSON.parse(value);
  });
  const current = (): BuildModel => {
    const loaded =
      (maven.autoDiscover || maven.linkedProjects.includes(app.pom)) && !maven.unlinkedProjects.includes(app.pom);
    if (!loaded) return { ...model, maven: null };
    const projects = maven.unlinkedProjects.includes(core.pom) ? [app] : [{ ...app, modules: [core.pom] }, core];
    return { ...model, maven: { ...model.maven!, projects } };
  };
  mocks.model.mockImplementation(async () => current());
  act(() => useBuild.setState({ model: current() }));
  const add = (pom: string) =>
    act(async () => {
      await executeAction("maven.addFileAsProject", { path: "/p/" + pom });
    });
  const unlink = (pom: string) =>
    act(async () => {
      await executeAction("maven.unlinkProjects", { pom });
    });
  const poms = () => useBuild.getState().model?.maven?.projects.map((p) => p.pom) ?? [];
  return { app: app.pom, core: core.pom, maven, add, unlink, poms };
}

it("can unlink a restored module of an explicitly linked reactor again with discovery off", async () => {
  const { app, core, maven, add, unlink, poms } = manualReactor();
  await add(app);
  expect(poms()).toEqual([app, core]);
  await unlink(core);
  expect(poms()).toEqual([app]);
  await add(core);
  expect(poms()).toEqual([app, core]);
  expect(maven.linkedProjects).toEqual([app]);
  await unlink(core);
  expect(poms()).toEqual([app]);
  expect(maven.linkedProjects).toEqual([app]);
  expect(maven.unlinkedProjects).toEqual([core]);
});

it("can unlink a manually added reactor after re-enabling discovery", async () => {
  const { app, core, maven, add, unlink, poms } = manualReactor();
  await add(app);
  maven.autoDiscover = true;
  expect(poms()).toEqual([app, core]);
  await unlink(app);
  expect(poms()).toEqual([]);
  expect(maven.linkedProjects).toEqual([]);
  expect(maven.unlinkedProjects).toEqual([app]);
});

it("ignores a POM that is not in the Maven model", async () => {
  await executeAction("maven.unlinkProjects", { pom: "missing/pom.xml" });
  expect(mocks.confirm).not.toHaveBeenCalled();
  expect(mocks.set).not.toHaveBeenCalled();
});

it("re-adds a picked POM using the plus button and preserves other unlinked roots", async () => {
  mocks.get.mockResolvedValue({
    languages: {
      java: { maven: { unlinkedProjects: ["a/pom.xml", "b/pom.xml"] } },
    },
  });
  mocks.open.mockResolvedValue("/p/a/pom.xml");
  act(() =>
    useBuild.setState({
      model: { ...model, maven: { ...model.maven!, projects: [] } },
    }),
  );
  render(<MavenView />);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Add Maven Projects" }));
  });
  await waitFor(() =>
    expect(mocks.open).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: "/p", directory: false })),
  );
  await waitFor(() =>
    expect(mocks.set).toHaveBeenCalledWith("project", "languages.java.maven.unlinkedProjects", '["b/pom.xml"]'),
  );
});

it.each([null, "/p/a/build.xml", "/p/a/pom.xml", "not-a-file"])(
  "ignores cancelled, invalid or already linked picks: %s",
  async (picked) => {
    mocks.open.mockResolvedValue(picked);
    await executeAction("maven.addProjects");
    expect(mocks.set).not.toHaveBeenCalled();
  },
);

it("imports a module directory from Project Structure when that directory contains pom.xml", async () => {
  mocks.get.mockResolvedValue({
    languages: { java: { maven: { unlinkedProjects: [], linkedProjects: [] } } },
  });
  mocks.open.mockResolvedValue("/B");
  mocks.readDir.mockResolvedValue([
    {
      name: "pom.xml",
      path: "/B/pom.xml",
      kind: "file",
      size: 1,
      mtimeMs: 1,
      ignored: false,
      excluded: false,
      hidden: false,
    },
  ]);
  await act(async () => {
    await executeAction("maven.importExternal");
  });
  expect(mocks.show).toHaveBeenCalledWith("maven");
  expect(mocks.open).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "Import Module from Existing Sources",
      directory: true,
      defaultPath: "/p",
    }),
  );
  expect(mocks.readDir).toHaveBeenCalledWith("/B");
  expect(mocks.set).toHaveBeenCalledWith("project", "languages.java.maven.linkedProjects", '["/B/pom.xml"]');
});

const fileEntry = (dir: string, name: string) => ({
  name,
  path: `${dir}/${name}`,
  kind: "file" as const,
  size: 1,
  mtimeMs: 1,
  ignored: false,
  excluded: false,
  hidden: false,
});

it("imports a module directory with a Gradle build as a linked Gradle build", async () => {
  mocks.open.mockResolvedValue("/B");
  mocks.readDir.mockResolvedValue([fileEntry("/B", "build.gradle.kts"), fileEntry("/B", "settings.gradle.kts")]);
  mocks.link.mockResolvedValue(model);
  await act(async () => {
    await executeAction("maven.importExternal");
  });
  expect(mocks.show).toHaveBeenCalledWith("gradle");
  expect(mocks.link).toHaveBeenCalledWith(["/B/settings.gradle.kts"]);
  expect(mocks.set).not.toHaveBeenCalled();
});

it("attaches a module directory without a build file outside the project, after asking", async () => {
  const attached = vi.fn();
  const off = registerAction({ id: "project.attachFolder", title: "Attach", run: ({ arg }) => attached(arg) });
  mocks.open.mockResolvedValue("/code/B");
  mocks.readDir.mockResolvedValue([fileEntry("/code/B", "Main.java")]);
  await act(async () => {
    await executeAction("maven.importExternal");
  });
  off();
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ ok: "Attach" }));
  expect(attached).toHaveBeenCalledWith("/code/B");
  expect(mocks.set).not.toHaveBeenCalled();
  expect(mocks.link).not.toHaveBeenCalled();
});

it("keeps Import Module from Existing Sources in a window with attached projects and attaches the directory", async () => {
  const attached = vi.fn();
  const off = registerAction({ id: "project.attachFolder", title: "Attach", run: ({ arg }) => attached(arg) });
  act(() =>
    useProject.setState({
      project: { root: "/p", workspace: { version: 1, name: "p", projects: ["/p", "/code/web"] } } as ProjectInfo,
    }),
  );
  setContext("workspaceOpen", true);
  try {
    expect(isActionEnabled(allActions().find((a) => a.id === "maven.importExternal")!)).toBe(true);
    mocks.open.mockResolvedValue("/code/admin");
    await act(async () => {
      await executeAction("maven.importExternal");
    });
    expect(mocks.open).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: "/p" }));
    expect(attached).toHaveBeenCalledWith("/code/admin");
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.set).not.toHaveBeenCalled();
    expect(mocks.link).not.toHaveBeenCalled();

    attached.mockClear();
    mocks.open.mockResolvedValue("/code/web/src");
    await act(async () => {
      await executeAction("maven.importExternal");
    });
    expect(attached).not.toHaveBeenCalled();
  } finally {
    off();
  }
});

it("doesn't offer to attach a folder where another root can't be attached (a remote window)", async () => {
  const attached = vi.fn();
  const off = registerAction({
    id: "project.attachFolder",
    title: "Attach",
    when: "projectLocal",
    run: ({ arg }) => attached(arg),
  });
  setContext("projectLocal", false);
  mocks.open.mockResolvedValue("/code/B");
  mocks.readDir.mockResolvedValue([fileEntry("/code/B", "Main.java")]);
  await act(async () => {
    await executeAction("maven.importExternal");
  });
  off();
  expect(mocks.confirm).not.toHaveBeenCalled();
  expect(attached).not.toHaveBeenCalled();
  expect(mocks.notify).toHaveBeenCalledWith(
    expect.objectContaining({ level: "warning", title: "Module was not imported", key: "module-import-no-attach" }),
  );
});

it("says a module directory without a build file inside the project is already part of it", async () => {
  mocks.open.mockResolvedValue("/p/lib");
  mocks.readDir.mockResolvedValue([]);
  await act(async () => {
    await executeAction("maven.importExternal");
  });
  expect(mocks.confirm).not.toHaveBeenCalled();
  expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Already in the project" }));
});

it("reports a module directory that can't be read", async () => {
  mocks.open.mockResolvedValue("/B");
  mocks.readDir.mockRejectedValue(new Error("denied"));
  await act(async () => {
    await executeAction("maven.importExternal");
  });
  expect(mocks.set).not.toHaveBeenCalled();
  expect(mocks.notify).toHaveBeenCalledWith(
    expect.objectContaining({ level: "warning", title: "Module was not imported" }),
  );
});

it("maps a module directory or a pom.xml onto the same link", () => {
  expect(mavenPomForImport("/code/B")).toBe("/code/B/pom.xml");
  expect(mavenPomForImport("/code/B/pom.xml")).toBe("/code/B/pom.xml");
});

it("links a sibling pom.xml outside the opened project and collapses duplicate spellings", async () => {
  mocks.get.mockResolvedValue({
    languages: { java: { maven: { unlinkedProjects: [], linkedProjects: [] } } },
  });
  mocks.open.mockResolvedValue(["/p/../B/pom.xml", "/B/pom.xml", "/other/notes.xml"]);
  await act(async () => {
    await executeAction("maven.addProjects");
  });
  expect(mocks.set).toHaveBeenCalledWith("project", "languages.java.maven.linkedProjects", '["/B/pom.xml"]');
  expect(mocks.notify).toHaveBeenCalledWith(
    expect.objectContaining({
      level: "warning",
      body: expect.stringContaining("/other/notes.xml"),
    }),
  );
});

it("links `\\\\?\\`-prefixed and differently-cased picks on Windows", async () => {
  const os = usePlatform.getState().os;
  usePlatform.setState({ os: "windows" });
  try {
    useProject.setState({ project: { root: "C:\\Projects\\demo" } as ProjectInfo });
    mocks.get.mockResolvedValue({
      languages: { java: { maven: { unlinkedProjects: [], linkedProjects: [] } } },
    });
    mocks.open.mockResolvedValue(["\\\\?\\C:\\Projects\\demo\\svc\\pom.xml", "c:/Projects/demo/web/pom.xml"]);
    await act(async () => {
      await executeAction("maven.addProjects");
    });
    expect(mocks.set).toHaveBeenCalledWith(
      "project",
      "languages.java.maven.linkedProjects",
      '["svc/pom.xml","web/pom.xml"]',
    );
  } finally {
    usePlatform.setState({ os });
  }
});

it("warns about a pick that is not a pom.xml instead of silently doing nothing", async () => {
  mocks.open.mockResolvedValue("/other/readme.xml");
  await act(async () => {
    await executeAction("maven.addProjects");
  });
  expect(mocks.set).not.toHaveBeenCalled();
  expect(mocks.notify).toHaveBeenCalledWith(
    expect.objectContaining({
      level: "warning",
      title: expect.stringContaining("not added"),
      body: expect.stringContaining("/other/readme.xml"),
    }),
  );
});

it("classifies inside, sibling and lexical paths without a filesystem walk", () => {
  expect(classifyPickedPoms("/p", ["/p/a/../stub/pom.xml", "/p/../B/pom.xml", "/B/pom.xml"])).toEqual({
    link: ["stub/pom.xml", "/B/pom.xml"],
    rejected: [],
  });
  expect(classifyPickedPoms("/p", ["/p/a/build.xml"])).toEqual({ link: [], rejected: ["/p/a/build.xml"] });
  const os = usePlatform.getState().os;
  usePlatform.setState({ os: "windows" });
  try {
    expect(
      classifyPickedPoms("C:\\Projects\\demo", [
        "\\\\?\\C:\\Projects\\demo\\..\\B\\pom.xml",
        "c:/Projects/demo/svc/pom.xml",
      ]),
    ).toEqual({ link: ["C:/Projects/B/pom.xml", "svc/pom.xml"], rejected: [] });
  } finally {
    usePlatform.setState({ os });
  }
});

it("links a manually picked alternate POM beside pom.xml", async () => {
  mocks.open.mockResolvedValue(["/p/pom-xc.xml"]);
  await act(async () => {
    await executeAction("maven.addProjects");
  });
  expect(mocks.set).toHaveBeenCalledWith("project", "languages.java.maven.linkedProjects", '["pom-xc.xml"]');
});

it("links picked POMs that no reactor lists as independent top-level projects", async () => {
  mocks.get.mockResolvedValue({
    languages: { java: { maven: { unlinkedProjects: ["b/pom.xml"], linkedProjects: ["tools/pom.xml"] } } },
  });
  // Clearing b's exclusion restores it through discovery.
  const b = { ...model.maven!.projects[0]!, pom: "b/pom.xml", dir: "b" };
  mocks.model.mockResolvedValue({ ...model, maven: { ...model.maven!, projects: [...model.maven!.projects, b] } });
  mocks.open.mockResolvedValue(["/p/stub/pom.xml", "/p/b/pom.xml", "/p/a/pom.xml", "/p/tools/pom.xml"]);
  await act(async () => {
    await executeAction("maven.addProjects");
  });
  expect(mocks.open).toHaveBeenCalledWith(expect.objectContaining({ multiple: true }));
  expect(mocks.set).toHaveBeenCalledWith("project", "languages.java.maven.unlinkedProjects", "[]");
  expect(mocks.set).toHaveBeenCalledWith(
    "project",
    "languages.java.maven.linkedProjects",
    '["tools/pom.xml","stub/pom.xml"]',
  );
});

it("unlinking an external project removes the link and does not delete it from disk", async () => {
  mocks.get.mockResolvedValue({ languages: { java: { maven: { linkedProjects: ["/B/pom.xml"] } } } });
  const external = {
    ...model.maven!.projects[0]!,
    pom: "/B/pom.xml",
    dir: "/B",
    artifactId: "b",
    displayName: "project-b",
  };
  const linked: BuildModel = { ...model, maven: { ...model.maven!, projects: [...model.maven!.projects, external] } };
  await act(async () => {
    useBuild.setState({ model: linked });
  });
  await act(async () => {
    await executeAction("maven.unlinkProjects", { pom: "/B/pom.xml" });
  });
  expect(mocks.set).toHaveBeenCalledWith("project", "languages.java.maven.linkedProjects", "[]");
  expect(mocks.set).not.toHaveBeenCalledWith("project", "languages.java.maven.unlinkedProjects", expect.anything());
});

it("unlinking a linked independent project removes the link instead of hiding it", async () => {
  mocks.model.mockResolvedValue({ ...model, maven: null });
  mocks.get.mockResolvedValue({ languages: { java: { maven: { linkedProjects: ["a/pom.xml"] } } } });
  await act(async () => {
    await executeAction("maven.unlinkProjects", { pom: "a/pom.xml" });
  });
  expect(mocks.set).toHaveBeenCalledWith("project", "languages.java.maven.linkedProjects", "[]");
  expect(mocks.set).not.toHaveBeenCalledWith("project", "languages.java.maven.unlinkedProjects", expect.anything());
});

const gradleBuild = (dir: string): GradleModel => ({
  dir,
  command: `/p/${dir}/gradlew`,
  env: { JAVA_HOME: `/${dir}/jdk` },
  javaVersion: 21,
  syncedAt: 1,
  stale: false,
  syncError: null,
  projects: [
    { path: ":", name: dir, dir, buildFile: `${dir}/build.gradle`, tasks: [] },
    {
      path: ":app",
      name: "app",
      dir: `${dir}/app`,
      buildFile: `${dir}/app/build.gradle`,
      tasks: [{ name: "test", group: "verification", description: null }],
    },
  ],
});

it("links from the toolbar and keeps Link available after unlinking the final build", async () => {
  const build = gradleBuild("first");
  const linked: BuildModel = { maven: null, gradle: [build] };
  mocks.link.mockResolvedValue(linked);
  mocks.unlink.mockResolvedValue({ maven: null, gradle: [] });
  mocks.open.mockResolvedValue(["/p/first/settings.gradle"]);
  act(() => useBuild.setState({ model: { maven: null, gradle: [] } }));
  render(<GradleView />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Link Gradle Projects" })));
  expect(mocks.link).toHaveBeenCalledWith(["/p/first/settings.gradle"]);
  expect(screen.getByText("first")).toBeTruthy();
  fireEvent.contextMenu(screen.getByText("first"));
  expect(mocks.menu).toHaveBeenCalledWith(
    expect.anything(),
    expect.arrayContaining([expect.objectContaining({ action: "gradle.unlinkProjects", arg: { buildDir: "first" } })]),
  );
  await act(async () => executeAction("gradle.unlinkProjects", { buildDir: "first" }));
  expect(mocks.unlink).toHaveBeenCalledWith(["first"]);
  expect(mocks.confirm).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining("Files will remain") }),
  );
  expect(screen.getByText("No Gradle projects")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Link Gradle Projects" })).toBeTruthy();
  expect(useBuild.getState().model?.gradle).toEqual([]);
});

it("leaves links unchanged when unlink is cancelled or a module is targeted", async () => {
  act(() => useBuild.setState({ model: { maven: null, gradle: [gradleBuild("first")] } }));
  mocks.confirm.mockResolvedValue(false);
  await executeAction("gradle.unlinkProjects", { buildDir: "first" });
  await executeAction("gradle.unlinkProjects", { buildDir: "first/app" });
  expect(mocks.unlink).not.toHaveBeenCalled();
  expect(useBuild.getState().model?.gradle).toHaveLength(1);
});

it("runs duplicate task paths with the selected build's wrapper, cwd and offline setting", async () => {
  const builds = [gradleBuild("first"), gradleBuild("second")];
  const model: BuildModel = { maven: null, gradle: builds };
  const roots = gradleRoots(builds);
  const expanded = expandableKeys(roots, (n) => gradleChildren(n, builds, [], "/p"));
  act(() =>
    useBuild.setState({
      model,
      expanded: { maven: new Set(), gradle: expanded },
      current: { gradle: gradleProjectKey(builds[1]!, builds[1]!.projects[1]!) },
      settings: { ...useBuild.getState().settings, gradle: { offline: true, skipTests: false } },
    }),
  );
  const started: RunConfig[] = [];
  const off = registerAction({
    id: "run.runConfig",
    title: "Run",
    hidden: true,
    run: ({ arg }) => {
      started.push((arg as { config: RunConfig }).config);
    },
  });
  render(<GradleView />);
  // The root of each build also lists the aggregated tasks of the whole build (IDEA semantics),
  // so `test` appears twice per build: once at the root, once under :app.
  const tasks = screen.getAllByText("test");
  expect(tasks).toHaveLength(4);
  await act(async () => fireEvent.doubleClick(tasks[3]!));
  expect(executeBuildLine("gradle", "test")).toBe(true);
  off();
  expect(started).toHaveLength(2);
  for (const config of started)
    expect(config).toMatchObject({
      command: "/p/second/gradlew",
      cwd: "second",
      args: [":app:test", "--offline"],
      // The build's `JAVA_HOME` follows Settings at launch instead of being frozen here (#2433).
      env: {},
    });
});

it("drops a late link result after the user changes projects", async () => {
  let finish!: (model: BuildModel) => void;
  mocks.open.mockResolvedValue("/p/first/build.gradle");
  mocks.link.mockImplementation(
    () =>
      new Promise<BuildModel>((resolve) => {
        finish = resolve;
      }),
  );
  const pending = executeAction("gradle.linkProjects");
  await vi.waitFor(() => expect(mocks.link).toHaveBeenCalled());
  await act(async () => {
    useProject.setState({ project: { root: "/other", trusted: false } as ProjectInfo });
    finish({ maven: null, gradle: [gradleBuild("first")] });
    await pending;
  });
  expect(useBuild.getState().model).toBeNull();
});

it("keeps a Gradle link picked right after a Maven reload that saw an outside change", async () => {
  const stale: BuildModel = { ...model, maven: { ...model.maven!, stale: true } };
  let finish!: (m: BuildModel) => void;
  mocks.sync.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  const reload = syncTool("maven");
  mocks.model.mockResolvedValue(stale);
  noteExternalBuildChange();
  await act(async () => loadModel());
  mocks.link.mockResolvedValue({ ...stale, gradle: [gradleBuild("first")] });
  let pick!: (paths: string[]) => void;
  mocks.open.mockReturnValue(new Promise((resolve) => (pick = resolve)));
  const linking = executeAction("gradle.linkProjects");
  await act(async () => {
    finish(stale);
    await reload;
  });
  await act(async () => {
    pick(["/p/first/settings.gradle"]);
    await linking;
  });
  expect(mocks.link).toHaveBeenCalledWith(["/p/first/settings.gradle"]);
});

// With attached projects the model lists staleRoots, so the follow-up runs as after an automatic reload.
it.each(["by hand", "automatically"] as const)(
  "keeps a Gradle link picked right after a Maven reload started %s with attached projects",
  async (how) => {
    const attached = (stale: boolean): BuildModel => ({
      ...model,
      maven: { ...model.maven!, stale, staleRoots: stale ? ["/p"] : [], changedRoots: stale ? ["/p"] : [] },
    });
    mocks.model.mockResolvedValue(attached(false));
    await act(async () => loadModel());
    let finish!: (m: BuildModel) => void;
    mocks.sync.mockReturnValueOnce(new Promise((resolve) => (finish = resolve))).mockReturnValue(new Promise(() => {}));
    mocks.model.mockResolvedValue(attached(true));
    noteExternalBuildChange();
    if (how === "by hand") void syncTool("maven");
    await act(async () => loadModel());
    noteExternalBuildChange();
    await act(async () => loadModel());
    mocks.link.mockResolvedValue({ ...attached(true), gradle: [gradleBuild("first")] });
    let pick!: (paths: string[]) => void;
    mocks.open.mockReturnValue(new Promise((resolve) => (pick = resolve)));
    const linking = executeAction("gradle.linkProjects");
    await act(async () => finish(attached(true)));
    await act(async () => {
      pick(["/p/first/settings.gradle"]);
      await linking;
    });
    // The reload and its follow-up.
    expect(mocks.sync).toHaveBeenCalledTimes(2);
    expect(mocks.link).toHaveBeenCalledWith(["/p/first/settings.gradle"]);
  },
);

it("routes Reload to the chosen independent build", async () => {
  const model: BuildModel = { maven: null, gradle: [gradleBuild("first"), gradleBuild("second")] };
  mocks.sync.mockResolvedValue(model);
  act(() => useBuild.setState({ model }));
  await executeAction("gradle.reload", { buildDir: "second" });
  await vi.waitFor(() =>
    expect(mocks.sync).toHaveBeenCalledWith(
      "gradle",
      expect.any(Number),
      false,
      [],
      "second",
      expect.anything(),
      false,
      false,
    ),
  );
});

it("does not offer Link or Unlink for a native Workspace window", async () => {
  act(() =>
    useProject.setState({
      project: { root: "/p", workspace: { version: 1, name: "workspace", projects: ["/p/first"] } } as ProjectInfo,
    }),
  );
  setContext("workspaceOpen", true);
  for (const id of ["gradle.linkProjects", "gradle.unlinkProjects"])
    expect(isActionEnabled(allActions().find((a) => a.id === id)!)).toBe(false);
  await executeAction("gradle.linkProjects");
  expect(mocks.open).not.toHaveBeenCalled();
  expect(mocks.link).not.toHaveBeenCalled();
});

it("does not link or start Gradle imports in an untrusted project", async () => {
  act(() => useProject.setState({ project: { root: "/p", trusted: false } as ProjectInfo }));
  await executeAction("gradle.linkProjects");
  expect(mocks.open).not.toHaveBeenCalled();
  expect(mocks.link).not.toHaveBeenCalled();
  expect(mocks.sync).not.toHaveBeenCalled();
});

it("offers Add as Maven Project only for a pom.xml Maven doesn't load, and links it", async () => {
  const items = (path: string) =>
    menuGroupItems("projectView", { paths: [path], dirs: [false] }).filter(
      (i) => i.kind === "action" && i.action === "maven.addFileAsProject",
    );
  expect(items("/p/a/pom.xml")).toEqual([]);
  expect(items("/p/b/build.xml")).toEqual([]);
  expect(items("/p/b/pom.xml")).toEqual([expect.objectContaining({ action: "maven.addFileAsProject" })]);
  await act(async () => {
    await executeAction("maven.addFileAsProject", { path: "/p/b/pom.xml" });
  });
  expect(mocks.set).toHaveBeenCalledWith("project", "languages.java.maven.linkedProjects", '["b/pom.xml"]');
});

it("hides the banner with discovery off and lets Add as Maven Project restore an explicit link", async () => {
  const original = useProject.getState().settings;
  const settings = { languages: { java: { maven: { autoDiscover: false, unlinkedProjects: ["b/pom.xml"] } } } };
  mocks.get.mockResolvedValue(settings);
  try {
    useProject.setState({ settings });
    const { useBanner } = useEditorBanners.getState().banners.get("maven.unlinkedPom")!;
    expect(renderHook(() => useBanner("/p/b/pom.xml")).result.current).toBeNull();
    await act(async () => {
      await executeAction("maven.addFileAsProject", { path: "/p/b/pom.xml" });
    });
    expect(mocks.set).toHaveBeenCalledWith("project", "languages.java.maven.unlinkedProjects", "[]");
    expect(mocks.set).toHaveBeenCalledWith("project", "languages.java.maven.linkedProjects", '["b/pom.xml"]');
  } finally {
    act(() => useProject.setState({ settings: original }));
  }
});

it("shows a banner above an unlinked pom.xml that loads or skips it", async () => {
  const { useBanner } = useEditorBanners.getState().banners.get("maven.unlinkedPom")!;
  const banner = (path: string) => renderHook(() => useBanner(path)).result.current;
  expect(banner("/p/a/pom.xml")).toBeNull();
  expect(banner("/p/a/target/classes/META-INF/maven/x/y/pom.xml")).toBeNull();
  expect(banner("/p/a/src/test/resources/pom.xml")).toBeNull();
  const shown = banner("/p/b/pom.xml")!;
  expect(shown.text).toBe("This Maven project is not loaded");
  await act(async () => shown.actions![0]!.run());
  await waitFor(() =>
    expect(mocks.set).toHaveBeenCalledWith("project", "languages.java.maven.linkedProjects", '["b/pom.xml"]'),
  );
  await waitFor(() => expect(useBuild.getState().loading).toBe(false));

  const skip = banner("/p/c/pom.xml")!.actions![1]!;
  act(() => skip.run());
  expect(banner("/p/c/pom.xml")).toBeNull();
  expect(banner("/p/c/sub/pom.xml")).toBeNull();
  expect(banner("/p/d/pom.xml")).not.toBeNull();
});

it("shows a banner above an unlinked Gradle script that loads its build or skips it", async () => {
  const { useBanner } = useEditorBanners.getState().banners.get("gradle.unlinkedBuild")!;
  const banner = (path: string) => renderHook(() => useBanner(path)).result.current;
  const linked = { dir: "api", syncedAt: 1, projects: [{ path: ":", dir: "api", buildFile: "api/build.gradle.kts" }] };
  act(() => useBuild.setState((s) => ({ model: { ...s.model!, gradle: [linked as unknown as GradleModel] } })));
  expect(banner("/p/api/build.gradle.kts")).toBeNull();
  expect(banner("/p/api/buildSrc/build.gradle.kts")).toBeNull();
  expect(banner("/p/x/src/test/resources/build.gradle")).toBeNull();
  // A module's script loads the build whose settings list it.
  mocks.kind.mockImplementation(async (path: string) => (path === "/p/a/b/settings.gradle" ? "file" : null));
  mocks.link.mockResolvedValue(useBuild.getState().model);
  const shown = banner("/p/a/b/app/build.gradle")!;
  await act(async () => shown.actions![0]!.run());
  await waitFor(() => expect(mocks.link).toHaveBeenCalledWith(["/p/a/b/settings.gradle"]));

  const skip = banner("/p/c/build.gradle")!.actions![1]!;
  act(() => skip.run());
  expect(banner("/p/c/build.gradle")).toBeNull();
  expect(banner("/p/c/sub/build.gradle")).toBeNull();
  expect(banner("/p/d/build.gradle")).not.toBeNull();
});

it("shows a banner above an unlinked build.sbt, not one of a build above", () => {
  const { useBanner } = useEditorBanners.getState().banners.get("sbt.unlinkedBuild")!;
  const banner = (path: string) => renderHook(() => useBanner(path)).result.current;
  const sbt = [{ dir: "api", syncedAt: 1 }] as unknown as BuildModel["sbt"];
  act(() => useBuild.setState((s) => ({ model: { ...s.model!, sbt } })));
  expect(banner("/p/api/build.sbt")).toBeNull();
  expect(banner("/p/api/core/build.sbt")).toBeNull();
  const skip = banner("/p/a/b/c/d/build.sbt")!.actions![1]!;
  act(() => skip.run());
  expect(banner("/p/a/b/c/d/build.sbt")).toBeNull();
});

it("stops suggesting a project the user unlinked", async () => {
  await act(async () => {
    await executeAction("maven.unlinkProjects", { pom: "a/pom.xml" });
  });
  expect(suggestsLoadingPom("a/pom.xml", useBuild.getState().settings.skippedPoms)).toBe(false);
  expect(suggestsLoadingPom("other/pom.xml", useBuild.getState().settings.skippedPoms)).toBe(true);
});

const unsynced = (root: BuildModel): BuildModel => ({
  maven: root.maven && { ...root.maven, syncedAt: null },
  gradle: (root.gradle ?? []).map((g) => ({ ...g, syncedAt: null })),
});

it("withdraws discovered Maven builds and offers them again when discovery is restored", async () => {
  vi.useFakeTimers();
  try {
    const found = unsynced(model);
    const toggle = async (next: BuildModel) => {
      mocks.model.mockResolvedValue(next);
      await act(async () => {
        emitLocalIdeEvent({ type: "settingsChanged", key: "languages.java.maven.autoDiscover" });
        await vi.advanceTimersByTimeAsync(300);
      });
    };
    act(() => useBuild.setState({ model: found }));
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ key: "build-found-maven" }));
    mocks.notify.mockClear();
    await toggle({ ...model, maven: null });
    expect(useBuild.getState().model?.maven).toBeNull();
    expect(mocks.expire).toHaveBeenCalledWith("build-found-maven");
    expect(mocks.notify).not.toHaveBeenCalled();
    await toggle(found);
    expect(useBuild.getState().model?.maven).toEqual(found.maven);
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ key: "build-found-maven" }));
    expect(mocks.sync).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("offers builds found only in subfolders instead of syncing them on open", async () => {
  const nested = unsynced({ maven: model.maven, gradle: [gradleBuild("samples/kotlin")] });
  mocks.sync.mockResolvedValue(nested);
  act(() => useBuild.setState({ root: "/nested", model: nested }));
  expect(mocks.sync).not.toHaveBeenCalled();
  const offers = mocks.notify.mock.calls.map(([n]) => n as { title: string; body: string; actions: { run(): void }[] });
  expect(offers.map((n) => [n.title, n.body])).toEqual([
    ["Maven build scripts found", "a/pom.xml"],
    ["Gradle build scripts found", "samples/kotlin"],
  ]);
  offers[0]!.actions[0]!.run();
  await vi.waitFor(() =>
    expect(mocks.sync).toHaveBeenCalledWith(
      "maven",
      expect.any(Number),
      false,
      [],
      null,
      expect.anything(),
      false,
      false,
    ),
  );
});

it("syncs builds at the project root and builds the user linked without asking", async () => {
  const root = unsynced({
    maven: { ...model.maven!, projects: [{ ...model.maven!.projects[0]!, pom: "pom.xml", dir: "" }] },
    gradle: [gradleBuild(""), gradleBuild("tools")],
  });
  act(() =>
    useProject.setState({
      project: { root: "/p" } as ProjectInfo,
      settings: { languages: { java: { gradle: { linkedProjects: ["", "tools"] } } } },
    }),
  );
  mocks.sync.mockResolvedValue(root);
  act(() => useBuild.setState({ root: "/rooted", model: root }));
  await vi.waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(3));
  expect(mocks.sync.mock.calls.map((c) => [c[0], c[4]])).toEqual([
    ["maven", null],
    ["gradle", ""],
    ["gradle", "tools"],
  ]);
  expect(mocks.notify).not.toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringMatching(/found$/) }));
  act(() => useProject.setState({ settings: null }));
});

it("syncs a nested Gradle build linked in IntelliJ IDEA without asking", async () => {
  const root = unsynced({ maven: null, gradle: [{ ...gradleBuild("mc/1.7.10"), linkedInIdea: true }] });
  mocks.sync.mockResolvedValue(root);
  act(() => useBuild.setState({ root: "/idea", model: root }));
  await vi.waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(1));
  expect(mocks.sync.mock.calls.map((c) => [c[0], c[4]])).toEqual([["gradle", "mc/1.7.10"]]);
  expect(mocks.notify).not.toHaveBeenCalledWith(expect.objectContaining({ key: "build-found-gradle" }));
});

async function folderActions(...paths: string[]) {
  const ctx = { paths, dirs: paths.map(() => true) };
  await prepareMenuGroups("projectView", ctx);
  return menuGroupItems("projectView", ctx).filter((i) => i.kind === "action" && i.action.startsWith("maven."));
}

it("links a collapsed folder's own POM like Add as Maven Project, without importing it", async () => {
  mocks.kind.mockResolvedValue("file");
  const projects = [
    ...model.maven!.projects,
    { ...model.maven!.projects[0]!, pom: "b/pom.xml", dir: "b", artifactId: "b" },
  ];
  mocks.model.mockResolvedValue({ ...model, maven: { ...model.maven!, projects, stale: true } });
  const [item] = await folderActions("/p/b");
  expect(item).toMatchObject({
    action: "maven.addFileAsProject",
    arg: { path: "/p/b/pom.xml" },
    label: "Add as Maven Project",
  });
  expect(mocks.kind).toHaveBeenCalledWith("/p/b/pom.xml");
  if (item?.kind !== "action") throw new Error("Missing folder action");
  await act(async () => {
    await executeAction(item.action, item.arg);
  });
  expect(mocks.set).toHaveBeenCalledWith("project", "languages.java.maven.linkedProjects", '["b/pom.xml"]');
  expect(mocks.sync).not.toHaveBeenCalled();
  expect(useBuild.getState().model?.maven?.stale).toBe(true);
  expect(await folderActions("/p/b")).toEqual([]);
});

it("does not offer a folder linked while the menu was being prepared", async () => {
  const projects = [...model.maven!.projects, { ...model.maven!.projects[0]!, pom: "b/pom.xml", dir: "b" }];
  mocks.kind.mockImplementationOnce(async () => {
    useBuild.setState({ model: { ...model, maven: { ...model.maven!, projects } } });
    return "file";
  });
  expect(await folderActions("/p/b")).toEqual([]);
});

it("does not offer a discovered subproject that is already part of the model", async () => {
  mocks.kind.mockResolvedValue("file");
  act(() => useBuild.setState({ model: unsynced(model) }));
  expect(await folderActions("/p/a")).toEqual([]);
});

it("omits imported, multiple and missing targets and forgets a removed POM", async () => {
  mocks.kind.mockResolvedValue("file");
  expect(await folderActions("/p/a")).toEqual([]);
  expect(await folderActions("/p/b", "/p/c")).toEqual([]);
  expect(mocks.kind).not.toHaveBeenCalled();
  expect(await folderActions("/p/b")).toHaveLength(1);
  mocks.kind.mockRejectedValueOnce(new Error("gone"));
  expect(await folderActions("/p/b")).toEqual([]);
  mocks.kind.mockResolvedValue("dir");
  expect(await folderActions("/p/c")).toEqual([]);
});

it.each([
  { root: "/p", trusted: false },
  { root: "/p", trusted: true, workspace: { version: 1, name: "WS", projects: ["/p/b"] } },
])("does not probe folders in restricted projects or workspaces ($trusted)", async (project) => {
  act(() => useProject.setState({ project: project as ProjectInfo }));
  expect(await folderActions("/p/b")).toEqual([]);
  expect(mocks.kind).not.toHaveBeenCalled();
});

it("checks the child file even when a directory is itself named pom.xml", async () => {
  mocks.kind.mockResolvedValue("file");
  const [item] = await folderActions("/p/pom.xml");
  expect(item).toMatchObject({ arg: { path: "/p/pom.xml/pom.xml" } });
});

const mavenItems = (ctx: { paths: string[]; dirs: boolean[] }) =>
  menuGroupItems("projectView", ctx).filter((i) => i.kind === "action" && i.action.startsWith("maven."));

it.each(["/p/b", "/p/c"])("keeps the later probe for %s when an earlier menu builds first", async (path) => {
  let finishFirst!: (kind: string) => void;
  let finishLater!: (kind: string) => void;
  mocks.kind
    .mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
    .mockImplementationOnce(() => new Promise((resolve) => (finishLater = resolve)));
  const first = { paths: ["/p/b"], dirs: [true] };
  const later = { paths: [path], dirs: [true] };
  const firstProbe = prepareMenuGroups("projectView", first);
  const laterProbe = prepareMenuGroups("projectView", later);
  expect(mavenItems(first)).toEqual([]);
  finishLater("file");
  await laterProbe;
  expect(mavenItems(later)).toMatchObject([{ action: "maven.addFileAsProject", arg: { path: `${path}/pom.xml` } }]);
  finishFirst("file");
  await firstProbe;
});

it("does not offer a folder to a menu built without preparing it", async () => {
  mocks.kind.mockResolvedValue("file");
  expect(await folderActions("/p/b")).toHaveLength(1);
  expect(mavenItems({ paths: ["/p/b"], dirs: [true] })).toEqual([]);
});

it("does not offer a folder whose POM was removed since an earlier menu", async () => {
  mocks.kind.mockResolvedValueOnce("file").mockRejectedValueOnce(new Error("gone"));
  expect(await folderActions("/p/b")).toHaveLength(1);
  expect(await folderActions("/p/b")).toEqual([]);
});

it("does not offer a folder the probe of an earlier right-click found", async () => {
  let finish!: (kind: string) => void;
  mocks.kind.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve))).mockResolvedValue("dir");
  void prepareMenuGroups("projectView", { paths: ["/p/b"], dirs: [true] });
  const later = { paths: ["/p/c"], dirs: [true] };
  await prepareMenuGroups("projectView", later);
  await act(async () => finish("file"));
  expect(
    menuGroupItems("projectView", later).filter((i) => i.kind === "action" && i.action.startsWith("maven.")),
  ).toEqual([]);
});

it("checks the target of a folder alias against linked Maven projects", async () => {
  mocks.kind.mockResolvedValue("file");
  mocks.canonical.mockResolvedValueOnce("/p/a/pom.xml").mockResolvedValueOnce("/p/b/pom.xml");
  expect(await folderActions("/p/alias")).toEqual([]);
  expect(await folderActions("/p/other")).toMatchObject([{ arg: { path: "/p/b/pom.xml" } }]);
});

it("checks the same linked POM when opening the file menu through an alias", async () => {
  const ctx = { paths: ["/p/alias/pom.xml"], dirs: [false] };
  mocks.canonical.mockResolvedValueOnce("/p/a/pom.xml");
  await prepareMenuGroups("projectView", ctx);
  expect(mavenItems(ctx)).toEqual([]);
});

it("leads a failed sync's banner with the root cause and offers the Gradle JVM when the build needs a newer one", async () => {
  const syncError =
    "Gradle runs on Java 17, but this build needs JDK 25 or newer.\n" +
    "Dependency requires at least JVM runtime version 25. This build uses a Java 17 JVM.\n\n" +
    "A problem occurred configuring root project 'mod'.\n> Could not resolve all artifacts for configuration 'classpath'.";
  act(() => useBuild.setState({ model: { maven: null, gradle: [{ ...gradleBuild("mod"), syncError }] } }));
  const opened: unknown[] = [];
  const off = registerAction({
    id: "file.settings",
    title: "Settings",
    hidden: true,
    run: ({ arg }) => void opened.push(arg),
  });
  render(<GradleView />);
  expect(screen.getByText("Gradle runs on Java 17, but this build needs JDK 25 or newer.")).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Choose Gradle JVM" })));
  expect(opened).toEqual(["build.gradle"]);
  off();
});

it("names a dependency without a POM in the Maven banner, after what failed", () => {
  const maven = {
    projects: [],
    profiles: [],
    syncedAt: 1,
    stale: false,
    syncError: null as string | null,
    missingPoms: [{ dependency: "x:lib:9", modules: ["app"] }],
  };
  act(() => useBuild.setState({ model: { maven, gradle: [] } }));
  render(<MavenView />);
  expect(screen.getByText("Missing POM: x:lib:9 (app)")).toBeTruthy();
  act(() => useBuild.setState({ model: { maven: { ...maven, syncError: "Non-parseable POM" }, gradle: [] } }));
  expect(screen.getByText("Non-parseable POM").parentElement!.title).toBe(
    "Non-parseable POM\nMissing POM: x:lib:9 (app)",
  );
  act(() => useBuild.setState({ model: { maven: { ...maven, missingPoms: [] }, gradle: [] } }));
  expect(screen.queryByText(/Missing POM/)).toBeNull();
});

it("removes unlinked and deleted builds from the Sync tab", async () => {
  const cause = "Dependency requires at least JVM runtime version 25. This build uses a Java 17 JVM.";
  const failed: BuildModel = {
    maven: null,
    gradle: [gradleBuild("first"), { ...gradleBuild("second"), syncError: cause }],
  };
  mocks.sync.mockImplementation(
    async (
      _tool: unknown,
      _request: unknown,
      _offline: unknown,
      _profiles: unknown,
      _dir: unknown,
      channel: Channel<SyncProgress>,
    ) => {
      const send = (p: Partial<SyncProgress>) =>
        (channel.onmessage as (p: SyncProgress) => void)({
          message: "",
          fraction: null,
          line: null,
          build: null,
          event: null,
          ...p,
        });
      send({ build: "first", event: { kind: "started", name: "first", startedAtMs: 1 } });
      send({ build: "first", line: "first output" });
      send({ build: "first", event: { kind: "finished", durationMs: 10, outcome: { status: "succeeded" } } });
      send({ build: "second", event: { kind: "started", name: "second", startedAtMs: 2 } });
      send({ build: "second", line: "FAILURE: Build failed with an exception." });
      const failure = { cause, detail: cause, hint: null };
      send({
        build: "second",
        event: { kind: "finished", durationMs: 20, outcome: { status: "failed", failures: [failure] } },
      });
      return failed;
    },
  );
  act(() => useBuild.setState({ model: { maven: null, gradle: [gradleBuild("first"), gradleBuild("second")] } }));
  await act(async () => syncTool("gradle"));
  const run = useBuildSync.getState().run!;
  expect(run.status).toBe("failed");
  expect(run.builds.map((b) => [b.dir, b.status])).toEqual([
    ["first", "success"],
    ["second", "failed"],
  ]);
  expect(run.builds[1]!.failures[0]!.cause).toBe(cause);

  mocks.unlink.mockResolvedValue({ maven: null, gradle: [gradleBuild("first")] });
  await act(async () => unlinkGradleProjects("second"));
  expect(useBuildSync.getState().run).toMatchObject({ status: "success", lines: ["first output"] });
  mocks.model.mockResolvedValue({ maven: null, gradle: [] });
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: ["/p/first"] });
  await waitFor(() => expect(useBuildSync.getState().run).toBeNull());
});

it("drops a queued Reload All when the last Gradle build disappears", async () => {
  useBuild.setState({ model: { maven: null, gradle: [gradleBuild("billing")] } });
  mocks.sync.mockResolvedValue({ maven: null, gradle: [] });
  await act(async () => {
    const pending = syncTool("gradle", "billing");
    requestSync("gradle");
    await pending;
  });
  expect(mocks.sync).toHaveBeenCalledTimes(1);
});

it("opens each queued Gradle failure from its banner and the first from the notification", async () => {
  let gradle = [gradleBuild("billing"), gradleBuild("orders")];
  act(() => useBuild.setState({ model: { maven: null, gradle } }));
  mocks.sync.mockImplementation(
    async (
      _tool: unknown,
      _request: unknown,
      _offline: unknown,
      _profiles: unknown,
      dir: string,
      channel: Channel<SyncProgress>,
    ) => {
      const send = (p: Partial<SyncProgress>) =>
        channel.onmessage({ message: "", fraction: null, line: null, build: dir, event: null, ...p });
      const cause = `Cannot configure ${dir}`;
      send({ event: { kind: "started", name: dir, startedAtMs: 1 } });
      send({ line: cause });
      const failure = { cause, detail: cause, hint: null };
      send({ event: { kind: "finished", durationMs: 20, outcome: { status: "failed", failures: [failure] } } });
      gradle = gradle.map((g) => (g.dir === dir ? { ...g, syncError: cause } : g));
      return { maven: null, gradle };
    },
  );
  await act(async () => {
    requestSync("gradle", "orders");
    requestSync("gradle", "billing");
  });
  const run = useBuildSync.getState().run!;
  expect(run.status).toBe("failed");
  expect(run.builds.map((b) => b.failures[0]!.cause)).toEqual(["Cannot configure orders", "Cannot configure billing"]);
  const shown: unknown[] = [];
  const off = registerAction({
    id: "build.showSync",
    title: "Show Sync in Build",
    hidden: true,
    run: ({ arg }) => void shown.push(arg),
  });
  const notification = mocks.notify.mock.calls.at(-1)![0] as {
    title: string;
    actions: { label: string; run: () => void }[];
  };
  expect(notification.title).toBe("Gradle sync failed");
  notification.actions.find((a) => a.label === "Show in Build")!.run();
  render(<GradleView />);
  const buttons = screen.getAllByRole("button", { name: "Show in Build" });
  fireEvent.click(buttons[0]!);
  fireEvent.click(buttons[1]!);
  expect(shown).toEqual(["billing", "billing", "orders"]);
  off();

  act(() => useProject.setState({ project: null }));
  expect(useBuildSync.getState().run).toBeNull();
});

it("keeps Load Maven Changes steady across save debounce and clears it for a comment-only save", async () => {
  const path = "/p/a/pom.xml";
  const { useBanner } = useEditorBanners.getState().banners.get("buildTools.loadChanges")!;
  const { result } = renderHook(() => useBanner(path));
  expect(result.current).toBeNull();

  act(() => useDocMeta.setState({ [path]: { dirty: true } as DocMeta }));
  expect(result.current?.actions?.[0]?.label).toBe("Load Maven Changes");

  mocks.model.mockClear().mockResolvedValue({ ...model, maven: { ...model.maven!, stale: false } });
  vi.useFakeTimers();
  try {
    act(() => {
      useDocMeta.setState({ [path]: { dirty: false } as DocMeta });
      _emitEditorEvent({ type: "docSaved", doc: 1, path });
    });
    // Still shown during the 300ms debounce so the banner does not flicker before the backend replies.
    expect(result.current?.actions?.[0]?.label).toBe("Load Maven Changes");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(mocks.model).toHaveBeenCalledTimes(1);
    expect(result.current).toBeNull();
  } finally {
    useDocMeta.setState({}, true);
    vi.useRealTimers();
  }
});

it("saves dirty files before manual Maven reload and keeps the sync result when docSaved rechecks", async () => {
  const path = "/p/a/pom.xml";
  const { useBanner } = useEditorBanners.getState().banners.get("buildTools.loadChanges")!;
  const { result } = renderHook(() => useBanner(path));
  const order: string[] = [];
  let finishSync!: (m: BuildModel) => void;
  const saveAll = vi.fn(async () => {
    order.push("saveAll");
    _emitEditorEvent({ type: "docSaved", doc: 1, path });
  });
  mocks.sync.mockImplementationOnce(
    () =>
      new Promise<BuildModel>((resolve) => {
        order.push("buildSync");
        finishSync = resolve;
      }),
  );
  mocks.model.mockResolvedValue({ ...model, maven: { ...model.maven!, stale: true } });
  provideEditorService({ saveAll } as unknown as EditorService);
  vi.useFakeTimers();
  try {
    const syncing = syncTool("maven");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(saveAll).toHaveBeenCalledWith({ skipUntitled: true });
    expect(order).toEqual(["saveAll", "buildSync"]);
    expect(useBuild.getState().model?.maven?.stale).toBe(true);

    await act(async () => {
      finishSync({ ...model, maven: { ...model.maven!, stale: false } });
      await syncing;
    });
    expect(useBuild.getState().model?.maven?.stale).toBe(false);
    expect(result.current).toBeNull();
  } finally {
    provideEditorService(undefined);
    vi.useRealTimers();
  }
});

it("cancelling a manual reload while saving stops before calling buildSync", async () => {
  let finishSave!: () => void;
  const saveAll = vi.fn(() => new Promise<void>((resolve) => (finishSave = resolve)));
  provideEditorService({ saveAll } as unknown as EditorService);
  try {
    const syncing = syncTool("maven");
    cancelSync("maven");
    finishSave();
    await syncing;
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(useBuild.getState().syncing.maven).toBeUndefined();
  } finally {
    provideEditorService(undefined);
  }
});

it("keeps Load Maven Changes offered when a POM is saved during an in-flight reload", async () => {
  const path = "/p/a/pom.xml";
  const { useBanner } = useEditorBanners.getState().banners.get("buildTools.loadChanges")!;
  const { result } = renderHook(() => useBanner(path));
  let finishSync!: (m: BuildModel) => void;
  let finishFirstRead!: (m: BuildModel) => void;
  let finishPostSyncRead!: (m: BuildModel) => void;
  mocks.sync.mockImplementationOnce(() => new Promise<BuildModel>((resolve) => (finishSync = resolve)));
  mocks.model
    .mockImplementationOnce(() => new Promise<BuildModel>((resolve) => (finishFirstRead = resolve)))
    .mockImplementationOnce(() => new Promise<BuildModel>((resolve) => (finishPostSyncRead = resolve)));

  vi.useFakeTimers();
  try {
    const syncing = syncTool("maven");
    // User edits and saves pom.xml while the reload is already running.
    await act(async () => {
      _emitEditorEvent({ type: "docSaved", doc: 1, path });
      await vi.advanceTimersByTimeAsync(300);
    });
    // Sync finishes before the in-flight recheck resolves and immediately starts a post-sync recheck.
    await act(async () => {
      finishSync({ ...model, maven: { ...model.maven!, stale: false } });
      await syncing;
    });
    expect(result.current?.actions?.[0]?.label).toBe("Load Maven Changes");

    // The superseded pre-sync recheck is ignored; the post-sync recheck settles the banner state.
    await act(async () => {
      finishFirstRead({ ...model, maven: { ...model.maven!, stale: false } });
      finishPostSyncRead({ ...model, maven: { ...model.maven!, stale: true } });
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(useBuild.getState().model?.maven?.stale).toBe(true));
    expect(result.current?.actions?.[0]?.label).toBe("Load Maven Changes");
  } finally {
    vi.useRealTimers();
  }
});

it("keeps Load Maven Changes offered when a mid-sync save check finished before the reload ended", async () => {
  const path = "/p/a/pom.xml";
  const { useBanner } = useEditorBanners.getState().banners.get("buildTools.loadChanges")!;
  const { result } = renderHook(() => useBanner(path));
  let finishSync!: (m: BuildModel) => void;
  mocks.sync.mockImplementationOnce(() => new Promise<BuildModel>((resolve) => (finishSync = resolve)));
  mocks.model.mockResolvedValue({ ...model, maven: { ...model.maven!, stale: true } });

  vi.useFakeTimers();
  try {
    const syncing = syncTool("maven");
    // Save happens mid-sync; its debounced recheck finishes before buildSync returns.
    await act(async () => {
      _emitEditorEvent({ type: "docSaved", doc: 1, path });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(useBuild.getState().model?.maven?.stale).toBe(true);

    mocks.model.mockClear().mockResolvedValueOnce({ ...model, maven: { ...model.maven!, stale: true } });
    // buildSync returns its pre-save snapshot (`stale: false`), then triggers a post-sync recheck.
    await act(async () => {
      finishSync({ ...model, maven: { ...model.maven!, stale: false } });
      await syncing;
    });
    await vi.waitFor(() => expect(mocks.model).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(result.current?.actions?.[0]?.label).toBe("Load Maven Changes"));
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])(
  "settles the banner and loading when unlinking Gradle during a save check (fails: %s)",
  async (fails) => {
    const path = "/p/a/pom.xml";
    const { useBanner } = useEditorBanners.getState().banners.get("buildTools.loadChanges")!;
    const { result } = renderHook(() => useBanner(path));
    let finishRead!: (m: BuildModel) => void;
    const withGradle: BuildModel = { ...model, gradle: [gradleBuild("first")] };
    const staleAfterFailure: BuildModel = { ...withGradle, maven: { ...withGradle.maven!, stale: true } };
    act(() => useBuild.setState({ model: withGradle }));
    mocks.model
      .mockImplementationOnce(() => new Promise<BuildModel>((resolve) => (finishRead = resolve)))
      .mockResolvedValueOnce(staleAfterFailure);
    mocks.confirm.mockResolvedValue(true);
    if (fails) mocks.unlink.mockRejectedValueOnce(new Error("unlink failed"));
    else mocks.unlink.mockResolvedValue(model);

    vi.useFakeTimers();
    try {
      await act(async () => {
        _emitEditorEvent({ type: "docSaved", doc: 1, path });
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(useBuild.getState().loading).toBe(true);
      expect(result.current?.actions?.[0]?.label).toBe("Load Maven Changes");

      await act(async () => {
        if (fails) await expect(unlinkGradleProjects("first")).rejects.toThrow("unlink failed");
        else await executeAction("gradle.unlinkProjects", { buildDir: "first" });
      });
      finishRead(withGradle);
      await vi.waitFor(() => expect(useBuild.getState().loading).toBe(false));
      if (fails) expect(result.current?.actions?.[0]?.label).toBe("Load Maven Changes");
      else expect(result.current).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  },
);

it("does not save open editors on automatic initial project sync", async () => {
  const saveAll = vi.fn(async () => {});
  provideEditorService({ saveAll } as unknown as EditorService);
  mocks.sync.mockResolvedValue(model);
  try {
    act(() => {
      useBuild.setState({
        root: "/p",
        model: {
          ...model,
          maven: { ...model.maven!, syncedAt: null, projects: [{ ...model.maven!.projects[0]!, dir: "" }] },
        },
      });
    });
    await vi.waitFor(() => expect(mocks.sync).toHaveBeenCalled());
    expect(saveAll).not.toHaveBeenCalled();
  } finally {
    provideEditorService(undefined);
  }
});
