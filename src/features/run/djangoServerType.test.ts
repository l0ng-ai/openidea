import { describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { djangoServerType } from "./djangoServerType";
import { systemPython } from "./pythonTypes";
import { formParams, missingParams, newConfigOfType, withParams } from "./types";

const cfg = (command: string, args: string[], extra: Partial<RunConfig> = {}): RunConfig => ({
  id: "django",
  name: "django",
  kind: "django",
  command,
  args,
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
  ...extra,
});

describe("Django server configurations", () => {
  it("runs manage.py runserver with the defaults", () => {
    const config = newConfigOfType(djangoServerType, []);
    expect(config).toMatchObject({
      kind: "django",
      command: systemPython(),
      args: ["manage.py", "runserver", "127.0.0.1:8000"],
      debugAdapter: "debugpy",
    });
    expect(missingParams(config, djangoServerType)).toEqual({});
  });

  it("passes the runner arguments, manage script, address and options in order", () => {
    const config = withParams(
      newConfigOfType(djangoServerType, []),
      {
        command: "uv",
        runnerArgs: "run python",
        manage: "src/manage.py",
        host: "0.0.0.0",
        port: "9000",
        options: "--noreload --settings x.dev",
      },
      djangoServerType,
    );
    expect(config.command).toBe("uv");
    expect(config.args).toEqual([
      "run",
      "python",
      "src/manage.py",
      "runserver",
      "0.0.0.0:9000",
      "--noreload",
      "--settings",
      "x.dev",
    ]);
  });

  it("writes no address when host and port are empty, host:8000 for only a host, and the port alone", () => {
    expect(djangoServerType.commandLine({ command: "python3", host: " ", port: " " })).toEqual({
      command: "python3",
      args: ["manage.py", "runserver"],
    });
    expect(djangoServerType.commandLine({ command: "python3", host: "0.0.0.0", port: "" })).toEqual({
      command: "python3",
      args: ["manage.py", "runserver", "0.0.0.0:8000"],
    });
    expect(djangoServerType.commandLine({ command: "python3", host: "", port: "9000" })).toEqual({
      command: "python3",
      args: ["manage.py", "runserver", "9000"],
    });
    expect(djangoServerType.commandLine({ command: " ", host: " 127.0.0.1 ", port: " 8000 " })).toEqual({
      command: systemPython(),
      args: ["manage.py", "runserver", "127.0.0.1:8000"],
    });
  });

  it("round-trips commandLine / paramsFrom", () => {
    const cases: Array<{ command: string; args: string[]; params: Record<string, string> }> = [
      {
        command: "python3",
        args: ["manage.py", "runserver"],
        params: { command: "python3", runnerArgs: "", manage: "manage.py", host: "", port: "", options: "" },
      },
      {
        command: "python3",
        args: ["manage.py", "runserver", "127.0.0.1:8000"],
        params: {
          command: "python3",
          runnerArgs: "",
          manage: "manage.py",
          host: "127.0.0.1",
          port: "8000",
          options: "",
        },
      },
      {
        command: "python3",
        args: ["manage.py", "runserver", "0.0.0.0:8000", "--noreload"],
        params: {
          command: "python3",
          runnerArgs: "",
          manage: "manage.py",
          host: "0.0.0.0",
          port: "8000",
          options: "--noreload",
        },
      },
      {
        command: "python3",
        args: ["manage.py", "runserver", "8001"],
        params: { command: "python3", runnerArgs: "", manage: "manage.py", host: "", port: "8001", options: "" },
      },
      {
        command: "python3",
        args: ["src/manage.py", "runserver", "127.0.0.1:9000", "--settings", "x.dev"],
        params: {
          command: "python3",
          runnerArgs: "",
          manage: "src/manage.py",
          host: "127.0.0.1",
          port: "9000",
          options: "--settings x.dev",
        },
      },
      {
        command: "uv",
        args: ["run", "python", "manage.py", "runserver"],
        params: { command: "uv", runnerArgs: "run python", manage: "manage.py", host: "", port: "", options: "" },
      },
      {
        command: "python3",
        args: ["manage.py", "runserver", "[::1]:8000"],
        params: {
          command: "python3",
          runnerArgs: "",
          manage: "manage.py",
          host: "[::1]",
          port: "8000",
          options: "",
        },
      },
    ];
    for (const { command, args, params } of cases) {
      const c = cfg(command, args);
      expect(djangoServerType.paramsFrom!(c)).toEqual(params);
      expect(djangoServerType.commandLine(params)).toEqual({ command, args });
      expect(formParams(c, djangoServerType)).toEqual(params);
      expect(withParams(c, params, djangoServerType)).toMatchObject({ command, args });
    }
  });

  it("stays a plain command without manage.py runserver or a valid address", () => {
    expect(djangoServerType.paramsFrom!(cfg("python3", ["manage.py", "test"]))).toBeNull();
    expect(djangoServerType.paramsFrom!(cfg("python3", ["manage.py", "check"]))).toBeNull();
    expect(djangoServerType.paramsFrom!(cfg("python3", ["runserver", "manage.py"]))).toBeNull();
    expect(djangoServerType.paramsFrom!(cfg("python3", ["manage.py", "runserver", "localhost"]))).toBeNull();
    expect(djangoServerType.paramsFrom!(cfg("python3", ["manage.py", "runserver", "host:port"]))).toBeNull();
    expect(djangoServerType.paramsFrom!(cfg("python3", ["manage.py", "runserver", ":8000"]))).toBeNull();
    expect(
      djangoServerType.paramsFrom!(cfg("python3", ["manage.py", "runserver", "127.0.0.1:8000"], { kind: "python" })),
    ).toBeNull();
  });
});
