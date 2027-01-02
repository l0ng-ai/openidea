import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { PluginInfo } from "@/bindings";
import { registerAction } from "@/platform/actions";
import { buildNodeMenuItems, buildNodesArg, type BuildNodeContext } from "@/workbench/contributions";
import { ContributedToolbar } from "@/workbench/ContributedToolbar";
import { defineBuiltinUiPoints } from "../points";
import { clearUiContributions, syncUiContributions } from "../projection";
import { usePlugins } from "../store";

let undefinePoints: () => void = () => {};
const offs: (() => void)[] = [];

beforeEach(() => {
  undefinePoints = defineBuiltinUiPoints();
});
afterEach(() => {
  clearUiContributions();
  undefinePoints();
  usePlugins.setState({ plugins: [] });
  offs.splice(0).forEach((off) => off());
});

const project: BuildNodeContext = {
  tool: "gradle",
  kind: "project",
  name: "app",
  projectDir: "/work/app",
  projectFile: "/work/app/build.gradle.kts",
  projectPath: ":app",
};
const task: BuildNodeContext = { ...project, kind: "task", name: "build" };

function contribute(...menus: { menu: string; command: string; when?: string; submenu?: string }[]) {
  syncUiContributions(
    menus.map((decl) => ({ pluginId: "checks", point: "menus", key: `${decl.menu}/${decl.command}`, decl })),
    [{ id: "checks", name: "Checks", status: "active", enabled: true, icon: null } as PluginInfo],
  );
}

it("adds entries to the tool window they name, for the nodes their when accepts", () => {
  offs.push(registerAction({ id: "plugin.checks.check", title: "Check", run: () => {} }));
  contribute(
    { menu: "gradle.context", command: "check", when: "buildNodeKind == 'project' && buildProjectPath == ':app'" },
    { menu: "maven.context", command: "check", when: "buildSelectionCount == 1", submenu: "Checks" },
    { menu: "gradle.context", command: "gone" },
  );
  expect(buildNodeMenuItems("gradle", [project])).toEqual([
    { kind: "action", action: "plugin.checks.check", arg: buildNodesArg([project]) },
  ]);
  expect(JSON.parse(buildNodesArg([project]))).toEqual({ nodes: [project] });
  // It has to hold for each selected node.
  expect(buildNodeMenuItems("gradle", [project, task])).toEqual([]);
  expect(buildNodeMenuItems("maven", [{ ...project, tool: "maven" }])).toHaveLength(1);
  expect(buildNodeMenuItems("maven", [project, task])).toEqual([]);
});

it("shows a toolbar button that runs the command with the selected nodes", async () => {
  const run = vi.fn();
  offs.push(registerAction({ id: "plugin.checks.check", title: "Check", run: ({ arg }) => run(arg) }));
  act(() => contribute({ menu: "gradle.toolbar", command: "check" }));
  render(<ContributedToolbar slot="gradle.toolbar" defaultArg={buildNodesArg([task])} />);
  fireEvent.click(screen.getByRole("button", { name: "Check" }));
  await vi.waitFor(() => expect(run).toHaveBeenCalledWith(buildNodesArg([task])));
});
