import { describe, expect, it, vi } from "vitest";

vi.mock("@/platform/projectRoots", () => ({
  currentRoots: () => [
    { path: "lib", kind: "source", detectedFrom: null },
    { path: "test", kind: "test", detectedFrom: null },
    { path: "spec", kind: "test", detectedFrom: null },
    { path: "", kind: "source", detectedFrom: null },
  ],
}));

import { formatArgs } from "@/platform/commandLine";
import type { RunConfig } from "@/platform/ipc";
import { produceContext, produceDirectory, produceFile, type ToolEnv } from "./producers";

const env: ToolEnv = {
  tool: (n) => (n === "ruby" ? { path: "/bin/ruby", version: null } : null),
  compileDir: "/tmp/openidea-run",
};
const input = (path: string) => ({ path, root: "/work/app", configs: [], content: undefined, line: undefined });

describe("Ruby file run", () => {
  it("puts Sources roots on the load path", () => {
    const p = produceContext(input("/work/app/test/integration/a_test.rb"), env);
    expect(p?.config?.args).toEqual(["-Ilib", "test/integration/a_test.rb"]);
    expect(p?.config?.debugAdapter).toBe("rdbg");
  });

  it("adds none for files outside the project", () => {
    const p = produceContext(input("/elsewhere/a.rb"), env);
    expect(p?.config?.args).toEqual(["a.rb"]);
  });
});

describe("Ruby directory run", () => {
  const cfg = (over: Partial<RunConfig> & { id: string; kind: string }): RunConfig => ({
    name: over.id,
    command: "bundle",
    args: [],
    cwd: null,
    env: {},
    detected: true,
    isTest: true,
    debugAdapter: null,
    ...over,
  });
  const dir = (path: string, configs: RunConfig[]) =>
    produceDirectory({ path: `/work/app/${path}`, root: "/work/app", configs });

  it("RSpec on a nested folder", () => {
    const p = dir("spec/models/user", [cfg({ id: "rspec", kind: "rspec", args: ["exec", "rspec"] })]);
    expect(p?.config?.args).toEqual(["exec", "rspec", "spec/models/user"]);
    expect(p?.name).toBe("Tests in 'user'");
  });

  it("rake test with a TEST glob", () => {
    const p = dir("test/unit", [cfg({ id: "rake:test", kind: "rake", args: ["exec", "rake", "test"] })]);
    expect(p?.config?.args).toEqual(["exec", "rake", "test", "TEST=test/unit/**/*_test.rb,test/unit/**/test_*.rb"]);
  });

  it("the Minitest runner with Sources roots and the folder", () => {
    const base = cfg({ id: "minitest", kind: "ruby", args: ["exec", "ruby", "-Itest", "-e", "SCRIPT", "test"] });
    const p = dir("test/unit", [base]);
    expect(p?.config?.args).toEqual(["exec", "ruby", "-Itest", "-Ilib", "-e", "SCRIPT", "test/unit"]);
  });

  it("the test root itself", () => {
    const p = dir("test", [cfg({ id: "rspec", kind: "rspec", args: ["exec", "rspec"] })]);
    expect(p?.config?.args).toEqual(["exec", "rspec", "test"]);
  });

  it("nothing for non-test folders or projects without a Ruby runner", () => {
    expect(dir("lib/unit", [cfg({ id: "rspec", kind: "rspec" })])).toBeNull();
    expect(dir("other/unit", [cfg({ id: "rspec", kind: "rspec" })])).toBeNull();
    expect(dir("test/unit", [])).toBeNull();
  });
});

describe("Ruby test files", () => {
  const rake = {
    id: "rake:test",
    name: "rake test",
    kind: "rake",
    command: "bundle",
    args: ["exec", "rake", "test"],
    cwd: null,
    env: {},
    detected: true,
    isTest: true,
    debugAdapter: null,
  } as RunConfig;
  const minitest = {
    ...rake,
    id: "minitest",
    name: "minitest",
    kind: "ruby",
    command: "ruby",
    args: ["-Ilib", "-Itest", "-e", "RUNNER", "test"],
  } as RunConfig;
  const file = (path: string, configs: RunConfig[]) =>
    produceFile({ path: `/work/app/${path}`, root: "/work/app", configs, content: "" }, env);

  it("test_*.rb is a test file: rake test with TEST=<file>, reported per test", () => {
    const p = file("test/unit/test_decide.rb", [rake]);
    expect(p?.config).toMatchObject({ isTest: true, args: ["exec", "rake", "test", "TEST=test/unit/test_decide.rb"] });
  });

  it("without a rake test task the detected Minitest runner loads the file", () => {
    const p = file("test/unit/test_decide.rb", [minitest]);
    expect(p?.config).toMatchObject({
      isTest: true,
      kind: "ruby",
      args: ["-Ilib", "-Itest", "-e", "RUNNER", "test/unit/test_decide.rb"],
    });
  });

  it("other scripts stay plain runs", () => {
    expect(file("lib/tool.rb", [rake])?.config?.isTest).toBe(false);
  });
});

describe("a saved RSpec configuration with a target", () => {
  const args = ["exec", "rspec", "--format", "documentation", "spec/models", "-t", "focus", "--fail-fast"];
  const saved = {
    id: "models",
    name: "Models",
    kind: "rspec",
    command: "bundle",
    args: [...args],
    params: {
      command: "",
      bundler: "true",
      options: "--format documentation",
      target: "spec/models -t focus --fail-fast",
    },
    cwd: null,
    env: { RAILS_ENV: "test" },
    detected: false,
    isTest: true,
    debugAdapter: null,
  } as RunConfig;
  const options = ["--format", "documentation", "-t", "focus", "--fail-fast"];
  const at = (path: string) => ({ path: `/work/app/${path}`, root: "/work/app", configs: [saved], content: "" });

  it("runs just the spec file, keeping the launcher and options", () => {
    expect(produceFile(at("spec/requests/orders_spec.rb"), env)?.config).toMatchObject({
      command: "bundle",
      args: ["exec", "rspec", ...options, "spec/requests/orders_spec.rb"],
      env: { RAILS_ENV: "test" },
      params: { ...saved.params, options: formatArgs(options), target: "spec/requests/orders_spec.rb" },
    });
  });

  it("runs just the folder", () => {
    expect(produceDirectory(at("spec/requests"))?.config).toMatchObject({
      args: ["exec", "rspec", ...options, "spec/requests"],
      params: { ...saved.params, options: formatArgs(options), target: "spec/requests" },
    });
  });

  it("replaces several targets and leaves the saved configuration unchanged", () => {
    const two = {
      ...saved,
      args: ["exec", "rspec", "spec/models", "spec/lib/a_spec.rb:12", "--seed", "42"],
      params: undefined,
    };
    const p = produceFile({ ...at("spec/b_spec.rb"), configs: [two] }, env);
    expect(p?.config?.args).toEqual(["exec", "rspec", "--seed", "42", "spec/b_spec.rb"]);
    expect(two.args).toEqual(["exec", "rspec", "spec/models", "spec/lib/a_spec.rb:12", "--seed", "42"]);
    expect(saved.args).toEqual(args);
  });

  it("drops the targets after --", () => {
    const dashed = { ...saved, args: ["exec", "rspec", "--fail-fast", "--", "spec/models"], params: undefined };
    const p = produceFile({ ...at("spec/b_spec.rb"), configs: [dashed] }, env);
    expect(p?.config?.args).toEqual(["exec", "rspec", "--fail-fast", "spec/b_spec.rb"]);
  });

  it("takes the target from the form, even a bare folder name after a flag", () => {
    const form = {
      ...saved,
      args: ["exec", "rspec", "--fail-fast", "integration"],
      params: { command: "", bundler: "true", options: "--fail-fast", target: "integration" },
    };
    const p = produceFile({ ...at("spec/b_spec.rb"), configs: [form] }, env);
    expect(p?.config?.args).toEqual(["exec", "rspec", "--fail-fast", "spec/b_spec.rb"]);
    expect(p?.config?.params).toEqual({ ...form.params, target: "spec/b_spec.rb" });
  });

  it("replaces the target of a form with its own launcher", () => {
    const spring = {
      ...saved,
      command: "spring",
      args: ["exec", "rspec", "spec/models"],
      params: { command: "spring", bundler: "true", options: "", target: "spec/models" },
    };
    const p = produceFile({ ...at("spec/b_spec.rb"), configs: [spring] }, env);
    expect(p?.config).toMatchObject({ command: "spring", args: ["exec", "rspec", "spec/b_spec.rb"] });
    expect(p?.config?.params?.target).toBe("spec/b_spec.rb");
  });

  it("reads the arguments when the form's fields are empty", () => {
    const draft = { ...saved, args: ["exec", "rspec", "spec/models"], params: {} };
    const p = produceFile({ ...at("spec/b_spec.rb"), configs: [draft] }, env);
    expect(p?.config?.args).toEqual(["exec", "rspec", "spec/b_spec.rb"]);
    expect(p?.config?.params).toEqual({ command: "", bundler: "true", options: "", target: "spec/b_spec.rb" });
  });

  it("runs the folder it starts in as .", () => {
    const inSpec = { ...saved, cwd: "spec" };
    expect(produceDirectory({ ...at("spec"), configs: [inSpec] })?.config).toMatchObject({
      args: ["exec", "rspec", ...options, "."],
      params: { target: "." },
    });
  });

  it("drops a spec path typed into the options and keeps the fields of a form without a target", () => {
    const args = ["exec", "rspec", "--fail-fast", "spec/models"];
    const expected = { command: "", bundler: "true", options: "--fail-fast", target: "spec/b_spec.rb" };
    const forms: Record<string, string>[] = [
      { command: "", bundler: "true", options: "--fail-fast spec/models", target: "" },
      { bundler: "true", options: "--fail-fast spec/models" },
    ];
    for (const params of forms) {
      const p = produceFile({ ...at("spec/b_spec.rb"), configs: [{ ...saved, args, params }] }, env);
      expect(p?.config?.args).toEqual(["exec", "rspec", "--fail-fast", "spec/b_spec.rb"]);
      expect(p?.config?.params).toEqual(expected);
    }
  });

  it("appends to a launcher it can't read, as before", () => {
    const spring = { ...saved, command: "spring", args: ["rspec", "spec/models"], params: undefined };
    const p = produceFile({ ...at("spec/b_spec.rb"), configs: [spring] }, env);
    expect(p?.config?.args).toEqual(["rspec", "spec/models", "spec/b_spec.rb"]);
  });
});
