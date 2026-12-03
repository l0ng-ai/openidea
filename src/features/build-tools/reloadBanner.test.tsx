import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { registerAction } from "@/platform/actions";
import type { BuildModel } from "@/platform/ipc";
import { EditorBanners } from "@/editor/core/view/Banner";
import { registerMavenReload } from "./reloadBanner";
import { useBuild } from "./store";

const PATH = "/p/pom.xml";

const model = (syncedAt: number | null, stale: boolean): BuildModel =>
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
    gradle: [],
  }) as unknown as BuildModel;

describe("Maven reload banner", () => {
  let dispose: () => void;
  beforeEach(() => {
    useBuild.setState({ root: "/p", model: model(1, true), syncing: {} });
    dispose = registerMavenReload();
  });
  afterEach(() => {
    dispose();
    useBuild.setState({ root: null, model: null, syncing: {} });
  });

  it("is shown for a pom.xml of a Maven project whose saved change left the model stale", () => {
    render(<EditorBanners path={PATH} />);
    expect(screen.getByRole("status").textContent).toContain("Maven project needs to be reloaded");
    expect(screen.getByRole("button", { name: "Reload Maven Project" })).toBeTruthy();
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

  it("runs the existing Maven reload command from its action", () => {
    const run = vi.fn();
    const off = registerAction({ id: "maven.reload", title: "Reload All Maven Projects", hidden: true, run });
    render(<EditorBanners path={PATH} />);
    fireEvent.click(screen.getByRole("button", { name: "Reload Maven Project" }));
    expect(run).toHaveBeenCalledTimes(1);
    off();
  });
});
