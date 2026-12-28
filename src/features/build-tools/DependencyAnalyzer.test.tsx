import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { executeAction, registerAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import type { BuildModel, GradleDependency, GradleModel, MavenDependency } from "@/platform/ipc";
import { ContextMenuHost } from "@/ui";
import { menuGroupItems, provideEditorService, type EditorService } from "@/workbench/contributions";
import { DependencyAnalyzer } from "./DependencyAnalyzer";
import { activate } from "./index";
import { ANALYZER_KIND, useAnalyzer, useBuild } from "./store";

const ipc = vi.hoisted(() => ({
  exclude: vi.fn(),
  upgrade: vi.fn(),
  declaration: vi.fn(),
  gradle: vi.fn(),
  cancel: vi.fn(async () => {}),
  sync: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    call: (value: unknown) => value,
    commands: {
      ...real.commands,
      mavenExcludeDependency: ipc.exclude,
      mavenUpdateDependencyVersion: ipc.upgrade,
      mavenDependencyDeclaration: ipc.declaration,
      gradleDependencies: ipc.gradle,
      cancelRequest: ipc.cancel,
      buildSync: ipc.sync,
      runConfigs: async () => [],
    },
  };
});

function dep(coords: string, extra: Partial<MavenDependency> = {}, children: MavenDependency[] = []): MavenDependency {
  const [groupId, artifactId, version] = coords.split(":");
  return {
    groupId: groupId!,
    artifactId: artifactId!,
    version: version!,
    type: "jar",
    classifier: null,
    scope: "compile",
    optional: false,
    children,
    ...extra,
  };
}

const model: BuildModel = {
  maven: {
    projects: [
      {
        pom: "pom.xml",
        dir: "",
        groupId: "demo",
        artifactId: "conflict-demo",
        version: "1.0",
        packaging: "jar",
        displayName: "conflict-demo",
        parent: null,
        modules: [],
        aggregated: false,
        plugins: [],
        dependencies: [
          dep("com.google.guava:guava:32.1.3-jre"),
          dep("com.google.inject:guice:5.1.0", {}, [
            dep("com.google.guava:guava:30.1-jre", { omitted: "conflict", conflictWith: "32.1.3-jre" }),
          ]),
        ],
        profiles: [],
        javaVersion: 17,
        sourceEncoding: null,
        command: "mvn",
        options: [],
        env: {},
      },
    ],
    profiles: [],
    syncedAt: 1,
    stale: false,
    syncError: null,
  },
  gradle: [],
};

describe("dependency analyzer", () => {
  let dispose: () => void = () => {};
  const openInput = vi.fn(() => Promise.resolve());
  const openFile = vi.fn(() => Promise.resolve());
  beforeEach(() => {
    provideEditorService({ openInput, openFile, activePath: () => null } as unknown as EditorService);
    setContext("projectOpen", true);
    dispose = activate();
    act(() => useBuild.setState({ root: "/p", model }));
  });
  afterEach(() => {
    dispose();
    setContext("projectOpen", false);
    vi.clearAllMocks();
  });

  it("opens as an editor tab from the action and from a pom.xml's menus", async () => {
    await executeAction("maven.analyzeDependencies", { pom: "pom.xml" });
    expect(openInput).toHaveBeenCalledWith(expect.objectContaining({ kind: ANALYZER_KIND }), { focus: true });
    expect(useAnalyzer.getState().module).toBe("pom.xml");
    for (const menu of ["editor", "projectView", "editorTab"] as const) {
      const items = menuGroupItems(menu, { paths: ["/p/pom.xml"] });
      expect(items[0]).toMatchObject({ action: "maven.analyzeDependencies", arg: { pom: "pom.xml" } });
    }
    expect(menuGroupItems("editor", { paths: ["/p/other/pom.xml"] })).toEqual([]);
    expect(menuGroupItems("editor", { paths: ["/p/src/Main.java"] })).toEqual([]);
  });

  it("marks conflicts, shows their usages and excludes through the direct dependency", async () => {
    ipc.exclude.mockResolvedValue({ path: "/p/pom.xml", range: {} });
    render(<DependencyAnalyzer input={{ kind: ANALYZER_KIND, key: ANALYZER_KIND }} />);
    fireEvent.click(screen.getByRole("button", { name: "Show conflicts only", pressed: false }));
    expect(screen.getByRole("button", { name: "Show conflicts only", pressed: true })).toBeTruthy();
    expect(screen.queryByText("com.google.inject:guice")).toBeNull();
    fireEvent.mouseDown(screen.getByText("com.google.guava:guava").closest("[role=treeitem]")!, { button: 0 });
    expect(screen.getByText("omitted for conflict with 32.1.3-jre")).toBeTruthy();
    expect(screen.getByText("com.google.inject:guice:5.1.0")).toBeTruthy();
    // Only the transitive usage can be excluded.
    const exclude = screen.getAllByRole("button", { name: "Exclude" });
    expect(exclude).toHaveLength(1);
    await act(async () => fireEvent.click(exclude[0]!));
    expect(ipc.exclude).toHaveBeenCalledWith(
      "pom.xml",
      { groupId: "com.google.inject", artifactId: "guice" },
      { groupId: "com.google.guava", artifactId: "guava" },
    );
  });

  it("upgrades a dependency to the latest version from the context menu", async () => {
    ipc.upgrade.mockResolvedValue("33.0.0-jre");
    ipc.sync.mockResolvedValue({ status: "ok", data: {} });
    render(
      <>
        <DependencyAnalyzer input={{ kind: ANALYZER_KIND, key: ANALYZER_KIND }} />
        <ContextMenuHost />
      </>,
    );
    fireEvent.contextMenu(screen.getByText("com.google.guava:guava").closest("[role=treeitem]")!);
    const item = await screen.findByRole("menuitem", { name: "Update to latest version…" });
    await act(async () => fireEvent.click(item));
    expect(ipc.upgrade).toHaveBeenCalledWith("pom.xml", "com.google.guava", "guava", "32.1.3-jre", expect.any(Number));
  });

  it("hides and shows the groupId in the list and the tree with View Options › Show GroupId", async () => {
    const { container } = render(
      <>
        <DependencyAnalyzer input={{ kind: ANALYZER_KIND, key: ANALYZER_KIND }} />
        <ContextMenuHost />
      </>,
    );
    const labels = () => [...container.querySelectorAll("[role=treeitem]")].map((r) => r.textContent);
    const toggle = async (checked: boolean) => {
      fireEvent.click(screen.getByRole("button", { name: "View Options" }));
      const item = await screen.findByRole("menuitemcheckbox", { name: "Show GroupId" });
      expect(item).toHaveAttribute("aria-checked", String(checked));
      fireEvent.click(item);
    };
    expect(screen.getByText("com.google.guava:guava")).toBeTruthy();
    await toggle(true);
    expect(labels()).toEqual(["guava32.1.3-jre30.1-jre", "guice5.1.0"]);
    // Speed search matches only what the rows show.
    const tree = screen.getByRole("tree", { name: "Dependencies" });
    fireEvent.keyDown(tree, { key: "o" });
    expect(screen.queryByRole("treeitem", { selected: true })).toBeNull();
    fireEvent.keyDown(tree, { key: "Escape" });
    for (const k of "gui") fireEvent.keyDown(tree, { key: k });
    expect(screen.getByRole("treeitem", { selected: true })).toHaveTextContent(/^guice/);
    fireEvent.keyDown(tree, { key: "Escape" });
    // The search still matches the hidden groupId, and the usages keep full coordinates.
    fireEvent.change(screen.getByRole("textbox", { name: "Search dependencies" }), {
      target: { value: "com.google.inject" },
    });
    expect(labels()).toEqual(["guice5.1.0"]);
    fireEvent.mouseDown(screen.getByText("guice").closest("[role=treeitem]")!, { button: 0 });
    expect(screen.getByText("com.google.inject:guice:5.1.0")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Search dependencies" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Show as Tree" }));
    expect(labels()).toEqual(["guava32.1.3-jre", "guice5.1.0"]);
    await toggle(false);
    expect(labels()).toEqual(["com.google.guava:guava32.1.3-jre", "com.google.inject:guice5.1.0"]);
  });

  it("sorts the list by the shown name and keeps the classifier when the groupId is hidden", async () => {
    const maven = {
      ...model.maven!,
      projects: [
        {
          ...model.maven!.projects[0]!,
          dependencies: [
            dep("io.netty:netty-transport-native-epoll:4.1.100", { classifier: "linux-x86_64" }),
            dep("org.slf4j:slf4j-api:2.0.13"),
            dep("org.apache.commons:commons-lang3:3.14.0"),
          ],
        },
      ],
    };
    act(() => useBuild.setState({ model: { maven, gradle: [] } }));
    const { container } = render(
      <>
        <DependencyAnalyzer input={{ kind: ANALYZER_KIND, key: ANALYZER_KIND }} />
        <ContextMenuHost />
      </>,
    );
    const labels = () => [...container.querySelectorAll("[role=treeitem]")].map((r) => r.textContent);
    expect(labels()).toEqual([
      "io.netty:netty-transport-native-epoll:linux-x86_644.1.100",
      "org.apache.commons:commons-lang33.14.0",
      "org.slf4j:slf4j-api2.0.13",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "View Options" }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Show GroupId" }));
    expect(labels()).toEqual([
      "commons-lang33.14.0",
      "netty-transport-native-epoll:linux-x86_644.1.100",
      "slf4j-api2.0.13",
    ]);
  });

  it("shows module names as written in Chinese", async () => {
    const { _resetI18nForTests, setLocale, tx } = await import("@/platform/i18n");
    await setLocale("zh");
    try {
      // Precondition: the zh catalog translates the word, so a translated label would differ.
      expect(tx("dev")).not.toBe("dev");
      expect(tx("test")).not.toBe("test");
      const maven = { ...model.maven!, projects: [{ ...model.maven!.projects[0]!, displayName: "dev" }] };
      const build = { ...gradle, projects: [{ ...gradle.projects[0]!, name: "test" }] };
      act(() => useBuild.setState({ model: { maven, gradle: [build] } }));
      render(<DependencyAnalyzer input={{ kind: ANALYZER_KIND, key: ANALYZER_KIND }} />);
      const picker = screen.getByRole("button", { name: tx("Module") });
      expect(picker).toHaveTextContent(/^dev$/);
      fireEvent.click(picker);
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["devpom.xml", "test. :"]);
    } finally {
      _resetI18nForTests();
    }
  });
});

function gradleDep(coords: string, selected: string | null, children: GradleDependency[] = []): GradleDependency {
  const [group, name, requested] = coords.split(":");
  return {
    group: group!,
    name: name!,
    requested: requested ?? null,
    selected,
    project: false,
    repeated: false,
    constraint: false,
    unresolved: false,
    children,
  };
}

const gradle: GradleModel = {
  dir: "",
  projects: [
    {
      path: ":",
      name: "demo",
      dir: "",
      buildFile: "build.gradle",
      tasks: [],
      resolvableConfigurations: ["reviewTools", "runtimeClasspath"],
    },
    {
      path: ":app",
      name: "app",
      dir: "app",
      buildFile: "app/build.gradle.kts",
      tasks: [],
      resolvableConfigurations: ["runtimeClasspath"],
    },
  ],
  javaVersion: null,
  command: "gradle",
  env: {},
  syncedAt: null,
  stale: false,
  syncError: null,
};

describe("dependency analyzer for Gradle", () => {
  let dispose: () => void = () => {};
  const reload = vi.fn();
  let unregister: () => void;
  const openInput = vi.fn(() => Promise.resolve());
  beforeEach(() => {
    provideEditorService({ openInput, activePath: () => null } as unknown as EditorService);
    setContext("projectOpen", true);
    unregister = registerAction({ id: "libraries.reload", title: "Reload External Libraries", run: reload });
    dispose = activate();
    act(() => useBuild.setState({ root: "/g", model: { maven: null, gradle: [gradle] } }));
  });
  afterEach(() => {
    unregister();
    dispose();
    setContext("projectOpen", false);
    vi.clearAllMocks();
  });

  it("opens for a project from the action and from its build script's menus", async () => {
    await executeAction("gradle.analyzeDependencies", { gradlePath: ":app" });
    expect(openInput).toHaveBeenCalledWith(expect.objectContaining({ kind: ANALYZER_KIND }), { focus: true });
    expect(useAnalyzer.getState().module).toBe('gradle:["",":app"]');
    const items = menuGroupItems("projectView", { paths: ["/g/app/build.gradle.kts"] });
    expect(items).toContainEqual(
      expect.objectContaining({ action: "gradle.analyzeDependencies", arg: { path: "/g/app/build.gradle.kts" } }),
    );
    await executeAction("gradle.analyzeDependencies", { path: "/g/build.gradle" });
    expect(useAnalyzer.getState().module).toBe('gradle:["",":"]');
    expect(menuGroupItems("editor", { paths: ["/g/other/build.gradle"] })).toEqual([]);
  });

  it("reads the configuration's report and marks versions Gradle replaced", async () => {
    ipc.gradle.mockResolvedValue([
      gradleDep("org.springframework.boot:spring-boot-starter-json", "3.2.0", [
        gradleDep("com.fasterxml.jackson.core:jackson-databind:2.15.0", "2.15.3"),
      ]),
      gradleDep("com.fasterxml.jackson.core:jackson-databind:2.15.3", null),
    ]);
    act(() => useAnalyzer.setState({ module: 'gradle:["",":app"]' }));
    render(<DependencyAnalyzer input={{ kind: ANALYZER_KIND, key: ANALYZER_KIND }} />);
    expect(ipc.gradle).toHaveBeenCalledWith(":app", "runtimeClasspath", false, expect.any(Number), "");
    await screen.findByText("com.fasterxml.jackson.core:jackson-databind");
    expect(reload).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Show conflicts only", pressed: false }));
    expect(screen.queryByText("org.springframework.boot:spring-boot-starter-json")).toBeNull();
    fireEvent.mouseDown(screen.getByText("com.fasterxml.jackson.core:jackson-databind").closest("[role=treeitem]")!, {
      button: 0,
    });
    expect(screen.getByText("requested 2.15.0")).toBeTruthy();
    expect(screen.getByText("org.springframework.boot:spring-boot-starter-json:3.2.0")).toBeTruthy();
    // Exclude and Jump to Source edit a pom.xml: not offered for Gradle.
    expect(screen.queryByRole("button", { name: "Exclude" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Jump to Source" })).toBeNull();
  });

  it("offers only the selected Gradle project's resolvable configurations", async () => {
    ipc.gradle.mockImplementation(async (_project: string, configuration: string) =>
      configuration === "reviewTools" ? [{ ...gradleDep("::", null), name: ":support", project: true }] : [],
    );
    act(() => useBuild.setState({ root: "/configuration-list" }));
    render(<DependencyAnalyzer input={{ kind: ANALYZER_KIND, key: ANALYZER_KIND }} />);
    const selector = screen.getByRole("button", { name: "Configuration" });
    expect(selector).toHaveTextContent("runtimeClasspath");
    fireEvent.click(selector);
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["reviewTools", "runtimeClasspath"]);
    fireEvent.click(screen.getByRole("option", { name: "reviewTools" }));
    await waitFor(() => expect(ipc.gradle).toHaveBeenLastCalledWith(":", "reviewTools", false, expect.any(Number), ""));
    expect(await screen.findByRole("treeitem", { name: ":support" })).toBeInTheDocument();

    act(() => useAnalyzer.setState({ module: 'gradle:["",":app"]' }));
    expect(selector).toHaveTextContent("runtimeClasspath");
    await waitFor(() =>
      expect(ipc.gradle).toHaveBeenLastCalledWith(":app", "runtimeClasspath", false, expect.any(Number), ""),
    );
  });

  it("loads missing configuration metadata through the linked build's normal sync", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", { transformCallback: () => 1 });
    const linked = { ...gradle, dir: "linked", projects: [gradle.projects[0]!] };
    let complete!: (model: BuildModel) => void;
    ipc.sync.mockReturnValueOnce(new Promise<BuildModel>((resolve) => (complete = resolve)));
    ipc.gradle.mockResolvedValue([]);
    try {
      act(() =>
        useBuild.setState({
          root: "/configuration-discovery",
          model: {
            maven: null,
            gradle: [{ ...linked, projects: [{ ...linked.projects[0]!, resolvableConfigurations: undefined }] }],
          },
        }),
      );
      render(<DependencyAnalyzer input={{ kind: ANALYZER_KIND, key: ANALYZER_KIND }} />);
      expect(ipc.sync).toHaveBeenCalledExactlyOnceWith(
        "gradle",
        expect.any(Number),
        false,
        [],
        "linked",
        expect.anything(),
        false,
        false,
      );
      expect(ipc.gradle).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Configuration" })).toBeDisabled();
      await act(async () => complete({ maven: null, gradle: [linked] }));
      expect(ipc.gradle).toHaveBeenCalledExactlyOnceWith(":", "runtimeClasspath", false, expect.any(Number), "linked");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows an empty configuration list without running a dependency report or syncing again", () => {
    act(() =>
      useBuild.setState({
        model: {
          maven: null,
          gradle: [{ ...gradle, projects: [{ ...gradle.projects[0]!, resolvableConfigurations: [] }] }],
        },
      }),
    );
    render(<DependencyAnalyzer input={{ kind: ANALYZER_KIND, key: ANALYZER_KIND }} />);
    expect(screen.getByText("No resolvable Gradle configurations")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Configuration" })).toBeDisabled();
    expect(ipc.gradle).not.toHaveBeenCalled();
    expect(ipc.sync).not.toHaveBeenCalled();
  });

  it("routes identical project paths and report caches by linked build", async () => {
    const builds = ["one", "two"].map((dir) => ({
      ...gradle,
      dir,
      syncedAt: 1,
      projects: gradle.projects.map((p) => ({ ...p, dir: `${dir}/${p.dir}`, buildFile: `${dir}/${p.buildFile}` })),
    }));
    ipc.gradle.mockResolvedValue([]);
    act(() => {
      useBuild.setState({ model: { maven: null, gradle: builds } });
      useAnalyzer.setState({ module: 'gradle:["one",":app"]' });
    });
    render(<DependencyAnalyzer input={{ kind: ANALYZER_KIND, key: ANALYZER_KIND }} />);
    await waitFor(() =>
      expect(ipc.gradle).toHaveBeenCalledWith(":app", "runtimeClasspath", false, expect.any(Number), "one"),
    );
    act(() => useAnalyzer.setState({ module: 'gradle:["two",":app"]' }));
    await waitFor(() =>
      expect(ipc.gradle).toHaveBeenLastCalledWith(":app", "runtimeClasspath", false, expect.any(Number), "two"),
    );
    expect(ipc.gradle).toHaveBeenCalledTimes(2);
  });

  it("shows why Gradle could not resolve the configuration", async () => {
    ipc.gradle.mockRejectedValue(new Error("Could not resolve all files for configuration ':app:runtimeClasspath'."));
    act(() => useAnalyzer.setState({ module: 'gradle:["",":"]' }));
    render(<DependencyAnalyzer input={{ kind: ANALYZER_KIND, key: ANALYZER_KIND }} />);
    expect(await screen.findByText("Cannot resolve dependencies")).toBeTruthy();
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByText(/Could not resolve all files/)).toBeTruthy();
    ipc.gradle.mockResolvedValue([]);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
    expect(ipc.gradle).toHaveBeenCalledTimes(2);
    expect(await screen.findByText("No dependencies")).toBeTruthy();
  });
});
