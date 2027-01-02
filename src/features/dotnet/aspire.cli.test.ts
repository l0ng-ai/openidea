// An Aspire AppHost run the way the Run window runs it, against the real `dotnet` CLI: the
// dashboard URL is read from its output and answers. SDK 10; the Aspire packages and, for the
// fixture, the Aspire CLI bundle (several hundred MB) come from nuget.org, so outside CI the
// test runs only with OPENIDEA_ASPIRE=1. It uses the real HOME: the Aspire CLI checks the HTTPS
// development certificate there and may ask to trust it.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { dotnetCommand } from "@/features/run/dotnetTypes";
import { watchAspireDashboard } from "@/workbench/aspireDashboard";
import { cliSdks, sandbox } from "./cliTestkit";

const open = vi.fn();
vi.mock("@/workbench/contributions", () => ({
  notifications: () => ({ notify: (n: { actions: [{ run: () => void }] }) => n.actions[0].run() }),
}));
vi.mock("@/platform/openUrl", () => ({ openExternalUrl: (url: string) => open(url) }));

vi.setConfig({ testTimeout: 600_000 });

// Windows runners can't signal a process group, and the frontend job is Linux.
const enabled = (process.env.CI || process.env.OPENIDEA_ASPIRE) && process.platform !== "win32";

const sdk = enabled ? cliSdks([10])[0] : undefined;
it.runIf(enabled && !sdk)("has no SDK 10 here (CI fails on this)", () => {
  expect(process.env.CI).toBeFalsy();
});

describe.skipIf(!sdk)("Aspire AppHost with SDK 10", () => {
  it.each([
    // What `dotnet new aspire-apphost` generates: `dotnet run` hands it to the Aspire CLI.
    ["Aspire 17 (Aspire CLI)", {}],
    // `dotnet run` starts the AppHost itself, with its own log on the console.
    [
      "Aspire 13 (Aspire.AppHost.Sdk)",
      {
        "AppHost/AppHost.csproj": `<Project Sdk="Aspire.AppHost.Sdk/13.6.5"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>`,
        "AppHost/AppHost.cs": `var builder = Aspire.Hosting.DistributedApplication.CreateBuilder(args);\nAspire.Hosting.ProjectResourceBuilderExtensions.AddProject(builder, "api", "../Api/Api.csproj");\nusing var app = builder.Build();\nawait Microsoft.Extensions.Hosting.HostingAbstractionsHostExtensions.RunAsync(app);\n`,
      },
    ],
  ])("announces a dashboard that answers: %s", async (_, files: Record<string, string>) => {
    const home = homedir();
    const sb = sandbox(sdk!, () => ({
      HOME: home,
      DOTNET_CLI_HOME: home,
      NUGET_PACKAGES: process.env.NUGET_PACKAGES ?? join(home, ".nuget", "packages"),
    }));
    onTestFinished(() => sb.dispose());
    cpSync(resolve("fixtures/aspire-app"), sb.root, {
      recursive: true,
      filter: (path) => !/[\\/](bin|obj)$/.test(path),
    });
    for (const [path, text] of Object.entries(files)) writeFileSync(join(sb.root, path), text);
    sb.ok(["build", "AppHost/AppHost.csproj"]);

    const watch = watchAspireDashboard("aspire:test", "AppHost");
    let output = "";
    open.mockClear();
    const { command, args } = dotnetCommand({ project: "AppHost/AppHost.csproj" });
    const child = spawn(command, args, {
      cwd: sb.root,
      detached: true,
      // Every process of the run inherits the extra pipe, so it closes when the last one ends.
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        // Build servers would outlive the run and hold that pipe.
        MSBUILDDISABLENODEREUSE: "1",
        UseSharedCompilation: "false",
        // Otherwise DCP also probes Podman, whose first rootless start can hang and outlive SIGINT.
        ASPIRE_CONTAINER_RUNTIME: "docker",
        DOTNET_CLI_UI_LANGUAGE: "en",
        // The fixture's `http` profile, as the .NET Project configuration passes it on.
        DOTNET_LAUNCH_PROFILE: "http",
        ASPNETCORE_URLS: "http://localhost:15247",
        ASPNETCORE_ENVIRONMENT: "Development",
        DOTNET_ENVIRONMENT: "Development",
        ASPIRE_ALLOW_UNSECURED_TRANSPORT: "true",
        ASPIRE_DASHBOARD_OTLP_ENDPOINT_URL: "http://localhost:19131",
        ASPIRE_RESOURCE_SERVICE_ENDPOINT_URL: "http://localhost:20176",
      },
    });
    const ended = once((child.stdio[3] as Readable).resume(), "close");
    const stop = (signal: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, signal);
      } catch {
        // Already gone.
      }
    };
    // Runs before the sandbox is deleted. DCP, which builds and runs the service, has sessions of its
    // own: it notices that the AppHost is gone and winds down after the group has ended, still
    // writing to the workspace.
    onTestFinished(async () => {
      stop("SIGKILL");
      await ended;
    }, 60_000);
    const read = (data: Buffer) => {
      output += data;
      watch(String(data));
    };
    child.stdout!.on("data", read);
    child.stderr!.on("data", read);

    await vi.waitFor(() => expect(open, output).toHaveBeenCalled(), { timeout: 300_000, interval: 500 });
    const url: string = open.mock.calls[0]![0];
    expect(url).toMatch(/^http:\/\/localhost:15247\/login\?t=\w+$/);
    // The token signs in: the login page redirects to the dashboard and sets its cookie.
    const response = await fetch(url, { redirect: "manual" });
    expect(response.status).toBe(302);
    expect(response.headers.get("set-cookie")).toContain("Aspire");

    // Stop signals the process group: the AppHost, its dashboard and the service all end.
    stop("SIGINT");
    await vi.waitFor(() => expect(() => process.kill(-child.pid!, 0)).toThrow(), { timeout: 60_000, interval: 500 });
    // DCP shuts the dashboard down just after the group is gone.
    await vi.waitFor(() => expect(fetch(url)).rejects.toThrow(), { timeout: 60_000, interval: 500 });
  });
});
