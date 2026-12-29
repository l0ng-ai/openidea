import { describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { systemPython } from "./pythonTypes";
import { sphinxType } from "./sphinxType";
import { formParams, missingParams, newConfigOfType, withParams } from "./types";

const cfg = (command: string, args: string[], extra: Partial<RunConfig> = {}): RunConfig => ({
  id: "sphinx",
  name: "sphinx",
  kind: "sphinx",
  command,
  args,
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
  ...extra,
});

describe("Sphinx configurations", () => {
  it("builds the documentation with python -m sphinx from the defaults", () => {
    const config = newConfigOfType(sphinxType, []);
    expect(config).toMatchObject({
      kind: "sphinx",
      command: systemPython(),
      args: ["-m", "sphinx", "-b", "html", "docs", "docs/_build"],
      debugAdapter: "debugpy",
    });
    expect(missingParams(config, sphinxType)).toEqual({});
  });

  it("passes the runner arguments, builder, directories and options in order", () => {
    const config = withParams(
      newConfigOfType(sphinxType, []),
      {
        command: "uv",
        runnerArgs: "run python",
        builder: "dirhtml",
        input: "source",
        output: "build/html",
        options: "-W --keep-going -n",
      },
      sphinxType,
    );
    expect(config.command).toBe("uv");
    expect(config.args).toEqual([
      "run",
      "python",
      "-m",
      "sphinx",
      "-b",
      "dirhtml",
      "source",
      "build/html",
      "-W",
      "--keep-going",
      "-n",
    ]);
  });

  it("falls back to the default builder and directories when the fields are empty", () => {
    expect(sphinxType.commandLine({ command: " ", builder: "", input: " ", output: "" })).toEqual({
      command: systemPython(),
      args: ["-m", "sphinx", "-b", "html", "docs", "docs/_build"],
    });
  });

  it("round-trips commandLine / paramsFrom", () => {
    const cases: Array<{ command: string; args: string[]; params: Record<string, string> }> = [
      {
        command: "python3",
        args: ["-m", "sphinx", "-b", "html", "docs", "docs/_build"],
        params: {
          command: "python3",
          runnerArgs: "",
          builder: "html",
          input: "docs",
          output: "docs/_build",
          options: "",
        },
      },
      {
        command: "uv",
        args: ["run", "python", "-m", "sphinx", "-b", "html", "docs", "docs/_build", "-W", "-n"],
        params: {
          command: "uv",
          runnerArgs: "run python",
          builder: "html",
          input: "docs",
          output: "docs/_build",
          options: "-W -n",
        },
      },
      {
        command: ".venv/bin/python",
        args: ["-m", "sphinx", "-b", "latexpdf", "source", "build"],
        params: {
          command: ".venv/bin/python",
          runnerArgs: "",
          builder: "latexpdf",
          input: "source",
          output: "build",
          options: "",
        },
      },
    ];
    for (const { command, args, params } of cases) {
      const c = cfg(command, args);
      expect(sphinxType.paramsFrom!(c)).toEqual(params);
      expect(sphinxType.commandLine(params)).toEqual({ command, args });
      expect(formParams(c, sphinxType)).toEqual(params);
      expect(withParams(c, params, sphinxType)).toMatchObject({ command, args });
    }
  });

  it("reads --builder, option values and options before the directories", () => {
    const c = cfg("python3", ["-m", "sphinx", "-q", "--builder=latexpdf", "-d", "_doctrees", "source", "build", "-W"]);
    expect(sphinxType.paramsFrom!(c)).toEqual({
      command: "python3",
      runnerArgs: "",
      builder: "latexpdf",
      input: "source",
      output: "build",
      options: "-q -d _doctrees -W",
    });
    const long = cfg("python3", ["-m", "sphinx", "--builder", "dirhtml", "docs", "out"]);
    expect(sphinxType.paramsFrom!(long)).toMatchObject({
      builder: "dirhtml",
      input: "docs",
      output: "out",
      options: "",
      runnerArgs: "",
    });
  });

  it("stays a plain command without two directories or the sphinx module", () => {
    expect(sphinxType.paramsFrom!(cfg("python3", ["-m", "sphinx", "docs"]))).toBeNull();
    expect(sphinxType.paramsFrom!(cfg("python3", ["-m", "sphinx", "-b", "html", "docs"]))).toBeNull();
    expect(sphinxType.paramsFrom!(cfg("python3", ["-m", "sphinx", "-b"]))).toBeNull();
    expect(sphinxType.paramsFrom!(cfg("python3", ["-m", "flask", "run"]))).toBeNull();
    expect(sphinxType.paramsFrom!(cfg("python3", ["-m", "sphinx", "docs", "out"], { kind: "python" }))).toBeNull();
  });
});
