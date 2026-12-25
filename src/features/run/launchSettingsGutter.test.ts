import { afterEach, describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { profileConfig, projectProfiles } from "./launchSettingsGutter";

const SETTINGS = `﻿{
  "$schema": "https://json.schemastore.org/launchsettings.json",
  "profiles": {
    "http": {
      "commandName": "Project",
      "applicationUrl": "http://localhost:5170"
    },
    "IIS Express": {
      "commandName": "IISExpress"
    },
    "https": {
      "commandName": "Project"
    }
  }
}`;

const config = (id: string, name: string, launchProfile: string): RunConfig =>
  ({
    id,
    name,
    kind: "dotnet",
    command: "dotnet",
    args: ["run", "--project", "src/Api/Api.csproj"],
    params: { project: "src/Api/Api.csproj", framework: "net9.0", launchProfile },
  }) as unknown as RunConfig;

afterEach(() => useProject.setState({ project: null }));

describe("launchSettings.json run icons", () => {
  it("mark the profiles a run can use, on their lines", () => {
    expect(projectProfiles(SETTINGS)).toEqual([
      { name: "http", line: 3 },
      { name: "https", line: 10 },
    ]);
    // While the file doesn't parse, every profile keeps its icon.
    expect(projectProfiles(SETTINGS.replace('"https": {', '"https": {,')).map((e) => e.name)).toEqual([
      "http",
      "IIS Express",
    ]);
  });

  it("mark the profiles of a file with comments and trailing commas", () => {
    const text = `// Local profiles
{
  /* "profiles": { "old": {} },
     kept for reference */
  "profiles": {
    // "off": { "commandName": "Project" },
    "http": { // default
      "commandName": "Project",
      "applicationUrl": "http://localhost:5170", /* "x": */
    },
    /* IIS */ "IIS Express": { "commandName": "IISExpress" },
    "a // b, } /* \\" */": { "commandName": "Project", "environmentVariables": { "LIST": "[1,]", }, },
    "https": { "commandName": "Project" },
  },
}
/* unfinished`;
    expect(projectProfiles(text)).toEqual([
      { name: "http", line: 6 },
      { name: 'a // b, } /* " */', line: 11 },
      { name: "https", line: 12 },
    ]);
    expect(projectProfiles(text.replaceAll("\n", "\r\n"))).toEqual(projectProfiles(text));
    expect(projectProfiles(text.replace("// default", "// a\u2028b"))).toEqual(projectProfiles(text));
    // Splitting a URL over two lines breaks the JSON, but its `//` is still no comment.
    expect(projectProfiles(SETTINGS.replace("http://", "https://localhost:7170;\nhttp://"))).toEqual([
      { name: "http", line: 3 },
      { name: "IIS Express", line: 8 },
      { name: "https", line: 11 },
    ]);
  });

  it("run the project's configuration for the profile, or a temporary copy of it", () => {
    useProject.setState({ project: { root: "/repo" } as never });
    const path = "/repo/src/Api/Properties/launchSettings.json";
    const configs = [
      config("dotnet:src/Api/Api.csproj:run:", "Api (.NET Project)", ""),
      config("dotnet:src/Api/Api.csproj:run:http", "Api: http", "http"),
    ];
    expect(profileConfig(configs, path, "http")).toEqual({ config: configs[1], saved: true });
    const added = profileConfig(configs, path, "https")!;
    expect(added.saved).toBe(false);
    expect(added.config.name).toBe("Api: https");
    expect(added.config.params?.launchProfile).toBe("https");
    expect(added.config.args).toEqual([
      "run",
      "--project",
      "src/Api/Api.csproj",
      "--framework",
      "net9.0",
      "--launch-profile",
      "https",
    ]);
    expect(profileConfig(configs, "/repo/src/Other/Properties/launchSettings.json", "http")).toBeNull();
  });

  it("marks Executable profiles that name a host but not incomplete ones", () => {
    const text = `{"profiles": {
      "Host": {"commandName": "Executable", "executablePath": "./Editor.exe"},
      "Incomplete": {"commandName": "Executable"},
      "Container": {"commandName": "Docker", "executablePath": "./other"}
    }}`;
    expect(projectProfiles(text).map((entry) => entry.name)).toEqual(["Host"]);
  });

  it("read Visual Basic profiles from My Project and the others from Properties", () => {
    useProject.setState({ project: { root: "/repo" } as never });
    const of = (project: string) => ({
      ...config(`dotnet:${project}:run:`, "App (.NET Project)", ""),
      params: { project, launchProfile: "" },
    });
    const vb = of("src/Vb/Vb.vbproj");
    const fs = of("src/Fs/Fs.fsproj");
    const found = (path: string) => profileConfig([vb, fs], path, "p")?.config.params?.project;
    expect(found("/repo/src/Vb/My Project/launchSettings.json")).toBe("src/Vb/Vb.vbproj");
    expect(found("/repo/src/Fs/Properties/launchSettings.json")).toBe("src/Fs/Fs.fsproj");
    expect(found("/repo/src/Vb/Properties/launchSettings.json")).toBeUndefined();
    expect(found("/repo/src/Fs/My Project/launchSettings.json")).toBeUndefined();
  });
});
