import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useDocMeta, type DocMeta } from "@/editor/core/model/docMeta";
import type { BuildModel, GradleModel, SbtBuild } from "@/platform/ipc";
import { EditorBanners } from "@/editor/core/view/Banner";
import { isSbtBuildFile, registerBuildReloadBanner } from "./reloadBanner";
import { useBuild } from "./store";

const syncTool = vi.hoisted(() => vi.fn(async () => {}));
const syncSbt = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./store", async (original) => ({ ...(await original<typeof import("./store")>()), syncTool, syncSbt }));

const PATH = "/p/pom.xml";

const gradle = (stale: boolean): GradleModel =>
  ({
    dir: "tools",
    projects: [{ path: ":", name: "tools", dir: "tools", buildFile: "tools/build.gradle.kts", tasks: [] }],
    javaVersion: 21,
    command: "gradle",
    env: {},
    syncedAt: 1,
    stale,
    syncError: null,
  }) as GradleModel;

const sbt = (stale: boolean, syncedAt: number | null = 1): SbtBuild => ({
  dir: "",
  command: "sbt",
  version: "1.10.7",
  projects: [{ id: "root", dir: "", root: true }],
  syncedAt,
  stale,
});

const model = (syncedAt: number | null, stale: boolean, gradleBuilds: GradleModel[] = []): BuildModel =>
  ({
    maven: {
      projects: [
        {
          pom: "pom.xml",
          dir: "",
          groupId: "com.example",
          artifactId: "app",
          version: "1",
          packaging: "jar",
          displayName: "app",
          parent: null,
          modules: [],
          aggregated: false,
          plugins: [],
          dependencies: [],
          profiles: [],
          javaVersion: 21,
          sourceEncoding: null,
          command: null,
          options: [],
          env: {},
        },
      ],
      profiles: [],
      syncedAt,
      stale,
      syncError: null,
    },
    gradle: gradleBuilds,
  }) as unknown as BuildModel;

describe("build reload banner", () => {
  let dispose: () => void;
  beforeEach(() => {
    useDocMeta.setState({}, true);
    useBuild.setState({ root: "/p", model: model(1, true), syncing: {}, pendingBuildSaves: new Map() });
    syncTool.mockClear();
    dispose = registerBuildReloadBanner();
  });
  afterEach(() => {
    dispose();
    useDocMeta.setState({}, true);
    useBuild.setState({ root: null, model: null, syncing: {}, sbtSyncing: false, pendingBuildSaves: new Map() });
  });

  it("is shown for a pom.xml of a Maven project whose saved change left the model stale", () => {
    render(<EditorBanners path={PATH} />);
    expect(screen.getByRole("status").textContent).toContain("Build files changed since the last reload");
    expect(screen.getByRole("button", { name: "Load Maven Changes" })).toBeTruthy();
  });

  it("is hidden while the imported model is up to date, and before the first sync", () => {
    const { unmount } = render(<EditorBanners path={PATH} />);
    act(() => useBuild.setState({ model: model(1, false) }));
    expect(screen.queryByRole("status")).toBeNull();
    unmount();

    act(() => useBuild.setState({ model: model(null, true) }));
    render(<EditorBanners path={PATH} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("is hidden while a reload runs, and for files outside the Maven model", () => {
    useBuild.setState({ syncing: { maven: { request: 1, message: "Syncing", fraction: null } } });
    const { unmount } = render(<EditorBanners path={PATH} />);
    expect(screen.queryByRole("status")).toBeNull();
    unmount();

    useBuild.setState({ syncing: {}, model: model(1, true) });
    render(<EditorBanners path="/p/other.txt" />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("reloads Maven like the tool window's Load Maven Changes", () => {
    render(<EditorBanners path={PATH} />);
    fireEvent.click(screen.getByRole("button", { name: "Load Maven Changes" }));
    expect(syncTool).toHaveBeenCalledWith("maven");
  });

  it("offers Load Gradle Changes above a stale Gradle build's scripts, for that build", () => {
    useBuild.setState({ model: model(1, false, [gradle(true)]) });
    const { unmount } = render(<EditorBanners path="/p/tools/build.gradle.kts" />);
    fireEvent.click(screen.getByRole("button", { name: "Load Gradle Changes" }));
    expect(syncTool).toHaveBeenCalledWith("gradle", "tools");
    unmount();

    render(<EditorBanners path="/p/tools/settings.gradle" />);
    expect(screen.getByRole("button", { name: "Load Gradle Changes" })).toBeTruthy();
  });

  it("is hidden above an up-to-date Gradle build and above other files of a stale one", () => {
    useBuild.setState({ model: model(1, false, [gradle(false)]) });
    const { unmount } = render(<EditorBanners path="/p/tools/build.gradle.kts" />);
    expect(screen.queryByRole("status")).toBeNull();
    unmount();

    useBuild.setState({ model: model(1, false, [gradle(true)]) });
    render(<EditorBanners path="/p/tools/src/Main.kt" />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("offers Load sbt Changes above a changed build.sbt once the build was reloaded", () => {
    useBuild.setState({ model: { maven: null, gradle: [], sbt: [sbt(true)] } });
    const { unmount } = render(<EditorBanners path="/p/build.sbt" />);
    expect(screen.getByRole("status").textContent).toContain("Build files changed since the last reload");
    fireEvent.click(screen.getByRole("button", { name: "Load sbt Changes" }));
    expect(syncSbt).toHaveBeenCalled();
    unmount();

    render(<EditorBanners path="/p/project/Dependencies.scala" />);
    expect(screen.getByRole("button", { name: "Load sbt Changes" })).toBeTruthy();
  });

  it("is hidden above an up-to-date or never-reloaded sbt build, while its reload runs, and above sources", () => {
    const cases: [SbtBuild, boolean, string][] = [
      [sbt(false), false, "/p/build.sbt"],
      [sbt(true, null), false, "/p/build.sbt"],
      [sbt(true), true, "/p/build.sbt"],
      [sbt(true), false, "/p/src/main/scala/A.scala"],
    ];
    for (const [build, sbtSyncing, path] of cases) {
      act(() => useBuild.setState({ model: { maven: null, gradle: [], sbt: [build] }, sbtSyncing }));
      const { unmount } = render(<EditorBanners path={path} />);
      expect(screen.queryByRole("status"), path).toBeNull();
      unmount();
    }
  });

  it("offers Load Maven Changes for an unsaved dirty pom.xml and hides it again when clean", () => {
    useBuild.setState({ model: model(1, false) });
    render(<EditorBanners path={PATH} />);
    expect(screen.queryByRole("status")).toBeNull();

    act(() => useDocMeta.setState({ [PATH]: { dirty: true } as DocMeta }));
    expect(screen.getByRole("button", { name: "Load Maven Changes" })).toBeTruthy();

    act(() => useDocMeta.setState({ [PATH]: { dirty: false } as DocMeta }));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("offers Load Maven Changes for a dirty sibling POM or .mvn config, not unlinked or never-synced builds", () => {
    const base = model(1, false);
    const multi: BuildModel = {
      ...base,
      maven: {
        ...base.maven!,
        projects: [base.maven!.projects[0]!, { ...base.maven!.projects[0]!, pom: "sub/pom.xml", dir: "sub" }],
      },
    };
    useBuild.setState({ model: multi });
    const { unmount } = render(<EditorBanners path={PATH} />);

    act(() => useDocMeta.setState({ "/p/unlinked/pom.xml": { dirty: true } as DocMeta }));
    expect(screen.queryByRole("status")).toBeNull();

    act(() => useDocMeta.setState({ "/p/sub/pom.xml": { dirty: true } as DocMeta }, true));
    expect(screen.getByRole("button", { name: "Load Maven Changes" })).toBeTruthy();

    act(() => useDocMeta.setState({ "/p/.mvn/maven.config": { dirty: true } as DocMeta }, true));
    expect(screen.getByRole("button", { name: "Load Maven Changes" })).toBeTruthy();
    unmount();

    useBuild.setState({ model: model(null, false) });
    useDocMeta.setState({ [PATH]: { dirty: true } as DocMeta }, true);
    render(<EditorBanners path={PATH} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("offers Load Gradle Changes and Load sbt Changes for unsaved edits in that build only", () => {
    const otherGradle: GradleModel = {
      ...gradle(false),
      dir: "other",
      projects: [{ path: ":", name: "other", dir: "other", buildFile: "other/build.gradle.kts", tasks: [] }],
    };
    useBuild.setState({ model: model(1, false, [gradle(false), otherGradle]) });
    useDocMeta.setState({ "/p/tools/build.gradle.kts": { dirty: true } as DocMeta }, true);
    const { unmount } = render(<EditorBanners path="/p/tools/settings.gradle" />);
    expect(screen.getByRole("button", { name: "Load Gradle Changes" })).toBeTruthy();
    unmount();

    const second = render(<EditorBanners path="/p/other/build.gradle.kts" />);
    expect(screen.queryByRole("status")).toBeNull();
    second.unmount();

    useBuild.setState({ model: { maven: null, gradle: [], sbt: [sbt(false), { ...sbt(false), dir: "extra" }] } });
    useDocMeta.setState({ "/p/project/Dependencies.scala": { dirty: true } as DocMeta }, true);
    const sbtRoot = render(<EditorBanners path="/p/build.sbt" />);
    expect(screen.getByRole("button", { name: "Load sbt Changes" })).toBeTruthy();
    sbtRoot.unmount();

    render(<EditorBanners path="/p/extra/build.sbt" />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("offers the banner above .mvn config, Gradle inputs, and outside-root linked Gradle/sbt builds", () => {
    useBuild.setState({ model: model(1, false) });
    useDocMeta.setState({ "/p/.mvn/maven.config": { dirty: true } as DocMeta }, true);
    const mvn = render(<EditorBanners path="/p/.mvn/maven.config" />);
    expect(screen.getByRole("button", { name: "Load Maven Changes" })).toBeTruthy();
    mvn.unmount();

    const externalGradle: GradleModel = {
      ...gradle(false),
      dir: "/ext/app",
      projects: [{ path: ":", name: "app", dir: "/ext/app", buildFile: "/ext/app/build.gradle.kts", tasks: [] }],
    };
    useBuild.setState({ model: model(1, false, [externalGradle]) });
    useDocMeta.setState({ "/ext/app/gradle/libs.versions.toml": { dirty: true } as DocMeta }, true);
    const extG = render(<EditorBanners path="/ext/app/build.gradle.kts" />);
    expect(screen.getByRole("button", { name: "Load Gradle Changes" })).toBeTruthy();
    extG.unmount();

    const propsG = render(<EditorBanners path="/ext/app/gradle.properties" />);
    expect(screen.getByRole("button", { name: "Load Gradle Changes" })).toBeTruthy();
    propsG.unmount();

    useBuild.setState({ model: { maven: null, gradle: [], sbt: [{ ...sbt(false), dir: "/ext/sbt-app" }] } });
    useDocMeta.setState({ "/ext/sbt-app/version.sbt": { dirty: true } as DocMeta }, true);
    const sbtExt = render(<EditorBanners path="/ext/sbt-app/version.sbt" />);
    expect(screen.getByRole("button", { name: "Load sbt Changes" })).toBeTruthy();
    sbtExt.unmount();
  });

  it("ignores unlinked nested settings.gradle and keeps nested Gradle builds isolated", () => {
    const rootGradle: GradleModel = {
      ...gradle(false),
      dir: "",
      projects: [
        { path: ":", name: "root", dir: "", buildFile: "build.gradle", tasks: [] },
        {
          path: ":shared",
          name: "shared",
          dir: "/ext/shared",
          buildFile: "/ext/shared/build.gradle",
          build: ":shared",
          tasks: [],
        },
      ],
    };
    const nestedGradle = gradle(false);
    useBuild.setState({ model: model(1, false, [rootGradle, nestedGradle]) });

    // Unlinked sample settings.gradle under the root does not offer a reload.
    useDocMeta.setState({ "/p/samples/demo/settings.gradle": { dirty: true } as DocMeta }, true);
    const sample = render(<EditorBanners path="/p/samples/demo/settings.gradle" />);
    expect(screen.queryByRole("status")).toBeNull();
    sample.unmount();

    // Editing a nested linked build's settings.gradle does not leak onto the outer root build.
    useDocMeta.setState({ "/p/tools/settings.gradle": { dirty: true } as DocMeta }, true);
    const outer = render(<EditorBanners path="/p/build.gradle" />);
    expect(screen.queryByRole("status")).toBeNull();
    outer.unmount();

    // External included build's settings.gradle.kts belongs to the root build.
    useDocMeta.setState({ "/ext/shared/settings.gradle.kts": { dirty: true } as DocMeta }, true);
    const included = render(<EditorBanners path="/p/build.gradle" />);
    expect(screen.getByRole("button", { name: "Load Gradle Changes" })).toBeTruthy();
    included.unmount();
  });

  it("updates the dirty banner when a Maven module is replaced", () => {
    const base = model(1, false);
    const withSub = (sub: string): BuildModel => ({
      ...base,
      maven: {
        ...base.maven!,
        projects: [base.maven!.projects[0]!, { ...base.maven!.projects[0]!, pom: `${sub}/pom.xml`, dir: sub }],
      },
    });
    useBuild.setState({ model: withSub("sub-a") });
    useDocMeta.setState({ "/p/sub-b/pom.xml": { dirty: true } as DocMeta }, true);
    render(<EditorBanners path={PATH} />);
    expect(screen.queryByRole("status")).toBeNull();

    act(() => useBuild.setState({ model: withSub("sub-b") }));
    expect(screen.getByRole("button", { name: "Load Maven Changes" })).toBeTruthy();
  });
});

describe("isSbtBuildFile", () => {
  it("matches the files sbt reads for a build, not sources or the tools' own plugins", () => {
    expect(isSbtBuildFile("", "/p", "/p/build.sbt")).toBe(true);
    expect(isSbtBuildFile("", "/p", "/p/version.sbt")).toBe(true);
    expect(isSbtBuildFile("", "/p", "/p/project/plugins.sbt")).toBe(true);
    expect(isSbtBuildFile("", "/p", "/p/project/build.properties")).toBe(true);
    expect(isSbtBuildFile("tools", "/p", "/p/tools/project/Dependencies.scala")).toBe(true);
    expect(isSbtBuildFile("", "/p", "/p/project/metals.sbt")).toBe(false);
    expect(isSbtBuildFile("", "/p", "/p/src/main/scala/A.scala")).toBe(false);
    expect(isSbtBuildFile("", "/p", "/p/project/project/metals.sbt")).toBe(false);
    expect(isSbtBuildFile("tools", "/p", "/p/build.sbt")).toBe(false);
  });
});
