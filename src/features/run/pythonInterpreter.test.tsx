import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const ipc = vi.hoisted(() => ({
  detect: vi.fn(),
  probe: vi.fn(),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      sdkDetect: (kind: string) => Promise.resolve({ status: "ok", data: ipc.detect(kind) }),
      sdkPythonInterpreter: (path: string) => Promise.resolve({ status: "ok", data: ipc.probe(path) }),
    },
  };
});

import type { RunConfig } from "@/platform/ipc";
import { formatBinding } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import { ConfigForm } from "./ConfigForm";
import {
  chooseInterpreter,
  CUSTOM_INTERPRETER,
  doctestType,
  interpreterChoice,
  interpreterOptions,
  pythonType,
  unittestType,
} from "./pythonTypes";
import { formParams, newConfigOfType, withParams } from "./types";

const VENV = "/work/app/.venv/bin/python";
const PYPY = "/opt/pypy/bin/pypy3";
const sdk = (path: string, name: string) => ({ path, name, version: null, source: "venv", home: null, extra: null });

afterEach(() => {
  cleanup();
  useProject.setState({ project: null, settings: null } as never);
  ipc.detect.mockReset();
  ipc.probe.mockReset();
});

describe("Python run configuration", () => {
  it("opens configurations made before the dropdown with the choice their command means", () => {
    expect(interpreterChoice({ command: "python3" })).toBe("");
    expect(interpreterChoice({ command: "python.exe" })).toBe("");
    expect(interpreterChoice({})).toBe("");
    expect(interpreterChoice({ command: VENV })).toBe(VENV);
    expect(interpreterChoice({ command: "C:\\envs\\app\\Scripts\\python.exe" })).toBe(
      "C:\\envs\\app\\Scripts\\python.exe",
    );
    // A runner, a relative path or another executable keeps its command.
    expect(interpreterChoice({ command: "uv" })).toBe(CUSTOM_INTERPRETER);
    expect(interpreterChoice({ command: ".venv/bin/python" })).toBe(CUSTOM_INTERPRETER);
    expect(interpreterChoice({ command: "/usr/local/bin/uv" })).toBe(CUSTOM_INTERPRETER);
  });

  it("stores the chosen interpreter's path as the command, so the command line is the same as typing it", () => {
    const python = pythonType;
    const before = { mode: "script", script: "main.py", runnerArgs: "-u", command: "uv" };
    const picked = chooseInterpreter(PYPY, before);
    expect(picked).toEqual({ ...before, interpreter: PYPY, command: PYPY });
    // Not named `python…`: the recorded choice keeps it selected.
    expect(interpreterChoice(picked)).toBe(PYPY);
    expect(python.commandLine(picked)).toEqual({ command: PYPY, args: ["-u", "main.py"] });

    const custom = chooseInterpreter(CUSTOM_INTERPRETER, picked);
    expect(interpreterChoice(custom)).toBe(CUSTOM_INTERPRETER);
    // Typing an interpreter's path as the custom command keeps the Custom command choice.
    expect(interpreterChoice({ ...custom, command: VENV })).toBe(CUSTOM_INTERPRETER);

    const fallback = chooseInterpreter("", { ...custom, command: "uv" });
    expect(fallback).not.toHaveProperty("interpreter");
    expect(interpreterChoice(fallback)).toBe("");
    expect(python.commandLine(fallback)?.command).toMatch(/^python3?$/);
  });

  it("leaves the command line of an existing configuration unchanged", () => {
    const python = pythonType;
    for (const command of ["python", "python3", ".venv/bin/python", VENV, "uv"]) {
      const config: RunConfig = { ...newConfigOfType(python, []), command, args: ["main.py"], params: undefined };
      const params = formParams(config, python)!;
      expect(python.commandLine(params)).toEqual({ command, args: ["main.py"] });
    }
  });

  it("expands each Python argument onto its own line and saves a single command line", () => {
    ipc.detect.mockReturnValue([]);
    const base = newConfigOfType(pythonType, []);
    const config = withParams(base, { ...base.params, script: "main.py", args: "-d OLD" });
    const onChange = vi.fn<(config: RunConfig) => void>();
    const form = (value: RunConfig) => (
      <ConfigForm config={value} all={[value]} type={pythonType} errors={{}} onChange={onChange} modifyRequest={0} />
    );
    const { rerender } = render(form(config));
    const inline = () => screen.getByRole("textbox", { name: "Arguments" });
    const expandButton = () => screen.getByRole("button", { name: `Expand (${formatBinding("Shift+Enter")})` });
    const expand = () => fireEvent.click(expandButton());
    const dialog = () => within(screen.getByRole("dialog", { name: "Arguments" }));
    const editor = () => dialog().getByRole("textbox", { name: "Arguments" });

    expand();
    expect(editor()).toHaveValue("-d\nOLD");
    const args = '-c "my  config.conf" -d demo';
    fireEvent.change(editor(), { target: { value: '\n  -c "my  config.conf"\n\n  -d   demo\t\n' } });
    fireEvent.click(dialog().getByRole("button", { name: "OK" }));
    const saved = onChange.mock.lastCall![0];
    expect(saved.args).toEqual(["main.py", "-c", "my  config.conf", "-d", "demo"]);
    expect(saved.params?.args).toBe(args);
    rerender(form(saved));
    expect(inline()).toHaveValue(args);

    fireEvent.change(inline(), { target: { value: `${args} --port 8000 empty\\ value ''` } });
    const appended = onChange.mock.lastCall![0];
    expect(appended.args).toEqual([...saved.args, "--port", "8000", "empty value", ""]);
    rerender(form(appended));
    expand();
    expect(editor()).toHaveValue(`-c\n"my  config.conf"\n-d\ndemo\n--port\n8000\nempty\\ value\n''`);
    fireEvent.change(editor(), { target: { value: "-d discarded" } });
    fireEvent.click(dialog().getByRole("button", { name: "Cancel" }));
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("lists detected interpreters, minus removed ones, and marks a chosen one that is gone", async () => {
    useProject.setState({ settings: { languages: { python: { hiddenInterpreters: ["/usr/bin/python3"] } } } } as never);
    ipc.detect.mockReturnValue([sdk(VENV, "Python 3.12 (app)"), sdk("/usr/bin/python3", "Python 3.9")]);
    ipc.probe.mockImplementation((path: string) => (path === PYPY ? sdk(PYPY, "PyPy 3.10") : null));
    expect(await interpreterOptions("")).toEqual([{ value: VENV, label: "Python 3.12 (app)", detail: VENV }]);
    expect((await interpreterOptions(PYPY)).at(-1)).toEqual({ value: PYPY, label: "PyPy 3.10", detail: PYPY });
    expect((await interpreterOptions("/gone/bin/python")).at(-1)).toMatchObject({
      value: "/gone/bin/python",
      label: "/gone/bin/python (not found)",
    });
  });

  it("offers no local interpreter when the project interpreter is a run target's", async () => {
    useProject.setState({ settings: { languages: { python: { interpreter: "target:docker-app" } } } } as never);
    ipc.detect.mockReturnValue([sdk(VENV, "Python 3.12 (app)")]);
    expect(await interpreterOptions(VENV)).toEqual([]);
  });

  it("shows the Command field only for Custom command", async () => {
    ipc.detect.mockReturnValue([sdk(VENV, "Python 3.12 (app)")]);
    const type = pythonType;
    const base = newConfigOfType(type, []);
    const config = withParams(base, { ...base.params, script: "main.py", command: "uv", runnerArgs: "run python" });
    const changed = vi.fn();
    render(<ConfigForm config={config} all={[config]} type={type} errors={{}} onChange={changed} modifyRequest={0} />);
    expect(screen.getByRole("button", { name: "Interpreter" })).toHaveTextContent("Custom command");
    expect(screen.getByRole("textbox", { name: "Command" })).toHaveValue("uv");

    fireEvent.click(screen.getByRole("button", { name: "Interpreter" }));
    fireEvent.click(await screen.findByRole("option", { name: /Python 3\.12 \(app\)/ }));
    const next = changed.mock.lastCall![0] as RunConfig;
    expect(next).toMatchObject({ command: VENV, args: ["run", "python", "main.py"] });
    cleanup();

    render(<ConfigForm config={next} all={[next]} type={type} errors={{}} onChange={changed} modifyRequest={0} />);
    // Named once the detected interpreters are in.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Interpreter" })).toHaveTextContent("Python 3.12 (app)"),
    );
    expect(screen.queryByRole("textbox", { name: "Command" })).toBeNull();
  });

  it("loads the interpreter list once and only probes a chosen interpreter detection doesn't list", async () => {
    ipc.detect.mockReturnValue([sdk(VENV, "Python 3.12 (app)")]);
    ipc.probe.mockImplementation((path: string) => (path === PYPY ? sdk(PYPY, "PyPy 3.10") : null));
    const type = pythonType;
    const base = newConfigOfType(type, []);
    let config = withParams(base, { ...base.params, script: "main.py" }, type);
    const onChange = vi.fn((next: RunConfig) => {
      config = next;
    });
    const form = (value: RunConfig) => (
      <ConfigForm config={value} all={[value]} type={type} errors={{}} onChange={onChange} modifyRequest={0} />
    );
    const { rerender } = render(form(config));
    await waitFor(() => expect(ipc.detect).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Interpreter" }));
    fireEvent.click(await screen.findByRole("option", { name: /Python 3\.12 \(app\)/ }));
    rerender(form(config));
    // Selecting a detected interpreter neither re-detects nor probes.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Interpreter" })).toHaveTextContent("Python 3.12 (app)"),
    );
    expect(ipc.detect).toHaveBeenCalledTimes(1);
    expect(ipc.probe).not.toHaveBeenCalled();

    // A chosen interpreter the detection doesn't list is probed without detecting again.
    config = withParams(config, { ...config.params, interpreter: PYPY, command: PYPY }, type);
    rerender(form(config));
    await waitFor(() => expect(screen.getByRole("button", { name: "Interpreter" })).toHaveTextContent("PyPy 3.10"));
    expect(ipc.detect).toHaveBeenCalledTimes(1);
    expect(ipc.probe).toHaveBeenCalledTimes(1);
    expect(ipc.probe).toHaveBeenCalledWith(PYPY);

    // A missing interpreter is marked as not found.
    config = withParams(
      config,
      { ...config.params, interpreter: "/gone/bin/python", command: "/gone/bin/python" },
      type,
    );
    rerender(form(config));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Interpreter" })).toHaveTextContent("/gone/bin/python (not found)"),
    );
    expect(ipc.detect).toHaveBeenCalledTimes(1);
    expect(ipc.probe).toHaveBeenCalledTimes(2);
  });

  it("refreshes the interpreter list when the project settings change", async () => {
    useProject.setState({ settings: { languages: { python: { hiddenInterpreters: ["/usr/bin/python3"] } } } } as never);
    ipc.detect.mockReturnValue([sdk(VENV, "Python 3.12 (app)"), sdk("/usr/bin/python3", "Python 3.9")]);
    const type = pythonType;
    const config = newConfigOfType(type, []);
    render(<ConfigForm config={config} all={[config]} type={type} errors={{}} onChange={vi.fn()} modifyRequest={0} />);
    await waitFor(() => expect(ipc.detect).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Interpreter" }));
    expect(await screen.findByRole("option", { name: /Python 3\.12 \(app\)/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Python 3\.9/ })).toBeNull();

    useProject.setState({ settings: { languages: { python: { hiddenInterpreters: [] } } } } as never);
    await waitFor(() => expect(ipc.detect).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("option", { name: /Python 3\.9/ })).toBeInTheDocument();
  });

  it("shares one detection across dialog mounts until the project or settings change", async () => {
    ipc.detect.mockReturnValue([sdk(VENV, "Python 3.12 (app)")]);
    const type = pythonType;
    const config = newConfigOfType(type, []);
    const form = () => (
      <ConfigForm config={config} all={[config]} type={type} errors={{}} onChange={vi.fn()} modifyRequest={0} />
    );
    const first = render(form());
    await waitFor(() => expect(ipc.detect).toHaveBeenCalledTimes(1));
    first.unmount();

    // A second dialog mount reuses the list instead of detecting again.
    const second = render(form());
    await waitFor(() => expect(screen.getByRole("button", { name: "Interpreter" })).toBeInTheDocument());
    expect(ipc.detect).toHaveBeenCalledTimes(1);
    second.unmount();
    // Direct calls share the same cached detection too.
    expect(await interpreterOptions("")).toEqual([{ value: VENV, label: "Python 3.12 (app)", detail: VENV }]);
    expect(await interpreterOptions("")).toEqual([{ value: VENV, label: "Python 3.12 (app)", detail: VENV }]);
    expect(ipc.detect).toHaveBeenCalledTimes(1);

    // Switching projects or editing settings drops the cached list.
    useProject.setState({ project: { root: "/work/other" } as never });
    expect(await interpreterOptions("")).toEqual([{ value: VENV, label: "Python 3.12 (app)", detail: VENV }]);
    expect(ipc.detect).toHaveBeenCalledTimes(2);

    useProject.setState({ settings: { languages: { python: { hiddenInterpreters: [VENV] } } } as never });
    expect(await interpreterOptions("")).toEqual([]);
    expect(ipc.detect).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["unittest", unittestType, "tests.test_a"],
    ["doctest", doctestType, "calc.py"],
  ] as const)("%s has the Interpreter dropdown and round-trips stored commands", async (_, type, target) => {
    expect(type.fields.map((f) => f.key)).toEqual(["target", "options", "interpreter", "command", "runnerArgs"]);
    const command = type.fields.find((f) => f.key === "command")!;
    expect(command.visible?.({ command: "uv" })).toBe(true);
    expect(command.visible?.({ command: "python3" })).toBe(false);

    const base = newConfigOfType(type, []);
    expect(interpreterChoice(base.params!)).toBe("");
    const line = type.commandLine({ ...base.params, command: VENV, target })!;
    const saved = { ...base, command: line.command, args: line.args, params: undefined };
    const params = formParams(saved, type)!;
    expect(params).toMatchObject({ command: VENV, target });
    expect(interpreterChoice(params)).toBe(VENV);
    expect(withParams(saved, params, type)).toMatchObject({ command: VENV, args: line.args });
    expect(type.commandLine(params)).toEqual(line);

    ipc.detect.mockReturnValue([sdk(VENV, "Python 3.12 (app)"), sdk(PYPY, "PyPy 3.10")]);
    const changed = vi.fn();
    const config = withParams(saved, params, type);
    render(<ConfigForm config={config} all={[config]} type={type} errors={{}} onChange={changed} modifyRequest={0} />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Interpreter" })).toHaveTextContent("Python 3.12 (app)"),
    );
    expect(screen.queryByRole("textbox", { name: "Command" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Interpreter" }));
    fireEvent.click(await screen.findByRole("option", { name: /PyPy 3\.10/ }));
    const next = changed.mock.lastCall![0] as RunConfig;
    expect(next).toMatchObject({ command: PYPY, args: line.args });
    expect(next.params).toMatchObject({ command: PYPY, interpreter: PYPY, target });
    cleanup();

    // A stored plain `python3` opens as Project default and keeps its command unchanged.
    const plainLine = type.commandLine({ ...base.params, target })!;
    const plain = { ...base, command: plainLine.command, args: plainLine.args, params: undefined };
    const plainParams = formParams(plain, type)!;
    expect(interpreterChoice(plainParams)).toBe("");
    expect(withParams(plain, plainParams, type)).toMatchObject({ command: plainLine.command, args: plainLine.args });
    // Custom command shows the raw Command field.
    const custom = withParams(
      plain,
      { ...plainParams, interpreter: CUSTOM_INTERPRETER, command: "uv", runnerArgs: "run python" },
      type,
    );
    expect(interpreterChoice(custom.params!)).toBe(CUSTOM_INTERPRETER);
    expect(type.commandLine(custom.params!)).toEqual({
      command: "uv",
      args: ["run", "python", "-m", type.id, target],
    });
  });
});
