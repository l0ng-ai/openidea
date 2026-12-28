import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { clearRequiresPythonCache, requiredMinor, requiresPythonMinor } from "./pyproject";

const files = vi.hoisted(() => ({ readFileLines: vi.fn() }));
vi.mock("../../files", async (orig) => ({ ...(await orig<typeof import("../../files")>()), ...files }));

const workspace = (projects: string[]) => ({ root: projects[0]!, workspace: { version: 1, name: "ws", projects } });
const pyproject = (version: string) => [`requires-python = ">=${version}"`];

beforeEach(() => {
  vi.clearAllMocks();
  clearRequiresPythonCache();
  useProject.setState({ project: null });
});

afterEach(() => {
  useProject.setState({ project: null });
});

describe("requiresPythonMinor", () => {
  it("reads the pyproject.toml of the workspace member containing the file", async () => {
    useProject.setState({ project: workspace(["/ws", "/ws/app", "/ws/lib"]) } as never);
    files.readFileLines.mockImplementation(async (path: string) => {
      if (path === "/ws/pyproject.toml") return pyproject("3.8");
      if (path === "/ws/app/pyproject.toml") return pyproject("3.10");
      if (path === "/ws/lib/pyproject.toml") return pyproject("3.12");
      return null;
    });
    expect(await requiresPythonMinor("/ws/app/pkg/m.py")).toBe(10);
    expect(await requiresPythonMinor("/ws/lib/m.py")).toBe(12);
    expect(files.readFileLines).toHaveBeenCalledWith("/ws/app/pyproject.toml");
    expect(files.readFileLines).toHaveBeenCalledWith("/ws/lib/pyproject.toml");
    expect(files.readFileLines).not.toHaveBeenCalledWith("/ws/pyproject.toml");
  });

  it("uses the project root in a single-project window", async () => {
    useProject.setState({ project: { root: "/p" } } as never);
    files.readFileLines.mockResolvedValue(pyproject("3.10"));
    expect(await requiresPythonMinor("/p/src/m.py")).toBe(10);
    expect(files.readFileLines).toHaveBeenCalledWith("/p/pyproject.toml");
  });

  it("caches reads per member root and forgets them when the project changes", async () => {
    useProject.setState({ project: workspace(["/ws", "/ws/app", "/ws/lib"]) } as never);
    files.readFileLines.mockImplementation(async (path: string) =>
      path === "/ws/app/pyproject.toml" ? pyproject("3.10") : null,
    );
    expect(await requiresPythonMinor("/ws/app/a.py")).toBe(10);
    expect(await requiresPythonMinor("/ws/app/b.py")).toBe(10);
    expect(files.readFileLines).toHaveBeenCalledTimes(1);
    expect(await requiresPythonMinor("/ws/lib/a.py")).toBe(0);
    expect(files.readFileLines).toHaveBeenCalledTimes(2);

    clearRequiresPythonCache();
    expect(await requiresPythonMinor("/ws/app/a.py")).toBe(10);
    expect(files.readFileLines).toHaveBeenCalledTimes(3);

    useProject.setState({ project: workspace(["/ws", "/ws/app"]) } as never);
    expect(await requiresPythonMinor("/ws/app/a.py")).toBe(10);
    expect(files.readFileLines).toHaveBeenCalledTimes(4);
  });

  it("returns 0 without reading when there is no project or no member contains the file", async () => {
    expect(await requiresPythonMinor("/p/m.py")).toBe(0);
    useProject.setState({ project: workspace(["/ws/app"]) } as never);
    expect(await requiresPythonMinor("/other/m.py")).toBe(0);
    expect(await requiresPythonMinor(undefined)).toBe(0);
    expect(await requiresPythonMinor("relative/m.py")).toBe(0);
    expect(files.readFileLines).not.toHaveBeenCalled();
  });
});

describe("requiredMinor", () => {
  const poetry = (spec: string) => ["[tool.poetry.dependencies]", `python = "${spec}"`];

  it("prefers requires-python over Poetry's python constraint", () => {
    expect(requiredMinor(['requires-python = ">=3.10"', ...poetry("^3.9")])).toBe(10);
    expect(requiredMinor([...poetry("^3.9"), 'requires-python = ">=3.10"'])).toBe(10);
  });

  it("reads Poetry's python constraint when requires-python is absent", () => {
    expect(requiredMinor(poetry("^3.11"))).toBe(11);
    expect(requiredMinor(poetry("~3.10"))).toBe(10);
    expect(requiredMinor(poetry(">=3.9,<3.12"))).toBe(9);
    expect(requiredMinor(poetry("^3.11 || ^3.12"))).toBe(11);
    expect(requiredMinor(poetry("*"))).toBe(0);
  });

  it("ignores python outside the tool.poetry.dependencies table", () => {
    expect(requiredMinor(["[tool.other]", 'python = "^3.8"'])).toBe(0);
    expect(requiredMinor(["[tool.poetry.dependencies]", "[[tool.poetry.source]]", 'python = "^3.8"'])).toBe(0);
  });

  it("does not fall back to Poetry when requires-python sets no 3.x bound", () => {
    expect(requiredMinor(['requires-python = ">=2.7"', ...poetry("^3.11")])).toBe(0);
  });
});
