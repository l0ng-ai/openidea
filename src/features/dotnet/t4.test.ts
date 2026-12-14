import { describe, expect, it } from "vitest";
import { isT4Template, t4OutputPath } from "./t4";

describe("t4OutputPath", () => {
  it("takes the extension of the output directive", () => {
    expect(t4OutputPath("/p/Model.tt", '<#@ template language="C#" #>\n<#@ output extension=".cs" #>')).toBe(
      "/p/Model.cs",
    );
    expect(t4OutputPath("/p/Model.tt", "<#@ output encoding='utf-8' extension='.gen.cs' #>")).toBe("/p/Model.gen.cs");
    expect(t4OutputPath("/p/Model.TT", '<#@ OUTPUT Extension = "json" #>')).toBe("/p/Model.json");
  });

  it("writes .txt without an output directive or with an empty extension", () => {
    expect(t4OutputPath("/p/Model.tt", "plain <# x #>")).toBe("/p/Model.txt");
    expect(t4OutputPath("/p/Model.tt", '<#@ output extension="" #>')).toBe("/p/Model.txt");
  });

  it("ignores the file attribute, as dotnet-t4 does", () => {
    expect(t4OutputPath("/p/Model.tt", '<#@ output file="Generated/Order.cs" #>')).toBe("/p/Model.txt");
  });

  it("stays next to the template at the filesystem root and with Windows separators", () => {
    expect(t4OutputPath("/Model.tt", "")).toBe("/Model.txt");
    expect(t4OutputPath("C:\\p\\Model.tt", "")).toBe("C:\\p\\Model.txt");
  });

  it("keeps dots in the template name", () => {
    expect(t4OutputPath("/p/A.B.tt", '<#@ output extension=".sql" #>')).toBe("/p/A.B.sql");
  });

  it("only treats .tt files as runnable", () => {
    expect(isT4Template("/p/Model.tt")).toBe(true);
    expect(isT4Template("/p/Shared.ttinclude")).toBe(false);
  });
});
