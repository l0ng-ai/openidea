import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { EditConfigsOverlay } from "./EditConfigsDialog";
import { OPTIMISTIC, produceContext } from "./producers";
import { cacheRunTemplates, loadRunTemplates, runTemplate } from "./runTemplates";
import { resetRuns, useRun } from "./store";
import { blankTemplate, formParams, newConfigOfType, registerBuiltinTypes, typeFor, withParams } from "./types";

vi.mock("@/platform/appIcon", () => ({ useAppIcon: () => "" }));
const ipc = vi.hoisted(() => ({
  runTemplates: vi.fn(),
  runSaveTemplates: vi.fn(),
  runImportSources: vi.fn(async () => ({ status: "ok", data: [] })),
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: ipc,
}));

const cargo: RunConfig = {
  id: "cargo:test",
  name: "cargo test",
  kind: "cargo",
  command: "cargo",
  args: ["test"],
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
  debugAdapter: "codelldb",
};
const input = {
  root: "/demo",
  path: "/demo/src/lib.rs",
  content: "#[test]\nfn prints() {}",
  line: 1,
  configs: [cargo],
};
const gutter = () => produceContext(input, OPTIMISTIC)?.config?.args;

let dispose: () => void;
beforeEach(() => {
  dispose = registerBuiltinTypes();
  resetRuns();
  localStorage.clear();
  useProject.setState({ project: { root: input.root, trusted: true } as never });
  ipc.runTemplates.mockResolvedValue({ status: "ok", data: [] });
  ipc.runSaveTemplates.mockImplementation(async (templates: RunConfig[]) => {
    ipc.runTemplates.mockResolvedValue({ status: "ok", data: structuredClone(templates) });
    return { status: "ok", data: null };
  });
});
afterEach(() => {
  cleanup();
  cacheRunTemplates([]);
  localStorage.clear();
  useProject.setState({ project: null });
  dispose();
  vi.clearAllMocks();
});

it("saves global Cargo arguments separately and restores the project override for new and gutter tests", async () => {
  const open = async () => {
    useRun.setState({ configs: [], loaded: true, editorOpen: true });
    render(<EditConfigsOverlay />);
    fireEvent.click(screen.getByRole("button", { name: "Edit configuration templates…" }));
    fireEvent.click(screen.getByRole("option", { name: "Cargo" }));
    await waitFor(() => expect(ipc.runTemplates).toHaveBeenCalled());
  };
  const save = async () => {
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(useRun.getState().editorOpen).toBe(false));
    cleanup();
  };
  const global = () => screen.getByRole("textbox", { name: "Global test arguments" });
  const project = () => screen.getByRole("textbox", { name: "Test arguments" });
  await open();
  fireEvent.change(global(), { target: { value: "--nocapture" } });
  await save();
  expect(ipc.runSaveTemplates).not.toHaveBeenCalled();
  expect(gutter()).toEqual(["test", "--", "prints", "--exact", "--nocapture"]);
  await open();
  expect(global()).toHaveValue("--nocapture");
  fireEvent.change(project(), { target: { value: "--test-threads=1" } });
  await save();
  cacheRunTemplates([]);
  await loadRunTemplates();
  expect(gutter()).toEqual(["test", "--", "prints", "--exact", "--test-threads=1"]);
  expect(newConfigOfType(typeFor("cargo")!, [], runTemplate("cargo")).args).toEqual(["test", "--", "--test-threads=1"]);
  await open();
  expect(project()).toHaveValue("--test-threads=1");
  fireEvent.change(project(), { target: { value: "" } });
  await save();
  await loadRunTemplates();
  expect(gutter()).toEqual(["test", "--", "prints", "--exact", "--nocapture"]);
  expect(newConfigOfType(typeFor("cargo")!, [], runTemplate("cargo")).args).toEqual(["test", "--", "--nocapture"]);
});

it("uses a pending global default for a new Cargo configuration without committing it on Cancel", async () => {
  useRun.setState({ configs: [], loaded: true, editorOpen: true });
  render(<EditConfigsOverlay />);
  fireEvent.click(screen.getByRole("button", { name: "Edit configuration templates…" }));
  fireEvent.click(screen.getByRole("option", { name: "Cargo" }));
  fireEvent.change(screen.getByLabelText("Global test arguments"), { target: { value: "--nocapture" } });
  fireEvent.click(screen.getByRole("button", { name: "Back to configurations" }));
  fireEvent.click(screen.getByRole("button", { name: "Add New Configuration" }));
  const search = await screen.findByLabelText("Search configuration types");
  fireEvent.change(search, { target: { value: "Cargo" } });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(screen.getByLabelText("Test arguments")).toHaveValue("--nocapture");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(gutter()).toEqual(["test", "--", "prints", "--exact"]);
});

it("builds Cargo tests with one separator, preserving filters, explicit options and quoted values", () => {
  const type = typeFor("cargo");
  expect(type).toBeDefined();
  const template = withParams(blankTemplate(type!), { command: "test prints", testArgs: "-- --nocapture" });
  const config = newConfigOfType(type!, [], template);
  expect(config).toMatchObject({
    command: "cargo",
    args: ["test", "prints", "--", "--nocapture"],
    isTest: true,
    debugAdapter: "codelldb",
  });
  expect(
    withParams(config, {
      command: "test --lib -- --nocapture --skip 'two words'",
      testArgs: "--nocapture --skip other",
    }).args,
  ).toEqual(["test", "--lib", "--", "--nocapture", "--skip", "two words", "--skip", "other"]);
  expect(withParams(config, { command: "test --", testArgs: "--nocapture" }).args).toEqual([
    "test",
    "--",
    "--nocapture",
  ]);
  expect(withParams(config, { command: "test", testArgs: "  " }).args).toEqual(["test"]);
  for (const command of ["run", "build", "check", "bench"]) {
    expect(withParams(config, { command: command + " -- test", testArgs: "--nocapture" })).toMatchObject({
      args: [command, "--", "test"],
      isTest: false,
    });
  }
  const old = {
    ...cargo,
    command: "/tools/cargo.exe",
    args: ["test", "-p", "cli", "--", "prints", "--exact", "--ignored"],
  };
  expect(withParams(old, formParams(old)!)).toMatchObject(old);
  const nextest = { ...cargo, args: ["nextest", "run"] };
  expect(withParams(nextest, formParams(nextest)!)).toMatchObject(nextest);
});

it.each([false, true])("keeps the gutter filter separate from libtest option values (declared: %s)", (declared) => {
  const target = { kind: "test" as const, name: "api", packageName: "app", manifestPath: "/demo/Cargo.toml" };
  const at = (content: string, line: number) => {
    const config = produceContext(
      { ...input, path: "/demo/tests/api.rs", content, line, cargoTargets: () => (declared ? [target] : undefined) },
      OPTIMISTIC,
    )?.config;
    return config?.args.slice(config.args.indexOf("--") + 1);
  };
  cacheRunTemplates([
    { ...cargo, id: "template:cargo", params: { testArgs: "other --skip prints --nocapture --skip" } },
  ]);
  expect(at(input.content, 1)).toEqual(["prints", "--exact", "--skip", "prints", "--nocapture"]);
  const suite = "#[cfg(test)] mod nested {\n#[test]\nfn prints() {}\n}";
  expect(at(suite, 0)).toEqual(["nested::", "--skip", "prints", "--nocapture"]);
  cacheRunTemplates([{ ...cargo, id: "template:cargo", params: { testArgs: "other --exact --skip --nocapture" } }]);
  expect(at(suite, 0)).toEqual(["nested::", "--nocapture"]);
});

it.each(["--test api", "--test=api", "--tests", "--lib", "--bin demo", "--all-targets"])(
  "replaces %s with the selected integration test file without Cargo metadata",
  (selector) => {
    const head = ["+stable", "test", "-p", "demo", "--features", "logging"];
    const options = ["--skip", "slow", "--nocapture"];
    const base = { ...cargo, args: [...head, ...selector.split(" "), "--", ...options] };
    const at = (path: string) => produceContext({ ...input, path, configs: [base] }, OPTIMISTIC)?.config?.args;
    const tests = ["--", "prints", "--exact", ...options];
    expect(at("/demo/tests/other.rs")).toEqual([...head, "--test", "other", ...tests]);
    expect(at(input.path)).toEqual([...head, ...selector.split(" "), ...tests]);
  },
);

it("uses Cargo defaults for declared targets and keeps the gutter selection and existing test options", () => {
  cacheRunTemplates([
    { ...cargo, id: "template:cargo", params: { command: "test unrelated", testArgs: "--nocapture --test-threads=4" } },
  ]);
  const target = { kind: "test" as const, name: "api", packageName: "app", manifestPath: "/demo/Cargo.toml" };
  const file = { ...input, path: "/demo/tests/api.rs", cargoTargets: () => [target] };
  expect(produceContext(file, OPTIMISTIC)?.config?.args).toEqual([
    "test",
    "--package",
    "app",
    "--test",
    "api",
    "--",
    "prints",
    "--exact",
    "--nocapture",
    "--test-threads=4",
  ]);
  const base = { ...cargo, args: ["test", "-p", "app", "--", "--nocapture", "--test-threads", "1"] };
  expect(produceContext({ ...input, path: file.path, configs: [base] }, OPTIMISTIC)?.config?.args).toEqual([
    "test",
    "-p",
    "app",
    "--test",
    "api",
    "--",
    "prints",
    "--exact",
    "--nocapture",
    "--test-threads",
    "1",
  ]);
  expect(base.args).toEqual(["test", "-p", "app", "--", "--nocapture", "--test-threads", "1"]);
  const filtered = { ...cargo, args: ["test", "prints", "--", "--skip", "slow", "--exact"] };
  expect(produceContext({ ...input, configs: [filtered] }, OPTIMISTIC)?.config?.args).toEqual([
    "test",
    "prints",
    "--",
    "--skip",
    "slow",
    "--exact",
    "--nocapture",
    "--test-threads=4",
  ]);
  const scoped = { ...cargo, args: ["test", "--test", "api", "other", "--", "--skip", "slow"] };
  expect(produceContext({ ...input, path: file.path, configs: [scoped] }, OPTIMISTIC)?.config?.args).toEqual([
    "test",
    "--test",
    "api",
    "--",
    "prints",
    "--exact",
    "--skip",
    "slow",
    "--nocapture",
    "--test-threads=4",
  ]);
  const go = { ...cargo, kind: "go", command: "go", args: ["test", "./..."] };
  expect(
    produceContext(
      { ...input, path: "/demo/a_test.go", content: "package demo\nfunc TestFoo(t *testing.T) {}", configs: [go] },
      OPTIMISTIC,
    )?.config?.args,
  ).toEqual(["test", ".", "-run", "^TestFoo$"]);
  cacheRunTemplates([]);
  expect(gutter()).toEqual(["test", "--", "prints", "--exact"]);
});
