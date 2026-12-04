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

  it("ignores other URLs and malformed ones", () => {
    expect(osc7Directory("https://example.com/x")).toBeNull();
    expect(osc7Directory("not a url")).toBeNull();
    expect(osc7Directory("file://host/%E0%A4%A")).toBeNull();
  });
});
