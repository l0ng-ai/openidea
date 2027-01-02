import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { registerAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import type { BuildModel, MavenDependency } from "@/platform/ipc";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import type { MenuItem } from "@/ui";
import { MavenView } from "./BuildToolView";
import { activate } from "./index";
import { useBuild } from "./store";

const mocks = vi.hoisted(() => ({ declaration: vi.fn(), menu: vi.fn(), notify: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    call: (value: unknown) => value,
    commands: { ...real.commands, mavenDependencyDeclaration: mocks.declaration, runConfigs: async () => [] },
  };
});
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mocks.notify, expire: vi.fn() }),
}));
vi.mock("@/ui", async (original) => ({
  ...(await original<typeof import("@/ui")>()),
  showContextMenu: mocks.menu,
}));

function dep(coords: string, children: MavenDependency[] = [], extra: Partial<MavenDependency> = {}): MavenDependency {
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

const guice = dep("com.google.inject:guice:5.1.0", [
  dep("aopalliance:aopalliance:1.0"),
  dep("com.google.guava:guava:30.1-jre", [], { omitted: "conflict", conflictWith: "32.1.3-jre" }),
]);

function module(
  pom: string,
  artifactId: string,
  dependencies: MavenDependency[],
  modules: string[] = [],
  aggregated = false,
) {
  return {
    pom,
    dir: pom.replace(/\/?pom\.xml$/, ""),
    groupId: "demo",
    artifactId,
    version: "1.0",
    packaging: modules.length ? "pom" : "jar",
    displayName: artifactId,
    parent: null,
    modules,
    aggregated,
    plugins: [],
    dependencies,
    profiles: [],
    javaVersion: 17,
    sourceEncoding: null,
    command: "mvn",
    options: [],
    env: {},
  };
}

const model: BuildModel = {
  maven: {
    projects: [
      module("pom.xml", "parent", [], ["app/pom.xml"]),
      module("app/pom.xml", "app", [dep("com.google.guava:guava:32.1.3-jre"), guice], [], true),
    ],
    profiles: [],
    syncedAt: 1,
    stale: false,
    syncError: null,
  },
  gradle: [],
};

const location = {
  path: "/p/app/pom.xml",
  range: { start: { line: 12, col: 4 }, end: { line: 16, col: 17 } },
};

describe("Maven tool window: Jump to Source on a dependency", () => {
  let dispose: () => void = () => {};
  const openFile = vi.fn(() => Promise.resolve());
  const started: unknown[] = [];
  let offRun: () => void = () => {};
  beforeEach(() => {
    provideEditorService({ openFile, openInput: vi.fn(), activePath: () => null } as unknown as EditorService);
    setContext("projectOpen", true);
    dispose = activate();
    offRun = registerAction({
      id: "run.runConfig",
      title: "Run",
      hidden: true,
      run: ({ arg }) => void started.push(arg),
    });
    mocks.declaration.mockResolvedValue(location);
    const app = "mvn:app/pom.xml";
    act(() =>
      useBuild.setState({
        root: "/p",
        model,
        expanded: {
          maven: new Set(["mvn:pom.xml", app, `${app}:deps`, `${app}:deps/com.google.inject:guice:1`]),
          gradle: new Set(),
        },
      }),
    );
  });
  afterEach(() => {
    offRun();
    dispose();
    setContext("projectOpen", false);
    started.length = 0;
    vi.clearAllMocks();
  });

  const row = (text: string) => screen.getByText(text).closest("[role=treeitem]")!;
  const pressF4 = async (text: string) => {
    fireEvent.mouseDown(row(text), { button: 0 });
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("tree"), { key: "F4" });
    });
  };
  const menuItems = (text: string): MenuItem[] => {
    fireEvent.contextMenu(screen.getByText(text));
    return mocks.menu.mock.lastCall![1] as MenuItem[];
  };

  it("opens the module's pom.xml at a direct dependency from the context menu", async () => {
    render(<MavenView />);
    const items = menuItems("com.google.inject:guice:5.1.0");
    const jump = items.find((i) => "label" in i && i.label === "Jump to Source");
    expect(jump).toMatchObject({ shortcut: "F4" });
    expect(items.map((i) => ("label" in i ? i.label : i.kind))).toEqual([
      "Jump to Source",
      "Copy Coordinates",
      "Download Sources",
      "Download Documentation",
    ]);
    await act(async () => (jump as { run: () => void }).run());
    expect(mocks.declaration).toHaveBeenCalledWith("app/pom.xml", {
      groupId: "com.google.inject",
      artifactId: "guice",
    });
    expect(openFile).toHaveBeenCalledWith("/p/app/pom.xml", {
      focus: true,
      selection: { line: 12, col: 4, endLine: 16, endCol: 17 },
    });
  });

  it("jumps with F4, and from a transitive dependency to the direct one that brings it in", async () => {
    render(<MavenView />);
    await pressF4("com.google.guava:guava:32.1.3-jre");
    expect(mocks.declaration).toHaveBeenLastCalledWith("app/pom.xml", {
      groupId: "com.google.guava",
      artifactId: "guava",
    });
    await pressF4("aopalliance:aopalliance:1.0");
    expect(mocks.declaration).toHaveBeenLastCalledWith("app/pom.xml", {
      groupId: "com.google.inject",
      artifactId: "guice",
    });
    expect(openFile).toHaveBeenCalledTimes(2);
  });

  it("warns instead of opening a file when the pom.xml has no declaration", async () => {
    mocks.declaration.mockRejectedValue(new Error("guava is not declared in a pom.xml of this project"));
    render(<MavenView />);
    await pressF4("com.google.guava:guava:32.1.3-jre");
    expect(openFile).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warning",
        title: "Cannot find the declaration",
        body: "guava is not declared in a pom.xml of this project",
      }),
    );
  });

  it("keeps F4 on other rows: it toggles a node and runs a phase", async () => {
    render(<MavenView />);
    await pressF4("Dependencies");
    expect(screen.queryByText("com.google.inject:guice:5.1.0")).toBeNull();
    await pressF4("Dependencies");
    expect(screen.getByText("com.google.inject:guice:5.1.0")).toBeTruthy();
    // As with Enter, collapsing closed what was open below it.
    expect(screen.queryByText("aopalliance:aopalliance:1.0")).toBeNull();

    act(() => {
      const { expanded } = useBuild.getState();
      useBuild.setState({
        expanded: { ...expanded, maven: new Set([...expanded.maven, "mvn:app/pom.xml:lifecycle"]) },
      });
    });
    await pressF4("package");
    expect(mocks.declaration).not.toHaveBeenCalled();
    expect(started).toHaveLength(1);
  });
});
