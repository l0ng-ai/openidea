import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type MockInstance } from "vitest";
import { getAction, registerAction } from "@/platform/actions";
import {
  provideToolWindowService,
  useContributions,
  menuGroupItems,
  type ToolWindowService,
} from "@/workbench/contributions";
import { PROJECT_TYPES } from "@/ui/projectType";
import { activate } from "./index";
import * as store from "./store";

let dispose: () => void;

beforeEach(() => {
  dispose = activate();
});

afterEach(() => {
  dispose();
});

describe("standalone .NET tool window removal", () => {
  it("registers no .NET tool window (no C# stripe button)", () => {
    expect(useContributions.getState().toolWindows.has("dotnet")).toBe(false);
  });

  it("registers no command that opens it", () => {
    expect(getAction("dotnet.show")).toBeUndefined();
  });

  it("keeps the workbench entry points for .NET operations", () => {
    for (const id of [
      "dotnet.reload",
      "dotnet.build",
      "dotnet.restore",
      "dotnet.clean",
      "dotnet.packages",
      "dotnet.search",
      "dotnet.packageChange",
      "dotnet.discover",
      "dotnet.test",
      "dotnet.installTrx",
    ]) {
      expect(getAction(id), id).toBeDefined();
    }
  });

  it("registers the NuGet tool window on the bottom stripe, listed only on use", () => {
    const nuget = useContributions.getState().toolWindows.get("nuget");
    expect(nuget, "nuget").toBeDefined();
    expect(nuget!.anchor).toBe("bottom");
    expect(nuget!.stripe).toBe("onUse");
  });

  it("dotnet.packages opens the NuGet window", async () => {
    const show = vi.fn();
    provideToolWindowService({ show } as unknown as ToolWindowService);
    const list = vi.spyOn(store, "listPackages").mockReturnValue(undefined);
    await getAction("dotnet.packages")!.run({ ctx: {} });
    expect(show).toHaveBeenCalledWith("nuget", true);
    expect(list).toHaveBeenCalled();
  });

  describe("Manage NuGet Packages (#10983)", () => {
    let show: Mock;
    let select: MockInstance<typeof store.selectDotnet>;
    let list: MockInstance<typeof store.listPackages>;
    const manage = (arg: string) => getAction("dotnet.managePackages")!.run({ ctx: {}, arg });

    beforeEach(() => {
      show = vi.fn();
      provideToolWindowService({ show } as unknown as ToolWindowService);
      store.useDotnet.setState({ selected: "/repo/Lib/Lib.csproj" });
      select = vi.spyOn(store, "selectDotnet").mockImplementation(async (path) => {
        store.useDotnet.setState({ selected: path });
      });
      list = vi.spyOn(store, "listPackages").mockReturnValue(undefined);
    });
    afterEach(() => {
      vi.restoreAllMocks();
      store.resetDotnet();
    });

    it("opens the NuGet window on the node's project, even when another one was selected, and lists its packages", async () => {
      await manage("/repo/App/App.csproj");
      expect(show).toHaveBeenCalledWith("nuget", true);
      expect(select).toHaveBeenCalledWith("/repo/App/App.csproj");
      expect(store.useDotnet.getState().selected).toBe("/repo/App/App.csproj");
      expect(list).toHaveBeenCalledTimes(1);
    });

    it("keeps an already selected project (and its configuration) and refreshes its packages", async () => {
      await manage("/repo/Lib/Lib.csproj");
      expect(select).not.toHaveBeenCalled();
      expect(list).toHaveBeenCalledTimes(1);
    });

    it("lists nothing when the selection failed or moved to another project meanwhile", async () => {
      select.mockResolvedValue(undefined);
      await manage("/repo/App/App.csproj");
      expect(show).toHaveBeenCalledWith("nuget", true);
      expect(list).not.toHaveBeenCalled();
    });

    it("waits for the window's first scan and doesn't abort a running .NET operation", async () => {
      const scan = vi.spyOn(store, "ensureDotnetModel").mockResolvedValue();
      store.useDotnet.setState({ busy: true });
      await manage("/repo/App/App.csproj");
      expect(scan).toHaveBeenCalled();
      expect(show).toHaveBeenCalledWith("nuget", true);
      expect(select).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
    });

    it("only opens the window for a solution", async () => {
      await manage("/repo/App.sln");
      expect(show).toHaveBeenCalledWith("nuget", true);
      expect(select).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
    });

    it("is in Find Action", () => {
      expect(getAction("dotnet.managePackages")).toMatchObject({ title: "Manage NuGet Packages", category: "Build" });
      expect(getAction("dotnet.managePackages")!.hidden).toBeFalsy();
    });
  });

  it("offers Build / Clean for a solution or project file in the Project view context menu (Restore is the shared install item)", () => {
    const actions = (path: string) =>
      menuGroupItems("projectView", { paths: [path], dirs: [false] }).map((i) =>
        i.kind === "action" ? `${i.action} ${String(i.arg)}` : i.kind,
      );
    expect(actions("/repo/src/App/App.csproj")).toEqual([
      "dotnet.build /repo/src/App/App.csproj",
      "dotnet.clean /repo/src/App/App.csproj",
      "dotnet.format /repo/src/App/App.csproj",
      "dotnet.formatVerify /repo/src/App/App.csproj",
      "dotnet.managePackages /repo/src/App/App.csproj",
      "dotnet.publish /repo/src/App/App.csproj",
      // The Entity Framework Core submenu (#8814).
      undefined,
      "dotnet.userSecrets /repo/src/App/App.csproj",
      "separator",
      "dotnet.project.editFile /repo/src/App/App.csproj",
      "dotnet.project.addReference [object Object]",
      "separator",
    ]);
    expect(actions("/repo/Demo.sln")).toEqual([
      "dotnet.build /repo/Demo.sln",
      "dotnet.clean /repo/Demo.sln",
      "dotnet.format /repo/Demo.sln",
      "dotnet.formatVerify /repo/Demo.sln",
      "separator",
      "dotnet.solution.newProject [object Object]",
      "dotnet.solution.addProject [object Object]",
      "dotnet.solution.newFolder [object Object]",
      "separator",
    ]);
    expect(actions("/repo/Demo.slnx")).toContain("dotnet.format /repo/Demo.slnx");
    expect(actions("/repo/App.vbproj")).toContain("dotnet.formatVerify /repo/App.vbproj");
    // `dotnet format` has no F# support.
    expect(actions("/repo/App.fsproj").filter((a) => a?.startsWith("dotnet.format"))).toEqual([]);
    expect(actions("/repo/src/App/Program.cs")).toEqual([]);
  });

  it("runs dotnet format through the Build window's action, with and without verifying", async () => {
    const runs: unknown[] = [];
    const off = registerAction({ id: "build.dotnetFormat", title: "x", run: ({ arg }) => void runs.push(arg) });
    try {
      await getAction("dotnet.format")!.run({ ctx: {}, arg: "/repo/Demo.sln" });
      await getAction("dotnet.formatVerify")!.run({ ctx: {}, arg: "/repo/App.csproj" });
      await getAction("dotnet.format")!.run({ ctx: {}, arg: "/repo/App.fsproj" });
      expect(runs).toEqual([
        { file: "/repo/Demo.sln", verify: false },
        { file: "/repo/App.csproj", verify: true },
      ]);
    } finally {
      off();
    }
    // Both are in Find Action.
    expect(getAction("dotnet.format")).toMatchObject({ title: "Run dotnet format" });
    expect(getAction("dotnet.format")!.hidden).toBeFalsy();
    expect(getAction("dotnet.formatVerify")!.hidden).toBeFalsy();
  });

  it("keeps .NET solutions and projects visible in the Project tool window's file tree", () => {
    expect(PROJECT_TYPES.dotnet.markers.some((m) => m instanceof RegExp && m.test("App.csproj"))).toBe(true);
    expect(PROJECT_TYPES.dotnet.markers.some((m) => m instanceof RegExp && m.test("App.sln"))).toBe(true);
  });
});
