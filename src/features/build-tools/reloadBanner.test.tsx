import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { BuildModel, GradleModel } from "@/platform/ipc";
import { EditorBanners } from "@/editor/core/view/Banner";
import { registerBuildReloadBanner } from "./reloadBanner";
import { useBuild } from "./store";

const syncTool = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./store", async (original) => ({ ...(await original<typeof import("./store")>()), syncTool }));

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
    useBuild.setState({ root: "/p", model: model(1, true), syncing: {} });
    syncTool.mockClear();
    dispose = registerBuildReloadBanner();
  });
  afterEach(() => {
    dispose();
    useBuild.setState({ root: null, model: null, syncing: {} });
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
});
