import { describe, expect, it } from "vitest";
import { solutionFolders } from "@/platform/dotnet";
import {
  addSolutionFolder,
  childFolders,
  moveUpConflict,
  nameProblem,
  removeSolutionFolder,
  renameSolutionFolder,
  replacement,
  SolutionFolderMissing,
} from "./solutionFolders";

const FOLDER = "2150E333-8FDC-42A3-9474-1A3956D46DE8";
const CSHARP = "FAE04EC0-301F-11D3-BF4B-00C04F79EFBC";
const id = (n: number) => `0000000${n}-0000-0000-0000-000000000000`;

/** src { readme, Api, libs { Core } }, and App outside every folder. */
const SLN = `
Microsoft Visual Studio Solution File, Format Version 12.00
# Visual Studio Version 17
Project("{${CSHARP}}") = "App", "App\\App.csproj", "{${id(1)}}"
EndProject
Project("{${FOLDER}}") = "src", "src", "{${id(2)}}"
\tProjectSection(SolutionItems) = preProject
\t\treadme.md = readme.md
\tEndProjectSection
EndProject
Project("{${FOLDER}}") = "libs", "libs", "{${id(3)}}"
EndProject
Project("{${CSHARP}}") = "Core", "src\\Core\\Core.csproj", "{${id(4)}}"
EndProject
Project("{${CSHARP}}") = "Api", "src\\Api\\Api.csproj", "{${id(5)}}"
EndProject
Global
\tGlobalSection(SolutionConfigurationPlatforms) = preSolution
\t\tDebug|Any CPU = Debug|Any CPU
\tEndGlobalSection
\tGlobalSection(NestedProjects) = preSolution
\t\t{${id(3)}} = {${id(2)}}
\t\t{${id(4)}} = {${id(3)}}
\t\t{${id(5)}} = {${id(2)}}
\tEndGlobalSection
EndGlobal
`;
const SLNX = `<Solution>
  <Configurations>
    <Platform Name="Any CPU" />
  </Configurations>
  <!-- <Folder Name="/src/"> -->
  <Folder Name="/src/">
    <File Path="readme.md" />
    <Project Path="src/Api/Api.csproj">
      <Build Project="false" />
    </Project>
  </Folder>
  <Folder Name="/src/libs/">
    <Project Path="src/Core/Core.csproj" />
  </Folder>
  <Project Path="App/App.csproj" />
</Solution>
`;

const shape = (text: string, xml: boolean) =>
  Object.fromEntries(
    solutionFolders(text, xml, "/r")
      .map((f) => [f.path.join("/"), [...f.files, ...f.projects].map((p) => p.split("/").at(-1))] as const)
      .toSorted(([a], [b]) => (a < b ? -1 : 1)),
  );

describe.each([
  ["sln", SLN, false],
  ["slnx", SLNX, true],
] as const)("solution folders of a .%s", (_format, text, xml) => {
  it("adds one at the top level or in another, and changes nothing else", () => {
    const top = addSolutionFolder(text, xml, [], "tests & more");
    expect(shape(top, xml)).toEqual({ ...shape(text, xml), "tests & more": [] });
    const nested = addSolutionFolder(text, xml, ["src", "libs"], "deep");
    expect(shape(nested, xml)).toEqual({ ...shape(text, xml), "src/libs/deep": [] });
    for (const next of [top, nested]) {
      const added = next.split("\n");
      expect(text.split("\n").every((line) => added.includes(line))).toBe(true);
    }
  });

  it("renames one with everything in it", () => {
    expect(shape(renameSolutionFolder(text, xml, ["src"], "code $&"), xml)).toEqual({
      "code $&": ["readme.md", "Api.csproj"],
      "code $&/libs": ["Core.csproj"],
    });
    expect(shape(renameSolutionFolder(text, xml, ["src", "libs"], "lib"), xml)).toEqual({
      src: ["readme.md", "Api.csproj"],
      "src/lib": ["Core.csproj"],
    });
  });

  it("moves the content up a level when it removes one", () => {
    const top = removeSolutionFolder(text, xml, ["src"]);
    expect(shape(top, xml)).toEqual({ libs: ["Core.csproj"] });
    expect(top).toMatch(/src[\\/]Api[\\/]Api\.csproj/);
    expect(top).not.toContain("readme.md");

    const { src, ...others } = shape(removeSolutionFolder(text, xml, ["src", "libs"]), xml);
    expect([src!.toSorted(), others]).toEqual([["Api.csproj", "Core.csproj", "readme.md"], {}]);
  });

  it("gives solution items to the parent", () => {
    const outer = addSolutionFolder(text, xml, [], "outer");
    const inner = xml
      ? renameXmlParent(outer)
      : outer.replace(
          `\t\t{${id(3)}} = {${id(2)}}`,
          `\t\t{${id(3)}} = {${id(2)}}\n\t\t{${id(2)}} = {${newGuid(outer)}}`,
        );
    expect(shape(inner, xml)["outer/src"]).toEqual(["readme.md", "Api.csproj"]);
    expect(shape(removeSolutionFolder(inner, xml, ["outer", "src"]), xml)).toEqual({
      outer: ["readme.md", "Api.csproj"],
      "outer/libs": ["Core.csproj"],
    });
  });

  it("undoes an added folder by removing it", () => {
    expect(removeSolutionFolder(addSolutionFolder(text, xml, ["src"], "x"), xml, ["src", "x"])).toBe(text);
  });

  it("reports a folder that is gone", () => {
    expect(() => renameSolutionFolder(text, xml, ["nope"], "x")).toThrow(SolutionFolderMissing);
    expect(() => removeSolutionFolder(text, xml, ["src", "nope"])).toThrow(SolutionFolderMissing);
  });
});

const renameXmlParent = (text: string) => text.replaceAll('<Folder Name="/src/', '<Folder Name="/outer/src/');
const newGuid = (text: string) => /= "outer", "outer", "\{([^}]+)\}"/.exec(text)![1]!;

describe(".sln without the sections", () => {
  it("creates Global and NestedProjects when a nested folder needs them", () => {
    const one = addSolutionFolder("\nMicrosoft Visual Studio Solution File\n", false, [], "a");
    const two = addSolutionFolder(one, false, ["a"], "b");
    expect(shape(two, false)).toEqual({ a: [], "a/b": [] });
    expect(two).toMatch(
      /Global\n\tGlobalSection\(NestedProjects\) = preSolution\n\t\t.+\n\tEndGlobalSection\nEndGlobal\n$/,
    );
  });
});

describe(".slnx", () => {
  it("writes the layout of the dotnet CLI", () => {
    const added = addSolutionFolder('<Solution>\n  <Project Path="A.csproj" />\n</Solution>\n', true, [], "a");
    expect(added).toBe('<Solution>\n  <Folder Name="/a/" />\n  <Project Path="A.csproj" />\n</Solution>\n');
    expect(addSolutionFolder("<Solution />\n", true, [], "a")).toBe(
      '<Solution>\n  <Folder Name="/a/" />\n</Solution>\n',
    );
    expect(addSolutionFolder("<Solution></Solution>", true, [], "a")).toBe(
      '<Solution>\n  <Folder Name="/a/" />\n</Solution>',
    );
  });

  it("keeps a moved project's own elements and lays them out for their new place", () => {
    const top = removeSolutionFolder(SLNX, true, ["src"]);
    expect(top).toContain(
      '\n  <Project Path="src/Api/Api.csproj">\n    <Build Project="false" />\n  </Project>\n  <Folder Name="/libs/">\n',
    );
    const closed = SLNX.replace('  <!-- <Folder Name="/src/"> -->\n', "").replace(
      /<Folder Name="\/src\/">[\s\S]*?<\/Folder>/,
      '<Folder Name="/src/" />',
    );
    expect(removeSolutionFolder(closed, true, ["src", "libs"])).toContain(
      '<Folder Name="/src/">\n    <Project Path="src/Core/Core.csproj" />\n  </Folder>',
    );
  });

  it("handles a parent that has no element of its own", () => {
    const text = '<Solution>\n  <Folder Name="/a/b/">\n    <File Path="x.md" />\n  </Folder>\n</Solution>\n';
    expect(shape(removeSolutionFolder(text, true, ["a", "b"]), true)).toEqual({ a: ["x.md"] });
    expect(shape(removeSolutionFolder(text, true, ["a"]), true)).toEqual({ b: ["x.md"] });
    expect(shape(renameSolutionFolder(text, true, ["a"], "c"), true)).toEqual({ "c/b": ["x.md"] });
  });
});

it("checks names against the folders of the same level", () => {
  const folders = solutionFolders(SLNX, true, "/r");
  expect(childFolders(folders, [])).toEqual(["src"]);
  expect(childFolders(folders, ["src"])).toEqual(["libs"]);
  expect(nameProblem(" ", [])).toBe("empty");
  expect(nameProblem("a/b", [])).toBe("characters");
  expect(nameProblem('a"b', [])).toBe("characters");
  expect(nameProblem("SRC", ["src"])).toBe("taken");
  expect(nameProblem("测试 1.0", ["src"])).toBeNull();
});

it("finds the subfolder that can't move up", () => {
  const folders = [{ path: ["a"] }, { path: ["Libs"] }, { path: ["a", "libs"] }, { path: ["a", "a"] }];
  expect(moveUpConflict(folders, ["a"])).toBe("libs");
  expect(moveUpConflict(folders.slice(0, 1).concat(folders[3]!), ["a"])).toBeUndefined();
});

it("replaces only what changed", () => {
  expect(replacement("abcd", "abXcd")).toEqual({ from: 2, to: 2, insert: "X" });
  expect(replacement("aaa", "aa")).toEqual({ from: 2, to: 3, insert: "" });
  expect(replacement("same", "same")).toEqual({ from: 4, to: 4, insert: "" });
});
