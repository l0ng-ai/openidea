// The .NET Project command with "Run with dotnet watch" against the real CLI (SDK 10 and 11).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dotnetCommand } from "@/features/run/dotnetTypes";
import { type Sandbox, cliSdks, sandbox } from "./cliTestkit";

vi.setConfig({ testTimeout: 240_000 });

const sdks = cliSdks();
it.runIf(sdks.length === 0)("has no SDK 10 or 11 here (CI fails on this)", () => {
  expect(process.env.CI).toBeFalsy();
});

const program = (tag: string, extra = "") =>
  `System.Console.WriteLine($"${tag} args=[{string.Join("|", args)}] env={System.Environment.GetEnvironmentVariable("DEMO")}");\nawait System.Threading.Tasks.Task.Delay(-1);\n${extra}`;

describe.each(sdks)("dotnet watch with SDK %s", (sdk) => {
  let sb: Sandbox;
  let app: string;
  let child: ChildProcess | undefined;
  let output = "";

  beforeEach(() => {
    sb = sandbox(sdk);
    app = join(sb.root, "My App");
    mkdirSync(app);
    writeFileSync(
      join(app, "App.csproj"),
      `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net${sb.major}.0</TargetFramework></PropertyGroup></Project>`,
    );
    output = "";
  });
  afterEach(() => {
    stop("SIGKILL");
    sb.dispose();
  });

  /** As the Run window does: the process leads its own group, and Stop signals the group. */
  const start = () => {
    const { command, args } = dotnetCommand({
      project: "My App/App.csproj",
      watch: "true",
      programArgs: "'two words' --project x",
    });
    child = spawn(command, args, {
      cwd: sb.root,
      detached: true,
      env: { ...process.env, HOME: sb.home, DOTNET_CLI_HOME: sb.home, DOTNET_CLI_UI_LANGUAGE: "en", DEMO: "profile" },
    });
    child.stdout!.on("data", (d) => (output += d));
    child.stderr!.on("data", (d) => (output += d));
  };
  const stop = (signal: NodeJS.Signals) => {
    if (!child?.pid) return;
    if (process.platform === "win32") spawnSync("taskkill", ["/t", "/f", "/pid", String(child.pid)]);
    else {
      try {
        process.kill(-child.pid, signal);
      } catch {
        // Already gone.
      }
    }
  };
  const seen = (text: string) => vi.waitFor(() => expect(output).toContain(text), { timeout: 120_000, interval: 250 });
  const groupGone = () =>
    vi.waitFor(() => expect(() => process.kill(-child!.pid!, 0)).toThrow(), { timeout: 30_000, interval: 250 });

  it("restarts after an edit hot reload can't apply, without asking, and stops as one tree", async () => {
    writeFileSync(join(app, "Program.cs"), program("first"));
    start();
    await seen("first args=[two words|--project|x] env=profile");
    // The app can print before the file watcher is up; an edit made then is missed.
    await seen("Waiting for changes");
    // Adding a type next to an edit of the top-level statements needs a restart.
    writeFileSync(join(app, "Program.cs"), program("second", "class Added {}\n"));
    await seen("second args=[two words|--project|x] env=profile");
    expect(child!.exitCode).toBeNull();
    stop("SIGINT");
    if (process.platform !== "win32") await groupGone();
  });

  it("keeps watching a project that fails to build and starts it once fixed", async () => {
    writeFileSync(join(app, "Program.cs"), "nope\n");
    start();
    await seen("error CS");
    // The file watcher is up only once the failed build is reported.
    await seen("Fix the error to continue");
    expect(child!.exitCode).toBeNull();
    writeFileSync(join(app, "Program.cs"), program("fixed"));
    await seen("fixed args=");
  });
});
