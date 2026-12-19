import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { validateProjectStructure } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import type { ScopeContext } from "@/platform/scopes";
import {
  customHierarchyScope,
  customHierarchyScopeName,
  matchesHierarchyScope,
  selectableCustomScopes,
  setHierarchyScope,
  useHierarchyScope,
} from "./hierarchyScope";

const initialProject = useProject.getState();
const initialRoots = useProjectRoots.getState();

afterEach(() => {
  cleanup();
  setHierarchyScope("/p", "all");
  setHierarchyScope("/p1", "all");
  setHierarchyScope("/p2", "all");
  localStorage.clear();
  useProject.setState(initialProject, true);
  useProjectRoots.setState(initialRoots, true);
});

const ctx: ScopeContext = {
  roots: [
    { path: "src/main/java", kind: "source", detectedFrom: "pom.xml" },
    { path: "src/test/java", kind: "test", detectedFrom: "pom.xml" },
    { path: "target", kind: "excluded", detectedFrom: "pom.xml" },
  ],
  modules: [{ name: "app", path: "" }],
  scopes: [{ name: "Controllers", pattern: "file:src/main/java/web//*" }],
};

describe("hierarchyScope", () => {
  it("matches built-in, current-file, excluded, library, and custom scopes", () => {
    useProject.setState({ project: { root: "/p", name: "app", isGit: false } as never, settings: {} as never });
    const prod = "/p/src/main/java/web/OrderController.java";
    const service = "/p/src/main/java/OrderService.java";
    const test = "/p/src/test/java/OrderHelper.java";
    const excluded = "/p/target/generated/Foo.java";
    const library = "/m2/org/example/Lib.java";

    expect(matchesHierarchyScope("all", library, ctx, service)).toBe(true);
    expect(matchesHierarchyScope("all", excluded, ctx, service)).toBe(true);

    expect(matchesHierarchyScope("production", prod, ctx, service)).toBe(true);
    expect(matchesHierarchyScope("production", test, ctx, service)).toBe(false);
    expect(matchesHierarchyScope("production", excluded, ctx, service)).toBe(false);
    expect(matchesHierarchyScope("production", library, ctx, service)).toBe(false);

    expect(matchesHierarchyScope("test", test, ctx, service)).toBe(true);
    expect(matchesHierarchyScope("test", prod, ctx, service)).toBe(false);
    expect(matchesHierarchyScope("test", library, ctx, service)).toBe(false);

    expect(matchesHierarchyScope("project", prod, ctx, service)).toBe(true);
    expect(matchesHierarchyScope("project", test, ctx, service)).toBe(true);
    expect(matchesHierarchyScope("project", excluded, ctx, service)).toBe(false);
    expect(matchesHierarchyScope("project", library, ctx, service)).toBe(false);

    expect(matchesHierarchyScope("currentFile", service, ctx, service)).toBe(true);
    expect(matchesHierarchyScope("currentFile", prod, ctx, service)).toBe(false);
    // Windows drive-letter casing and slash normalization stay consistent with samePath.
    expect(matchesHierarchyScope("currentFile", "c:\\repo\\App.java", ctx, "C:/repo/App.java")).toBe(true);

    const custom = customHierarchyScope("Controllers");
    expect(customHierarchyScopeName(custom)).toBe("Controllers");
    expect(customHierarchyScopeName("production")).toBeNull();
    expect(matchesHierarchyScope(custom, prod, ctx, service)).toBe(true);
    expect(matchesHierarchyScope(custom, service, ctx, service)).toBe(false);
    expect(matchesHierarchyScope(customHierarchyScope("Missing"), prod, ctx, service)).toBe(false);
  });

  it("uses an attached workspace member's own test roots when filtering Production and Tests", () => {
    useProject.setState({
      project: {
        root: "/ws/app",
        name: "app",
        isGit: false,
        workspace: { projects: ["/ws/app", "/ws/shared"] },
      } as never,
      settings: {} as never,
    });
    useProjectRoots.setState({
      root: "/ws/app",
      detected: [{ path: "src/main", kind: "source", detectedFrom: "pom.xml" }],
      attached: [
        {
          root: "/ws/shared",
          detected: [{ path: "spec-fixtures", kind: "test", detectedFrom: "pom.xml" }],
          structure: validateProjectStructure(undefined),
        },
      ],
    });
    const sharedFixture = "/ws/shared/spec-fixtures/SharedHelper.java";
    const sharedMain = "/ws/shared/src/SharedMain.java";
    expect(matchesHierarchyScope("production", sharedFixture, ctx)).toBe(false);
    expect(matchesHierarchyScope("test", sharedFixture, ctx)).toBe(true);
    expect(matchesHierarchyScope("production", sharedMain, ctx)).toBe(true);
    expect(matchesHierarchyScope("test", sharedMain, ctx)).toBe(false);
  });

  it("persists selected scopes per project and falls back to All when a custom scope is removed", () => {
    const custom = [{ name: "API", pattern: "file:src/api//*" }];
    useProject.setState({ project: { root: "/p1", name: "p1", isGit: false } as never, settings: {} as never });
    const { result, rerender } = renderHook(({ scopes }) => useHierarchyScope(scopes), {
      initialProps: { scopes: custom },
    });
    expect(result.current).toBe("all");

    act(() => setHierarchyScope("/p1", customHierarchyScope("API")));
    expect(result.current).toBe("custom:API");
    expect(JSON.parse(localStorage.getItem("openidea.hierarchy.scope.v1") ?? "{}")).toEqual({ "/p1": "custom:API" });

    // Switching projects isolates each project's saved scope.
    act(() => useProject.setState({ project: { root: "/p2", name: "p2", isGit: false } as never }));
    expect(result.current).toBe("all");
    act(() => setHierarchyScope("/p2", "production"));
    expect(result.current).toBe("production");

    // Switching back restores /p1's scope, and removing the custom scope falls back to All.
    act(() => useProject.setState({ project: { root: "/p1", name: "p1", isGit: false } as never }));
    expect(result.current).toBe("custom:API");
    rerender({ scopes: [] });
    expect(result.current).toBe("all");
  });

  it("classifies files inside workspace-container members relative to project.root", () => {
    useProject.setState({
      project: {
        root: "/ws",
        name: "ws",
        isGit: false,
        workspace: { projects: ["/ws/app", "/ws/shared"] },
      } as never,
      settings: {} as never,
    });
    useProjectRoots.setState({ root: "/ws", detected: [], attached: [] });
    const wsCtx: ScopeContext = {
      roots: [
        { path: "app/src/main/java", kind: "source", detectedFrom: "app/pom.xml" },
        { path: "app/src/test/java", kind: "test", detectedFrom: "app/pom.xml" },
        { path: "app/target", kind: "excluded", detectedFrom: "app/pom.xml" },
      ],
      modules: [
        { name: "app", path: "/ws/app" },
        { name: "shared", path: "/ws/shared" },
      ],
      scopes: [],
    };
    const prod = "/ws/app/src/main/java/OrderService.java";
    const test = "/ws/app/src/test/java/OrderServiceTest.java";
    const excluded = "/ws/app/target/Generated.java";
    const meta = "/ws/.openidea/workspace.json";

    expect(matchesHierarchyScope("production", prod, wsCtx)).toBe(true);
    expect(matchesHierarchyScope("production", test, wsCtx)).toBe(false);
    expect(matchesHierarchyScope("production", excluded, wsCtx)).toBe(false);
    expect(matchesHierarchyScope("production", meta, wsCtx)).toBe(false);

    expect(matchesHierarchyScope("test", test, wsCtx)).toBe(true);
    expect(matchesHierarchyScope("test", prod, wsCtx)).toBe(false);
    expect(matchesHierarchyScope("test", meta, wsCtx)).toBe(false);

    expect(matchesHierarchyScope("project", prod, wsCtx)).toBe(true);
    expect(matchesHierarchyScope("project", test, wsCtx)).toBe(true);
    expect(matchesHierarchyScope("project", excluded, wsCtx)).toBe(false);
    expect(matchesHierarchyScope("project", meta, wsCtx)).toBe(false);
  });

  it("deduplicates custom scopes and excludes names colliding with built-in scopes", () => {
    const filtered = selectableCustomScopes([
      { name: "Production", pattern: "file:src/custom//*" },
      { name: "Tests", pattern: "file:src/custom//*" },
      { name: "API", pattern: "file:src/api//*" },
      { name: "API", pattern: "file:src/duplicate//*" },
      { name: "Project Files", pattern: "file:src//*" },
      { name: "Non-Project Files", pattern: "file:src//*" },
    ]);
    expect(filtered).toEqual([{ name: "API", pattern: "file:src/api//*" }]);
    expect(matchesHierarchyScope(customHierarchyScope("Production"), "/p/src/main/java/OrderService.java", ctx)).toBe(
      false,
    );
  });

  it("ignores corrupt or invalid persisted scopes on reload", async () => {
    localStorage.setItem(
      "openidea.hierarchy.scope.v1",
      JSON.stringify({
        "/valid": "production",
        "/custom": "custom:API",
        "/bare": "custom:",
        "/unknown": "bogus",
        "/nonString": 42,
      }),
    );
    vi.resetModules();
    const fresh = await import("./hierarchyScope");
    const freshProject = (await import("@/platform/project")).useProject;
    const custom = [{ name: "API", pattern: "file:src/api//*" }];
    try {
      freshProject.setState({ project: { root: "/valid", name: "v", isGit: false } as never, settings: {} as never });
      expect(renderHook(() => fresh.useHierarchyScope(custom)).result.current).toBe("production");
      freshProject.setState({ project: { root: "/custom", name: "c", isGit: false } as never, settings: {} as never });
      expect(renderHook(() => fresh.useHierarchyScope(custom)).result.current).toBe("custom:API");
      for (const bad of ["/bare", "/unknown", "/nonString"]) {
        freshProject.setState({ project: { root: bad, name: "b", isGit: false } as never, settings: {} as never });
        expect(renderHook(() => fresh.useHierarchyScope(custom)).result.current).toBe("all");
      }

      localStorage.setItem("openidea.hierarchy.scope.v1", "{not valid json");
      vi.resetModules();
      const corrupt = await import("./hierarchyScope");
      const corruptProject = (await import("@/platform/project")).useProject;
      corruptProject.setState({ project: { root: "/valid", name: "v", isGit: false } as never, settings: {} as never });
      expect(renderHook(() => corrupt.useHierarchyScope(custom)).result.current).toBe("all");

      localStorage.setItem("openidea.hierarchy.scope.v1", JSON.stringify(["production"]));
      vi.resetModules();
      const arrayStore = await import("./hierarchyScope");
      const arrayProject = (await import("@/platform/project")).useProject;
      arrayProject.setState({ project: { root: "0", name: "a", isGit: false } as never, settings: {} as never });
      expect(renderHook(() => arrayStore.useHierarchyScope(custom)).result.current).toBe("all");
    } finally {
      vi.resetModules();
    }
  });
});
