import { describe, expect, it } from "vitest";
import { parsePublishProfile, publishOptions, type PublishSettings } from "./publish";

const settings: PublishSettings = {
  profile: "",
  configuration: "Release",
  framework: "",
  runtime: "",
  selfContained: false,
  output: "",
};
const profile = (body: string) => `<Project><PropertyGroup>${body}</PropertyGroup></Project>`;

describe("publish profiles", () => {
  it("reads a folder profile, also with Visual Studio's namespace", () => {
    const xml = `<Project ToolsVersion="4.0" xmlns="http://schemas.microsoft.com/developer/msbuild/2003"><PropertyGroup><WebPublishMethod>FileSystem</WebPublishMethod><LastUsedBuildConfiguration>Debug</LastUsedBuildConfiguration><TargetFramework>net10.0</TargetFramework><PublishUrl>bin\\out</PublishUrl></PropertyGroup></Project>`;
    expect(parsePublishProfile("Folder", xml)).toEqual({
      name: "Folder",
      configuration: "Debug",
      framework: "net10.0",
      directory: "bin\\out",
    });
  });

  it("leaves server and container profiles out", () => {
    for (const method of ["MSDeploy", "Package", "FTP", "ZipDeploy", "Container"])
      expect(parsePublishProfile(method, profile(`<WebPublishMethod>${method}</WebPublishMethod>`)), method).toBeNull();
    expect(parsePublishProfile("Plain", profile("<PublishProtocol>FileSystem</PublishProtocol>"))).not.toBeNull();
  });

  it("keeps an unreadable profile so publishing reports why", () => {
    expect(parsePublishProfile("Broken", "<Project><PropertyGroup>")).toMatchObject({ name: "Broken" });
  });
});

describe("publish options", () => {
  it("passes a profile with its configuration and framework, never runtime or output", () => {
    expect(
      publishOptions({
        ...settings,
        profile: "a;b 100%",
        framework: "net10.0",
        runtime: "linux-x64",
        output: "out",
      }),
    ).toEqual(["-p:PublishProfile=a%3Bb 100%25", "--configuration", "Release", "--framework", "net10.0"]);
  });

  it("says whether a runtime-specific publish is self-contained", () => {
    expect(publishOptions(settings)).toEqual(["--configuration", "Release"]);
    expect(publishOptions({ ...settings, runtime: "win-x64", output: " dist dir " })).toEqual([
      "--configuration",
      "Release",
      "--runtime",
      "win-x64",
      "--no-self-contained",
      "--output",
      "dist dir",
    ]);
    expect(publishOptions({ ...settings, runtime: "win-x64", selfContained: true })).toContain("--self-contained");
  });
});
