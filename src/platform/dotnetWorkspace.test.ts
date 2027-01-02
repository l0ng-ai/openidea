import { describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  start: vi.fn(),
  listeners: new Set<(e: { run: number; code: number | null }) => void>(),
  dirs: new Map<string, Array<{ name: string; path: string; kind: string; excluded?: boolean }>>(),
  files: new Map<string, string>(),
  finder: true,
  requests: 0,
}));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage = (_chunk: unknown) => {};
  },
}));
vi.mock("./ipc", () => ({
  commands: {
    runStart: host.start,
    runStop: vi.fn(async () => {}),
    fsReadDir: async (dir: string) => {
      host.requests++;
      return host.dirs.get(dir) ?? [];
    },
    fsFindByExtension: async (root: string, extensions: string[], skip: string[]) => {
      host.requests++;
      const found: string[] = [];
      const queue = [root];
      while (queue.length)
        for (const entry of host.dirs.get(queue.shift()!) ?? [])
          if (entry.kind === "dir") {
            if (!skip.includes(entry.name)) queue.push(entry.path);
          } else if (extensions.some((e) => entry.name.endsWith(`.${e}`))) found.push(entry.path);
      return found;
    },
    cancelRequest: async () => {},
    fsReadText: async (path: string) => {
      const text = host.files.get(path);
      if (text === undefined) throw new Error(`no ${path}`);
      return text;
    },
  },
  call: <T>(promise: Promise<T>) => promise,
  nextRequestId: () => 1,
  ideEventsReady: () => Promise.resolve(),
  onIdeEvent: (_kind: string, fn: (e: { run: number; code: number | null }) => void) => {
    host.listeners.add(fn);
    return () => host.listeners.delete(fn);
  },
}));
vi.mock("./hostCommands", () => ({ hostSupports: () => host.finder }));
vi.mock("./project", () => ({
  dirname: (p: string) => p.slice(0, p.lastIndexOf("/")),
  useProject: { getState: () => ({ project: null }) },
}));
import { dotnetWorkspace, evaluateProject } from "./dotnet";

const file = (path: string) => ({ name: path.slice(path.lastIndexOf("/") + 1), path, kind: "file" });
const dir = (path: string) => ({ name: path.slice(path.lastIndexOf("/") + 1), path, kind: "dir" });

describe(".NET workspace scan", () => {
  it.each([
    ["in one request", true, 1],
    ["folder by folder on an earlier server", false, 3],
  ])("finds the projects %s", async (_name, finder, requests) => {
    host.finder = finder;
    host.requests = 0;
    host.dirs.clear();
    host.dirs.set("/repo", [dir("/repo/b"), dir("/repo/bin"), file("/repo/App.csproj")]);
    host.dirs.set("/repo/b", [dir("/repo/b/c"), file("/repo/b/B.fsproj"), file("/repo/b/notes.txt")]);
    host.dirs.set("/repo/b/c", [file("/repo/b/c/C.vbproj")]);
    host.dirs.set("/repo/bin", [file("/repo/bin/Out.csproj")]);
    host.start.mockReset().mockRejectedValue(new Error("evaluated"));
    try {
      const { errors } = await dotnetWorkspace("/repo");
      expect(errors?.map((e) => e.split(":")[0])).toEqual([
        "/repo/App.csproj",
        "/repo/b/B.fsproj",
        "/repo/b/c/C.vbproj",
      ]);
      expect(host.requests).toBe(requests);
    } finally {
      host.finder = true;
    }
  });

  it("keeps a solution's .esproj in the solution but evaluates only .NET language projects (#9255)", async () => {
    host.dirs.clear();
    host.files.clear();
    host.dirs.set("/repo", [file("/repo/aspnuxt.slnx"), dir("/repo/client"), dir("/repo/server")]);
    host.dirs.set("/repo/client", [file("/repo/client/client.esproj")]);
    host.dirs.set("/repo/server", [file("/repo/server/server.csproj")]);
    host.files.set(
      "/repo/aspnuxt.slnx",
      '<Solution><Project Path="client/client.esproj" /><Project Path="server/server.csproj" /></Solution>',
    );
    const evaluated: string[] = [];
    host.start.mockReset();
    host.start.mockImplementation(async (config: { args: string[] }) => {
      evaluated.push(config.args[1]!);
      throw new Error("evaluated");
    });
    const model = await dotnetWorkspace("/repo");
    expect(model.solutions).toEqual([
      { path: "/repo/aspnuxt.slnx", projects: ["/repo/client/client.esproj", "/repo/server/server.csproj"] },
    ]);
    expect(evaluated).toEqual(["/repo/server/server.csproj"]);
    expect((model.errors ?? []).map((e) => e.split(":")[0])).toEqual(["/repo/server/server.csproj"]);
  });

  it("skips a native solution with no .NET language project (CMake's VS generator, #13292)", async () => {
    host.dirs.clear();
    host.files.clear();
    host.dirs.set("/repo", [file("/repo/Native.sln"), dir("/repo/Native")]);
    host.dirs.set("/repo/Native", [file("/repo/Native/ALL_BUILD.vcxproj")]);
    host.files.set(
      "/repo/Native.sln",
      [
        `Project("{8BC9CEB8-8B4A-11D0-8D11-00A0C91BC942}") = "ALL_BUILD", "Native/ALL_BUILD.vcxproj", "{1}"`,
        "EndProject",
      ].join("\n"),
    );
    host.start.mockReset();
    host.start.mockImplementation(async () => {
      throw new Error("nothing should be evaluated");
    });
    const model = await dotnetWorkspace("/repo");
    expect(model.solutions).toEqual([]);
    expect(model.projects).toEqual([]);
  });

  it("keeps a solution without projects and one of other MSBuild projects", async () => {
    host.dirs.clear();
    host.files.clear();
    host.dirs.set("/repo", [file("/repo/Empty.sln"), file("/repo/Db.slnx")]);
    host.files.set("/repo/Empty.sln", "Microsoft Visual Studio Solution File, Format Version 12.00\n");
    host.files.set("/repo/Db.slnx", '<Solution><Project Path="Db/Db.sqlproj" /></Solution>');
    const model = await dotnetWorkspace("/repo");
    expect(model.solutions.map((s) => s.path)).toEqual(["/repo/Empty.sln", "/repo/Db.slnx"]);
  });

  it("hands over the solutions first, then evaluates projects side by side in discovery order", async () => {
    const names = ["A", "B", "C", "D", "E", "F"];
    host.dirs.set("/repo", [file("/repo/App.sln"), ...names.map((n) => dir(`/repo/${n}`))]);
    for (const n of names) host.dirs.set(`/repo/${n}`, [file(`/repo/${n}/${n}.csproj`)]);
    // The solution lists A–E; F is found only as a reference of A.
    host.files.set(
      "/repo/App.sln",
      names
        .slice(0, 5)
        .map(
          (n) => `Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "${n}", "${n}/${n}.csproj", "{${n}}"\nEndProject`,
        )
        .join("\n"),
    );
    let running = 0;
    let peak = 0;
    let solutionsSeen = false;
    let run = 0;
    host.start.mockImplementation(async (config: { args: string[] }, channel: { onmessage: (c: unknown) => void }) => {
      expect(solutionsSeen).toBe(true);
      const id = ++run;
      const path = config.args[1]!;
      const name = path.slice(path.lastIndexOf("/") + 1, -".csproj".length);
      running++;
      peak = Math.max(peak, running);
      setTimeout(() => {
        running--;
        const references = name === "A" ? [{ Identity: "../F/F.csproj" }] : [];
        channel.onmessage({
          kind: "stdout",
          text: JSON.stringify({
            Properties: { MSBuildProjectName: name, TargetFramework: "net9.0" },
            Items: { ProjectReference: references },
          }),
        });
        channel.onmessage({ kind: "system", text: "\nProcess finished with exit code 0\n" });
        host.listeners.forEach((fn) => fn({ run: id, code: 0 }));
      }, 10);
      return { id };
    });
    const model = await dotnetWorkspace("/repo", undefined, (solutions) => {
      solutionsSeen = true;
      expect(solutions.map((s) => s.projects.length)).toEqual([5]);
    });
    expect(peak).toBe(4);
    expect(model.projects.map((p) => p.name)).toEqual(["A", "B", "C", "D", "E", "F"]);
    expect(model.errors).toEqual([]);
  });

  /** A host whose evaluation of `<name>.csproj` takes `ms[name]` (10 by default) and references `refs[name]`. */
  const evaluations = (refs: Record<string, string[]>, ms: Record<string, number> = {}) => {
    const running = new Set<string>();
    const started: string[] = [];
    /** The most late (not in the solution) projects evaluated at once. */
    const late = { peak: 0 };
    let run = 0;
    host.start.mockReset();
    host.start.mockImplementation(async (config: { args: string[] }, channel: { onmessage: (c: unknown) => void }) => {
      const id = ++run;
      const path = config.args[1]!;
      const name = path.slice(path.lastIndexOf("/") + 1, -".csproj".length);
      started.push(name);
      running.add(name);
      late.peak = Math.max(late.peak, [...running].filter((n) => !"AB".includes(n)).length);
      setTimeout(() => {
        running.delete(name);
        channel.onmessage({
          kind: "stdout",
          text: JSON.stringify({
            Properties: { MSBuildProjectName: name, TargetFramework: "net9.0" },
            Items: { ProjectReference: (refs[name] ?? []).map((r) => ({ Identity: `../${r}/${r}.csproj` })) },
          }),
        });
        channel.onmessage({ kind: "system", text: "\nProcess finished with exit code 0\n" });
        host.listeners.forEach((fn) => fn({ run: id, code: 0 }));
      }, ms[name] ?? 10);
      return { id };
    });
    return { started, late };
  };
  /** A solution of `listed`; the projects only referenced are not in the scanned folders. */
  const solution = (listed: string[]) => {
    host.dirs.clear();
    host.files.clear();
    host.dirs.set("/repo", [file("/repo/App.sln"), ...listed.map((n) => dir(`/repo/${n}`))]);
    for (const n of listed) host.dirs.set(`/repo/${n}`, [file(`/repo/${n}/${n}.csproj`)]);
    host.files.set(
      "/repo/App.sln",
      listed
        .map(
          (n) => `Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "${n}", "${n}/${n}.csproj", "{${n}}"\nEndProject`,
        )
        .join("\n"),
    );
  };

  it("evaluates references found late side by side while other evaluations run", async () => {
    // The solution lists A and B (slow); A → F and X, F → G and Y, G → H: each found only once its referrer is done.
    solution(["A", "B"]);
    const { late } = evaluations({ A: ["F", "X"], F: ["G", "Y"], G: ["H"] }, { B: 100 });
    const model = await dotnetWorkspace("/repo");
    expect(late.peak).toBeGreaterThan(1);
    expect(model.projects.map((p) => p.name)).toEqual(["A", "B", "F", "X", "G", "Y", "H"]);
    expect(model.errors).toEqual([]);
  });

  it("rejects on abort and starts no more evaluations", async () => {
    const names = ["A", "B", "C", "D", "E", "F"];
    solution(names);
    const { started } = evaluations({}, Object.fromEntries(names.map((n) => [n, 30])));
    const abort = new AbortController();
    const scan = dotnetWorkspace("/repo", abort.signal);
    setTimeout(() => abort.abort(new Error("aborted")), 10);
    await expect(scan).rejects.toThrow("aborted");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(started).toEqual(["A", "B", "C", "D"]);
  });
});

it("evaluates the first named framework of a list that starts with a separator", async () => {
  const asked: string[] = [];
  host.start.mockImplementation(async (config: { args: string[] }, channel: { onmessage: (c: unknown) => void }) => {
    const run = asked.length + 1;
    const framework = config.args.find((a) => a.startsWith("-p:TargetFramework="))?.split("=")[1] ?? "";
    asked.push(framework);
    // Without the fix this never ends.
    if (run > 3) throw new Error("evaluated again and again");
    const Properties = { MSBuildProjectName: "App", TargetFramework: framework, TargetFrameworks: ";net8.0;net9.0" };
    setTimeout(() => {
      channel.onmessage({ kind: "stdout", text: JSON.stringify({ Properties, Items: {} }) });
      host.listeners.forEach((fn) => fn({ run, code: 0 }));
    });
    return { id: run };
  });
  const project = await evaluateProject("/repo/App.csproj");
  expect(asked).toEqual(["", "net8.0"]);
  expect(project.frameworks).toEqual(["net8.0", "net9.0"]);
});
