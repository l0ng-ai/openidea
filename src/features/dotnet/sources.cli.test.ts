// @vitest-environment node
/** Package sources against the real `dotnet` CLI (SDK 10 and 11) and a local folder feed. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as platform from "@/platform/dotnet";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { cliSdks, type Sandbox, sandbox } from "./cliTestkit";
import {
  changeSource,
  configChoices,
  loadSources,
  parseConfigPaths,
  parseSources,
  resetSources,
  useSources,
} from "./sources";
import { resetDotnet, useDotnet } from "./store";

// Each test packs or restores with the real CLI, slower on a loaded machine.
vi.setConfig({ testTimeout: 120_000 });

const sdks = cliSdks();
it.runIf(sdks.length === 0)("has no SDK 10 or 11 here (CI fails on this)", () => {
  expect(process.env.CI).toBeFalsy();
});

describe.each(sdks)("package sources with SDK %s", (sdk) => {
  let sb: Sandbox;
  let app: string;
  beforeEach(() => {
    sb = sandbox(sdk);
    app = join(sb.root, "app");
    mkdirSync(app);
    writeFileSync(
      join(app, "App.csproj"),
      `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net${sb.major}.0</TargetFramework></PropertyGroup></Project>`,
    );
  });
  afterEach(() => {
    sb.dispose();
    resetSources();
    resetDotnet();
    vi.restoreAllMocks();
  });

  const list = (cwd = app) => parseSources(sb.ok(["nuget", "list", "source", "--format", "detailed"], cwd));
  const paths = (cwd = app) => parseConfigPaths(sb.ok(["nuget", "config", "paths"], cwd));

  it("lists a disabled source, a local folder and masks nothing it was never given (<clear /> in the workspace file)", () => {
    mkdirSync(join(sb.root, "feed"), { recursive: true });
    writeFileSync(
      join(sb.root, "NuGet.Config"),
      `<configuration><packageSources><clear /><add key="local" value="./feed" /><add key="priv" value="https://example.invalid/v3/index.json" /></packageSources>` +
        `<disabledPackageSources><add key="priv" value="true" /></disabledPackageSources>` +
        `<packageSourceCredentials><priv><add key="Username" value="bob" /><add key="ClearTextPassword" value="s3cret-pw" /></priv></packageSourceCredentials></configuration>`,
    );
    const sources = list();
    expect(sources.map((s) => [s.name, s.enabled])).toEqual([
      ["local", true],
      ["priv", false],
    ]);
    expect(JSON.stringify(sources)).not.toContain("s3cret-pw");
    expect(paths().some((p) => p.endsWith("NuGet.Config") && p.includes("ws"))).toBe(true);
  });

  it("merges levels: a nearer file adds to the user-wide one and the workspace file is the default target", () => {
    writeFileSync(
      join(sb.root, "NuGet.Config"),
      `<configuration><packageSources><add key="ws" value="./feed" /></packageSources></configuration>`,
    );
    // The user-wide file is created by the CLI on first use; add a user source through it.
    sb.ok(["nuget", "add", "source", "https://user.example.invalid/i.json", "-n", "user-feed"], app);
    const names = list().map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(["ws", "user-feed"]));
    const choices = configChoices(paths(), sb.root);
    expect(choices[0]).toMatchObject({ scope: "workspace", exists: true });
    expect(choices.at(-1)!.scope).toBe("user");
    expect(choices.at(-1)!.path.startsWith(sb.home)).toBe(true);
  });

  it("creates the workspace file when none exists and adds, disables, enables and removes through the store", async () => {
    const empty = sandbox(sdk);
    try {
      const proj = join(empty.root, "p");
      mkdirSync(proj);
      writeFileSync(join(proj, "P.csproj"), "<Project />");
      mkdirSync(join(empty.root, "feed"));
      vi.spyOn(platform, "dotnet").mockImplementation(async (args, cwd) => empty.ok(args, cwd));
      vi.spyOn(commands, "fsCreateFileBytes").mockImplementation(async (path, b64) => {
        writeFileSync(path, Buffer.from(b64, "base64"));
        return { status: "ok", data: null };
      });
      useProject.setState({ project: { root: empty.root } as never });
      useDotnet.setState({
        selected: join(proj, "P.csproj"),
        model: { projects: [{ path: join(proj, "P.csproj") } as never], solutions: [] },
      });
      await loadSources();
      expect(useSources.getState().error).toBe("");
      const target = join(empty.root, "NuGet.Config").replace(/\\/g, "/");
      expect(useSources.getState().target).toBe(target);
      expect(existsSync(target)).toBe(false);

      await changeSource("add", "local", join(empty.root, "feed"));
      expect(useSources.getState().error).toBe("");
      expect(readFileSync(target, "utf8")).toContain('key="local"');
      expect(useSources.getState().sources.find((s) => s.name === "local")?.enabled).toBe(true);

      await changeSource("disable", "local");
      expect(useSources.getState().sources.find((s) => s.name === "local")?.enabled).toBe(false);
      await changeSource("enable", "local");
      expect(useSources.getState().sources.find((s) => s.name === "local")?.enabled).toBe(true);
      await changeSource("remove", "local");
      expect(useSources.getState().sources.some((s) => s.name === "local")).toBe(false);
      // The created file carries no <clear />: the user-wide nuget.org source stays in effect.
      expect(useSources.getState().sources.map((s) => s.name)).toContain("nuget.org");
    } finally {
      empty.dispose();
    }
  });

  it("blocks edits to a source absent from the selected config and keeps the list", async () => {
    vi.spyOn(platform, "dotnet").mockImplementation(async (args, cwd) => sb.ok(args, cwd));
    useProject.setState({ project: { root: sb.root } as never });
    useDotnet.setState({
      selected: join(app, "App.csproj"),
      model: { projects: [{ path: join(app, "App.csproj") } as never], solutions: [] },
    });
    await loadSources();
    const before = useSources.getState().sources;
    await changeSource("remove", "no-such-source");
    expect(useSources.getState().error).toContain("Choose the NuGet.Config file that defines this source");
    expect(useSources.getState().sources).toEqual(before);
    expect(useSources.getState().busy).toBe(false);
  });

  it("search and install keep using the effective sources (a local feed packed here)", () => {
    const feed = join(sb.root, "feed");
    sb.pack(feed, "Demo.Pkg", ["1.0.0", "2.0.0-beta.1"]);
    writeFileSync(
      join(sb.root, "NuGet.Config"),
      `<configuration><packageSources><clear /><add key="local" value="./feed" /></packageSources></configuration>`,
    );
    expect(sb.ok(["package", "search", "Demo.Pkg", "--format", "json"], app)).toContain("Demo.Pkg");
    sb.ok(["add", join(app, "App.csproj"), "package", "Demo.Pkg", "--version", "1.0.0"], app);
    expect(readFileSync(join(app, "App.csproj"), "utf8")).toContain("Demo.Pkg");
  }, 240_000);

  it("fails with the CLI's message when the SDK is missing or the file is malformed", () => {
    const bad = join(sb.root, "bad");
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, "NuGet.Config"), "<configuration><packageSources>");
    const r = sb.run(["nuget", "list", "source", "--format", "detailed"], bad);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/NuGet\.Config|XML|configuration/i);
  });
});
