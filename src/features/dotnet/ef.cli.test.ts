// The EF Core and user secrets actions' command lines against the real `dotnet` CLI and `dotnet-ef`
// (SDK 10; the tool and the EF packages come from nuget.org).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Sandbox, cliSdks, sandbox } from "./cliTestkit";
import { efArgs, efData, efToolProblem } from "./ef";
import { userSecretsId, userSecretsIdArgs } from "./userSecrets";

vi.setConfig({ testTimeout: 400_000, hookTimeout: 400_000 });

const sdks = cliSdks([10]);
it.runIf(sdks.length === 0)("has no SDK 10 here (CI fails on this)", () => {
  expect(process.env.CI).toBeFalsy();
});

const EF = "10.0.0";

describe.each(sdks)("dotnet ef and user-secrets with SDK %s", (sdk) => {
  let sb: Sandbox;
  let data: string;
  let app: string;
  const migrations = () => join(sb.root, "Data", "Migrations");
  const projects = () => ["--project", data, "--startup-project", app];
  const query = (args: string[]) =>
    efData<Array<Record<string, string>>>(
      sb.ok(["ef", ...args, ...projects(), "--json", "--prefix-output"], join(sb.root, "Data")),
    );
  /** The Build window's two steps, as `dotnet_ef_plan` lays them out. */
  const run = (args: string[]) => {
    const built = sb.run(["build", "App.csproj", "-nologo", "-clp:NoSummary"], join(sb.root, "App"));
    if (built.code !== 0) return built;
    return sb.run(["ef", ...args, ...projects(), "--no-build"], join(sb.root, "Data"));
  };

  beforeAll(() => {
    // A `dotnet-ef` the machine has installed globally must not stand in for the test's own.
    sb = sandbox(sdk, (home) => ({
      PATH: [
        join(home, ".dotnet", "tools"),
        ...(process.env.PATH ?? "").split(delimiter).filter((p) => !/\.dotnet[\\/]tools/.test(p)),
      ].join(delimiter),
    }));
    for (const name of ["Data", "App"]) mkdirSync(join(sb.root, name));
    data = join(sb.root, "Data", "Data.csproj");
    app = join(sb.root, "App", "App.csproj");
    const project = (properties: string, items: string) =>
      `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><NuGetAudit>false</NuGetAudit>${properties}</PropertyGroup><ItemGroup>${items}</ItemGroup></Project>`;
    writeFileSync(
      data,
      project("", `<PackageReference Include="Microsoft.EntityFrameworkCore.Sqlite" Version="${EF}" />`),
    );
    writeFileSync(
      app,
      project(
        "<OutputType>Exe</OutputType>",
        `<ProjectReference Include="../Data/Data.csproj" /><PackageReference Include="Microsoft.EntityFrameworkCore.Design" Version="${EF}" />`,
      ),
    );
    writeFileSync(join(sb.root, "App", "Program.cs"), "System.Console.WriteLine();\n");
    const context = (name: string) =>
      `public class ${name} : DbContext { public DbSet<Blog> Blogs => Set<Blog>(); protected override void OnConfiguring(DbContextOptionsBuilder o) => o.UseSqlite("Data Source=${join(sb.root, name).replace(/\\/g, "/")}.db"); }\n`;
    writeFileSync(
      join(sb.root, "Data", "Db.cs"),
      `using Microsoft.EntityFrameworkCore;\nnamespace Data;\npublic class Blog { public int Id { get; set; } }\n${context("BlogContext")}${context("AuditContext")}`,
    );
  });
  afterAll(() => sb.dispose());

  it("tells no tool, a local one not restored, a local and a global one apart", () => {
    const cwd = join(sb.root, "Data");
    const version = () => sb.run(["ef", "--version"], cwd);
    expect(efToolProblem(version().out)).toBe("install");

    const manifest = join(sb.root, "dotnet-tools.json");
    writeFileSync(
      manifest,
      JSON.stringify({ version: 1, isRoot: true, tools: { "dotnet-ef": { version: EF, commands: ["dotnet-ef"] } } }),
    );
    expect(efToolProblem(version().out)).toBe("restore");
    sb.ok(["tool", "restore"], cwd);
    expect(version().out).toContain(EF);
    rmSync(manifest);

    sb.ok(["tool", "install", "--global", "dotnet-ef", "--version", EF], cwd);
    const global = version();
    expect(global.code, global.out).toBe(0);
  });

  it("lists several DbContexts for a separate startup project", () => {
    expect(sb.ok(["msbuild", app, "-getProperty:OutputType"]).trim()).toBe("Exe");
    expect(sb.ok(["msbuild", data, "-getProperty:OutputType"]).trim()).toBe("Library");
    // A fresh clone: `dotnet ef` needs the restore the action runs first.
    sb.ok(["restore", app]);
    expect(query(["dbcontext", "list"]).map((c) => c.safeName)).toEqual(
      expect.arrayContaining(["BlogContext", "AuditContext"]),
    );
    const without = run(efArgs("add", "Init", ""));
    expect(without.code).not.toBe(0);
    expect(without.out).toContain("More than one DbContext");
  });

  it("adds, lists, applies, reverts and removes a migration", () => {
    const context = "Data.BlogContext";
    const added = run(efArgs("add", "Init", context));
    expect(added.code, added.out).toBe(0);
    const file = readdirSync(migrations()).find((f) => /^\d{14}_Init\.cs$/.test(f));
    expect(file).toBeDefined();

    // As Update Database offers them: after the build, without connecting.
    sb.ok(["build", app, "-nologo"]);
    const listed = query([...efArgs("list", "", context), "--no-connect", "--no-build"]);
    expect(listed.map((m) => m.id)).toEqual([file!.replace(/\.cs$/, "")]);

    for (const target of ["", "0"]) {
      const updated = run(efArgs("update", target, context));
      expect(updated.code, updated.out).toBe(0);
    }
    expect(existsSync(join(sb.root, "BlogContext.db"))).toBe(true);
    const removed = run(efArgs("remove", "", context));
    expect(removed.code, removed.out).toBe(0);
    expect(existsSync(join(migrations(), file!))).toBe(false);
  });

  it("reports where a build fails, which dotnet ef alone does not", () => {
    const broken = join(sb.root, "Data", "Broken.cs");
    writeFileSync(broken, "class Broken { int x = ; }\n");
    try {
      const alone = sb.run(["ef", ...efArgs("add", "Next", "Data.BlogContext"), ...projects()]);
      expect(alone.code).not.toBe(0);
      expect(alone.out).not.toMatch(/Broken\.cs\(1,/);
      const planned = run(efArgs("add", "Next", "Data.BlogContext"));
      expect(planned.code).not.toBe(0);
      expect(planned.out).toMatch(/Broken\.cs\(1,\d+\): error CS1525/);
    } finally {
      rmSync(broken);
    }
  });

  it("reads the UserSecretsId from the project, Directory.Build.props or init", () => {
    const dir = join(sb.root, "Secrets");
    mkdirSync(dir);
    const file = join(dir, "Secrets.csproj");
    writeFileSync(
      file,
      '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n',
    );
    const id = () => userSecretsId(sb.ok(userSecretsIdArgs(file), dir));
    expect(id()).toBe("");
    writeFileSync(
      join(dir, "Directory.Build.props"),
      "<Project><PropertyGroup><UserSecretsId>shared-id</UserSecretsId></PropertyGroup></Project>",
    );
    expect(id()).toBe("shared-id");
    rmSync(join(dir, "Directory.Build.props"));
    sb.ok(["user-secrets", "init", "--project", file], dir);
    expect(id()).not.toBe("");
    expect(readFileSync(file, "utf8")).toContain(`<UserSecretsId>${id()}</UserSecretsId>`);
  });
});
