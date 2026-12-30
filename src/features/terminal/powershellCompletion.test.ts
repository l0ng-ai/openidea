import { describe, expect, it } from "vitest";
import { parsePowerShellCompletion } from "./powershellCompletion";

const reply = (...lines: string[]) => btoa(String.fromCharCode(...new TextEncoder().encode(lines.join("\n"))));

describe("parsePowerShellCompletion", () => {
  it("continues a parameter, or replaces one typed in another case", () => {
    const row = "ParameterName\t-Recurse\tRecurse\t[switch] Recurse";
    expect(parsePowerShellCompletion(reply("ls -Rec", "3", "4", row))).toEqual({
      line: "ls -Rec",
      typed: 4,
      items: [{ name: "-Recurse", kind: "argument", description: "[switch] Recurse", input: "urse" }],
    });
    expect(parsePowerShellCompletion(reply("ls -rec", "3", "4", row)).items[0]!.input).toBe(
      "\x7f".repeat(4) + "-Recurse",
    );
  });

  it("replaces a path as PowerShell writes it and goes on in a folder", () => {
    const { typed, items } = parsePowerShellCompletion(
      reply(
        "cat src/m",
        "4",
        "5",
        "ProviderItem\t.\\src\\main.ts\tmain.ts\t",
        "ProviderContainer\t.\\src\\mod\tmod\t",
        "ProviderContainer\t'.\\src\\my città'\tmy città\t",
      ),
    );
    expect(typed).toBe(1);
    expect(items.map((i) => [i.name, i.kind, i.input.replaceAll("\x7f", "")])).toEqual([
      ["main.ts", "file", ".\\src\\main.ts"],
      ["mod", "directory", ".\\src\\mod\\"],
      ["my città", "directory", "'.\\src\\my città'"],
    ]);
    expect(items[0]!.input).toMatch(/^\x7f{5}\./);
  });

  it("offers nothing when the word goes on after the cursor", () => {
    expect(parsePowerShellCompletion(reply("ls a", "3", "5", "Command\tabc\tabc\t")).items).toEqual([]);
  });
});
