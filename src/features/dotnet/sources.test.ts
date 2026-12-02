import { describe, expect, it } from "vitest";
import { configChoices, maskUrl, parseConfigPaths, parseSources, sourceArgs } from "./sources";

describe("package source parsing", () => {
  it("reads enabled and disabled sources, names with spaces and local folders", () => {
    const text = [
      "Registered Sources:",
      "",
      "  1.  nuget.org [Enabled]",
      "      https://api.nuget.org/v3/index.json",
      "  2.  My Feed [Disabled]",
      "      /srv/feed",
      "",
    ].join("\n");
    expect(parseSources(text)).toEqual([
      { name: "nuget.org", url: "https://api.nuget.org/v3/index.json", enabled: true },
      { name: "My Feed", url: "/srv/feed", enabled: false },
    ]);
  });
  it("reads CRLF output and an empty list", () => {
    expect(parseSources("Registered Sources:\r\n\r\n  1.  a [Enabled]\r\n      /f\r\n")).toHaveLength(1);
    expect(parseSources("No sources found.\n")).toEqual([]);
  });
  it("masks credentials embedded in a source URL", () => {
    expect(maskUrl("https://user:secret@pkgs.example.com/v3/index.json")).toBe(
      "https://***@pkgs.example.com/v3/index.json",
    );
    expect(maskUrl("https://token@pkgs.example.com/i.json")).toBe("https://***@pkgs.example.com/i.json");
    expect(maskUrl("https://pkgs.example.com/a@b")).toBe("https://pkgs.example.com/a@b");
    const [source] = parseSources("  1.  p [Enabled]\n      https://u:ClearTextPassword@h.example/i.json\n");
    expect(source!.url).not.toContain("ClearTextPassword");
  });
  it("reads the config path list, ignoring other lines", () => {
    expect(parseConfigPaths("/w/NuGet.Config\nC:\\Users\\a\\NuGet.Config\nwarning: x\n")).toEqual([
      "/w/NuGet.Config",
      "C:\\Users\\a\\NuGet.Config",
    ]);
  });
});

describe("choosing the NuGet.Config to write", () => {
  it("defaults to the workspace file nearest the root, user-wide files last", () => {
    expect(
      configChoices(["/w/app/NuGet.Config", "/w/NuGet.Config", "/home/u/.nuget/NuGet/NuGet.Config"], "/w"),
    ).toEqual([
      { path: "/w/NuGet.Config", scope: "workspace", exists: true },
      { path: "/w/app/NuGet.Config", scope: "workspace", exists: true },
      { path: "/home/u/.nuget/NuGet/NuGet.Config", scope: "user", exists: true },
    ]);
  });
  it("offers a new root file when no workspace file exists, never defaulting to the user file", () => {
    const [first, second] = configChoices(["/home/u/.nuget/NuGet/NuGet.Config"], "/w");
    expect(first).toEqual({ path: "/w/NuGet.Config", scope: "workspace", exists: false });
    expect(second!.scope).toBe("user");
  });
  it("keeps distinct POSIX directories separate", () => {
    const files = configChoices(["/home/user/project/NuGet.Config"], "/home/user/Project");
    expect(files.map((file) => file.scope)).toEqual(["workspace", "user"]);
  });
  it("matches Windows paths case-insensitively", () => {
    expect(configChoices(["c:\\Repo\\nuget.config"], "C:\\Repo")[0]!.scope).toBe("workspace");
  });
});

describe("dotnet nuget arguments", () => {
  it("always names the file", () => {
    expect(sourceArgs("add", "/w/NuGet.Config", "n", "/f")).toEqual([
      "nuget",
      "add",
      "source",
      "/f",
      "--name",
      "n",
      "--configfile",
      "/w/NuGet.Config",
    ]);
    expect(sourceArgs("disable", "/w/NuGet.Config", "n")).toEqual([
      "nuget",
      "disable",
      "source",
      "n",
      "--configfile",
      "/w/NuGet.Config",
    ]);
  });
});
