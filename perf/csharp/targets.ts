import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { dotnetEnv } from "./tools.ts";
import type { Position, TargetSpec } from "./types.ts";

const GUID = "0123456789abcdef0123456789abcdef";
const EXCLUDED_COPY = new Set([".git", "bin", "obj", "Temp", "target", ".openidea", ".gradle"]);

export function copyTemplate(templateDir: string, dest: string) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(templateDir, dest, {
    recursive: true,
    filter: (source) => !EXCLUDED_COPY.has(basename(source)),
  });
}

function dotnetBuild(dotnet: string, args: string[], cwd: string) {
  try {
    execFileSync(dotnet, ["build", ...args, "-nologo", "-v", "q"], {
      cwd,
      env: dotnetEnv(dotnet),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10 * 60_000,
    });
  } catch (error) {
    const failure = error as { stdout?: Buffer; stderr?: Buffer; message?: string };
    const output = `${failure.stdout?.toString() ?? ""}${failure.stderr?.toString() ?? ""}`.trim();
    throw new Error(`dotnet build ${args.join(" ")} failed${output ? `:\n${output}` : `: ${failure.message}`}`, {
      cause: error,
    });
  }
}

function positionOfLine(
  text: string,
  predicate: (line: string) => boolean,
  needle: string,
  offset: number,
): Position & { lineText: string } {
  const lines = text.split("\n");
  const line = lines.findIndex(predicate);
  if (line < 0) throw new Error(`could not find probe line containing ${needle}`);
  const lineText = lines[line]!;
  const at = lineText.indexOf(needle);
  if (at < 0) throw new Error(`could not find ${needle} on probe line`);
  return { line, character: at + offset, lineText };
}

function guidPosition(prefab: string, guid: string): Position {
  const lines = prefab.split("\n");
  const line = lines.findIndex((value) => value.includes("guid:"));
  if (line < 0) throw new Error("benchmark prefab has no guid reference");
  const lineText = lines[line]!;
  const at = lineText.indexOf(guid);
  if (at < 0) throw new Error("benchmark prefab has no benchmark GUID");
  return { line, character: at + 5 };
}

function writePrefab(root: string, guid: string): string {
  const prefab = `%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!1 &1\nGameObject:\n  m_Script: {fileID: 11500000, guid: ${guid}, type: 3}\n`;
  mkdirSync(join(root, "Assets"), { recursive: true });
  writeFileSync(join(root, "Assets", "BenchmarkGUID.prefab"), prefab);
  return prefab;
}

export function prepareUnityTemplate(repoRoot: string, workRoot: string, dotnet: string): TargetSpec {
  const templateDir = join(workRoot, "templates", "unity");
  rmSync(templateDir, { recursive: true, force: true });
  mkdirSync(templateDir, { recursive: true });
  const fixture = join(repoRoot, "fixtures", "unity-app");
  cpSync(fixture, templateDir, {
    recursive: true,
    filter: (source) => !EXCLUDED_COPY.has(basename(source)) && basename(source) !== "Managed",
  });
  for (const project of [
    "UnityStubs/UnityEngine.CoreModule",
    "UnityStubs/UnityEditor.CoreModule",
    "UnityStubs/Microsoft.Unity.Analyzers",
  ]) {
    dotnetBuild(dotnet, [project], templateDir);
  }
  for (const project of ["UnityEngine.CoreModule", "UnityEditor.CoreModule", "Microsoft.Unity.Analyzers"]) {
    rmSync(join(templateDir, "UnityStubs", project), { recursive: true, force: true });
  }
  rmSync(join(templateDir, "Temp"), { recursive: true, force: true });

  const healthMeta = join(templateDir, "Assets", "Core", "Health.cs.meta");
  writeFileSync(healthMeta, `fileFormatVersion: 2\nguid: ${GUID}\n`);
  const prefab = writePrefab(templateDir, GUID);

  const entryFile = "Assets/Scripts/PlayerController.cs";
  const entryText = readFileSync(join(templateDir, entryFile), "utf8");
  const field = positionOfLine(entryText, (line) => line.includes("private Health health;"), "health;", 0);
  const definition = positionOfLine(entryText, (line) => line.includes("private Health health;"), "Health", 1);
  const typing = positionOfLine(entryText, (line) => line.includes("transform.Translate"), "transform.", 0);
  const indent = typing.lineText.slice(0, typing.lineText.indexOf("transform."));
  return {
    name: "unity",
    title: "Unity fixture",
    description: { kind: "fixture", source: "fixtures/unity-app", stubs: "UnityStubs/build.sh" },
    templateDir,
    entryFile,
    firstCompletion: { position: { line: field.line, character: field.character }, expectedLabel: "Health" },
    definition: {
      position: { line: definition.line, character: definition.character },
      expectedFile: "Assets/Core/Health.cs",
    },
    typing: {
      line: typing.line,
      prefix: `${indent}transform.`,
      suffixes: ["T", "Tr", "Tra", "Tran", "Trans", "Transl"],
      expectedLabel: "Translate",
    },
    guid: {
      docFile: "Assets/BenchmarkGUID.prefab",
      position: guidPosition(prefab, GUID),
      expectedFile: "Assets/Core/Health.cs",
    },
  };
}

function guidFor(relativePath: string): string {
  return createHash("sha256").update(`openidea-csharp-benchmark:${relativePath}`).digest("hex").slice(0, 32);
}

function writeSource(root: string, relativePath: string, content: string, meta: boolean) {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (meta) {
    writeFileSync(`${path}.meta`, `fileFormatVersion: 2\nguid: ${guidFor(relativePath)}\n`);
  }
}

export function generateLargeTemplate(workRoot: string, projects: number, filesPerProject: number): TargetSpec {
  const templateDir = join(workRoot, "templates", "large");
  rmSync(templateDir, { recursive: true, force: true });
  mkdirSync(templateDir, { recursive: true });

  const coreProject = `Assets/Generated/Core/Shared.cs`;
  writeSource(
    templateDir,
    coreProject,
    `namespace Generated.Core
{
    public class SharedService
    {
        public int Value => 42;
    }
}
`,
    true,
  );
  const coreCsproj = `Projects/Core/Core.csproj`;
  mkdirSync(dirname(join(templateDir, coreCsproj)), { recursive: true });
  writeFileSync(
    join(templateDir, coreCsproj),
    `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>
    <ImplicitUsings>disable</ImplicitUsings>
    <Nullable>disable</Nullable>
    <AssemblyName>Generated.Core</AssemblyName>
    <RootNamespace>Generated.Core</RootNamespace>
  </PropertyGroup>
  <ItemGroup>
    <Compile Include="../../Assets/Generated/Core/*.cs" />
  </ItemGroup>
</Project>
`,
  );

  const solutionProjects = [coreCsproj];
  let sourceFiles = 1;
  for (let project = 0; project < projects; project++) {
    const id = String(project).padStart(2, "0");
    const projectName = `Project${id}`;
    const projectCsproj = `Projects/${projectName}/${projectName}.csproj`;
    mkdirSync(dirname(join(templateDir, projectCsproj)), { recursive: true });
    const projectPath = `../../Assets/Generated/${projectName}/*.cs`;
    writeFileSync(
      join(templateDir, projectCsproj),
      `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>
    <ImplicitUsings>disable</ImplicitUsings>
    <Nullable>disable</Nullable>
    <AssemblyName>Generated.${projectName}</AssemblyName>
    <RootNamespace>Generated.${projectName}</RootNamespace>
  </PropertyGroup>
  <ItemGroup>
    <Compile Include="${projectPath}" />
    <ProjectReference Include="../Core/Core.csproj" />
  </ItemGroup>
</Project>
`,
    );
    solutionProjects.push(projectCsproj);
    if (project === 0) {
      writeSource(
        templateDir,
        `Assets/Generated/${projectName}/Entry.cs`,
        `using Generated.Core;

namespace Generated.${projectName}
{
    public class Entry
    {
        private SharedService service;

        private void Probe()
        {
            var value = new SharedService();
            value.Value.ToString();
        }
    }
}
`,
        true,
      );
      sourceFiles++;
    }
    for (let file = 0; file < filesPerProject; file++) {
      const fileId = String(file).padStart(2, "0");
      writeSource(
        templateDir,
        `Assets/Generated/${projectName}/File${fileId}.cs`,
        `using Generated.Core;

namespace Generated.${projectName}
{
    public class File${fileId}
    {
        public int Compute(int value) => new SharedService().Value + value + ${project * 1000 + file};
    }
}
`,
        true,
      );
      sourceFiles++;
    }
  }
  writeFileSync(
    join(templateDir, "generated-benchmark.slnx"),
    `<Solution>\n${solutionProjects.map((path) => `  <Project Path="${path}" />`).join("\n")}\n</Solution>\n`,
  );

  const sharedGuid = guidFor(coreProject);
  const prefab = writePrefab(templateDir, sharedGuid);
  const entryFile = "Assets/Generated/Project00/Entry.cs";
  const entryText = readFileSync(join(templateDir, entryFile), "utf8");
  const field = positionOfLine(entryText, (line) => line.includes("private SharedService service;"), "service;", 0);
  const definition = positionOfLine(
    entryText,
    (line) => line.includes("private SharedService service;"),
    "SharedService",
    1,
  );
  const typing = positionOfLine(entryText, (line) => line.includes("value.Value.ToString();"), "value.", 0);
  const indent = typing.lineText.slice(0, typing.lineText.indexOf("value."));
  return {
    name: "large",
    title: "Generated large solution",
    description: {
      kind: "generated",
      projects,
      filesPerProject,
      projectsTotal: projects + 1,
      sourceFiles,
      metaFiles: sourceFiles,
    },
    templateDir,
    entryFile,
    firstCompletion: { position: { line: field.line, character: field.character }, expectedLabel: "SharedService" },
    definition: { position: { line: definition.line, character: definition.character }, expectedFile: coreProject },
    typing: {
      line: typing.line,
      prefix: `${indent}value.`,
      suffixes: ["V", "Va", "Val", "Valu", "Value"],
      expectedLabel: "Value",
    },
    guid: {
      docFile: "Assets/BenchmarkGUID.prefab",
      position: guidPosition(prefab, sharedGuid),
      expectedFile: coreProject,
    },
  };
}
