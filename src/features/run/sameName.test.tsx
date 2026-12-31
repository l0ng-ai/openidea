import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useContextMenuStore } from "@/ui";
import { useDebugRunSessions } from "@/workbench/contributions";
import { ConfigChooserOverlay } from "./ConfigChooser";
import { activate } from "./index";
import { RunTabs } from "./RunView";
import { RunWidget } from "./RunWidget";
import { resetRuns, useRun, type RunSession } from "./store";

const app = (id: string, module: string | null, over: Partial<RunConfig> = {}): RunConfig => ({
  id,
  name: "PetClinicApplication",
  kind: "spring-boot",
  command: "java",
  args: [],
  cwd: null,
  env: {},
  module,
  detected: true,
  isTest: false,
  debugAdapter: null,
  ...over,
});
const web = app("web", "petclinic");
const rest = app("rest", "petclinic-rest");
const session = (c: RunConfig): RunSession => ({
  id: `session:${c.id}`,
  config: c,
  runId: 1,
  status: "running",
  exitCode: null,
  startedAt: 1,
  endedAt: null,
  stdinClosed: false,
});

let dispose: () => void;
beforeEach(() => {
  useProject.setState({ project: null });
  resetRuns();
  useDebugRunSessions.setState({ sessions: [], serviceSessions: [] });
  setContext("projectOpen", true);
  dispose = activate();
});
afterEach(() => {
  cleanup();
  useContextMenuStore.setState({ menu: null });
  dispose();
});

function show(...configs: RunConfig[]) {
  useRun.setState({
    configs,
    loaded: true,
    selectedId: configs[0]!.id,
    sessions: configs.map(session),
    chooserOpen: true,
  });
  render(
    <>
      <RunWidget />
      <RunTabs />
      <ConfigChooserOverlay />
    </>,
  );
}
const tabs = () => screen.getAllByRole("tab").map((t) => t.textContent);
const widget = () => document.querySelector("[data-run-chooser] [data-toolbar-label]")!.textContent;
const options = () =>
  [...document.querySelectorAll("[role=option] [class*=chooserName][title]")].map((o) => o.textContent).sort();
async function stopItems() {
  await executeAction("run.stop", "widget");
  await vi.waitFor(() => expect(useContextMenuStore.getState().menu).toBeTruthy());
  return useContextMenuStore.getState().menu!.items.flatMap((i) => ("run" in i && i.icon === "run" ? [i] : []));
}

it("names the module of same-named configurations wherever they are listed", async () => {
  show(web, rest);
  const labels = ["PetClinicApplication (petclinic)", "PetClinicApplication (petclinic-rest)"];
  expect(tabs()).toEqual(labels);
  expect(options()).toEqual(labels);
  expect(widget()).toBe(labels[0]);
  expect((await stopItems()).map((i) => i.label)).toEqual(labels);
});

it("stops the session of the chosen row", async () => {
  show(web, rest);
  const row = (await stopItems()).find((i) => i.label === "PetClinicApplication (petclinic-rest)");
  act(() => row!.run!());
  expect(useRun.getState().sessions.map((s) => [s.id, !!s.stopped])).toEqual([
    ["session:web", false],
    ["session:rest", true],
  ]);
});

it("shows a name used once as it is", async () => {
  const other = app("other", "orders", { name: "OrdersApplication" });
  show(other, web);
  const names = ["OrdersApplication", "PetClinicApplication"];
  expect(tabs()).toEqual(names);
  expect(options()).toEqual(names);
  expect(widget()).toBe(names[0]);
  expect((await stopItems()).map((i) => i.label)).toEqual(names);
});

it("tells configurations of different types apart, and leaves one without a module as it is", () => {
  show(web, app("main", "petclinic-rest", { kind: "application" }), app("bare", null, { cwd: "/abs/petclinic" }));
  expect(tabs()).toEqual([
    "PetClinicApplication (petclinic)",
    "PetClinicApplication (petclinic-rest)",
    "PetClinicApplication",
  ]);
});

it("follows a rename", () => {
  show(web, rest);
  act(() => useRun.setState({ configs: [web, { ...rest, name: "Rest" }] }));
  expect(widget()).toBe("PetClinicApplication");
  expect(options()).toEqual(["PetClinicApplication", "Rest"]);
  // The session keeps the name it was launched with, which `web` still has.
  expect(tabs()).toEqual(["PetClinicApplication", "PetClinicApplication (petclinic-rest)"]);
});
