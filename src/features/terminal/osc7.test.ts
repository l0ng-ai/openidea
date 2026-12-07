import { describe, expect, it } from "vitest";
import { osc7Directory } from "./osc7";

describe("osc7Directory", () => {
  it("keeps POSIX directories", () => {
    expect(osc7Directory("file://host/home/me/my%20repo")).toBe("/home/me/my repo");
  });

  it("drops the URL slash before a Windows drive", () => {
    expect(osc7Directory("file://host/C:/Users/me/my%20repo")).toBe("C:/Users/me/my repo");
    expect(osc7Directory("file://host/D:")).toBe("D:");
    expect(osc7Directory("file://host/CD:/x")).toBe("/CD:/x");
  });

  it("keeps #, ? and % in directory names", () => {
    // As the shell integration prints them.
    expect(osc7Directory("file://host/code/C%23/Demo")).toBe("/code/C#/Demo");
    expect(osc7Directory("file://host/code/100%25%20done")).toBe("/code/100% done");
    expect(osc7Directory("file://host/C%3A/Users/me/C%23")).toBe("C:/Users/me/C#");
    // As shells and tools that don't encode print them.
    expect(osc7Directory("file://host/code/C#/Demo")).toBe("/code/C#/Demo");
    expect(osc7Directory("file://host/code/what?")).toBe("/code/what?");
    expect(osc7Directory("file://host/code/100% done")).toBe("/code/100% done");
    expect(osc7Directory("file://host/code/50%")).toBe("/code/50%");
    expect(osc7Directory("file:///code/café 中文")).toBe("/code/café 中文");
  });

  it("ignores other URLs and malformed ones", () => {
    expect(osc7Directory("https://example.com/x")).toBeNull();
    expect(osc7Directory("not a url")).toBeNull();
    expect(osc7Directory("file://host/%E0%A4%A")).toBeNull();
  });
});
