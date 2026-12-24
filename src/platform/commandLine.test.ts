import { describe, expect, it } from "vitest";
import { formatArgs, parseShellCommand, parseWindowsArgs, quotePath } from "./commandLine";

describe("parseWindowsArgs", () => {
  it("closes a quoted path after paired backslashes", () => {
    expect(parseWindowsArgs(String.raw`-dir "C:\Game Saves\\" -next ""`)).toEqual([
      "-dir",
      "C:\\Game Saves\\",
      "-next",
      "",
    ]);
  });

  it("keeps literal quotes and apostrophes in Windows profile arguments", () => {
    expect(parseWindowsArgs(String.raw`"a\"b" "say ""hello""" O'Brien`)).toEqual(['a"b', 'say "hello"', "O'Brien"]);
  });

  it("only treats spaces and tabs as Windows profile argument separators", () => {
    expect(parseWindowsArgs("left\u00a0right\t-next")).toEqual(["left\u00a0right", "-next"]);
  });

  it("round trips the arguments field's single quotes alongside native paths", () => {
    const values = ["", "C:\\My Games\\", "O'Brien", 'say "hello"'];
    expect(parseWindowsArgs(formatArgs(values), true)).toEqual(values);
    expect(parseWindowsArgs(String.raw`-project C:\repo\Game.sbproj`, true)).toEqual([
      "-project",
      String.raw`C:\repo\Game.sbproj`,
    ]);
  });
});

describe("parseShellCommand", () => {
  it("keeps Windows paths as typed", () => {
    expect(parseShellCommand(String.raw`C:\Windows\system32\cmd.exe`, true)).toEqual([
      String.raw`C:\Windows\system32\cmd.exe`,
    ]);
    expect(parseShellCommand(String.raw`C:\Windows\system32\cmd.exe /k C:\tools\init.bat`, true)).toEqual([
      String.raw`C:\Windows\system32\cmd.exe`,
      "/k",
      String.raw`C:\tools\init.bat`,
    ]);
  });

  it("takes an unquoted Windows path with spaces up to its executable", () => {
    expect(parseShellCommand(String.raw`C:\Program Files\PowerShell\7\pwsh.exe`, true)).toEqual([
      String.raw`C:\Program Files\PowerShell\7\pwsh.exe`,
    ]);
    expect(parseShellCommand(String.raw`C:\Program Files\Git\bin\bash.EXE --login -i`, true)).toEqual([
      String.raw`C:\Program Files\Git\bin\bash.EXE`,
      "--login",
      "-i",
    ]);
  });

  it("honours quotes", () => {
    expect(parseShellCommand(String.raw`"C:\Program Files\Git\bin\bash.exe" --login`, true)).toEqual([
      String.raw`C:\Program Files\Git\bin\bash.exe`,
      "--login",
    ]);
    expect(parseShellCommand(`/bin/zsh --login`, false)).toEqual(["/bin/zsh", "--login"]);
    expect(parseShellCommand(`"/Applications/My Shell/bin/fish" -l`, false)).toEqual([
      "/Applications/My Shell/bin/fish",
      "-l",
    ]);
    expect(parseShellCommand(String.raw`/bin/sh -c a\ b`, false)).toEqual(["/bin/sh", "-c", "a b"]);
  });

  it("is empty for an empty setting", () => {
    expect(parseShellCommand("  ", true)).toEqual([]);
    expect(parseShellCommand("", false)).toEqual([]);
  });
});

describe("quotePath", () => {
  it("leaves plain paths as they are", () => {
    expect(quotePath("/bin/zsh", false)).toBe("/bin/zsh");
    expect(quotePath(String.raw`C:\Windows\system32\cmd.exe`, true)).toBe(String.raw`C:\Windows\system32\cmd.exe`);
  });

  it("quotes paths with whitespace", () => {
    expect(quotePath("/Applications/My Shell/fish", false)).toBe(`"/Applications/My Shell/fish"`);
    expect(quotePath(String.raw`C:\Program Files\PowerShell\7\pwsh.exe`, true)).toBe(
      String.raw`"C:\Program Files\PowerShell\7\pwsh.exe"`,
    );
  });

  it.each([
    ["an apostrophe", "/opt/o'neil/zsh"],
    ["an apostrophe and a space", "/opt/o'neil tools/zsh"],
    ["a double quote", '/opt/5"/zsh'],
    ["a double quote and a space", '/opt/5" disk/zsh'],
    ["a backslash", String.raw`/opt/a\b/zsh`],
    ["a backslash before a quote", String.raw`/opt/a\"b c/zsh`],
    ["a dollar sign and a backtick", "/opt/$a `b/zsh"],
  ])("reads back a Unix path with %s", (_, path) => {
    expect(parseShellCommand(quotePath(path, false), false)).toEqual([path]);
  });

  it.each([
    ["an apostrophe", String.raw`C:\Users\O'Neil\pwsh.exe`],
    ["an apostrophe after a backslash", String.raw`C:\tools\'new'\pwsh.exe`],
    ["an apostrophe and a space", String.raw`C:\Users\Pat O'Neil\pwsh.exe`],
    ["a network share", String.raw`\\server\my share\pwsh.exe`],
  ])("reads back a Windows path with %s", (_, path) => {
    expect(parseShellCommand(quotePath(path, true), true)).toEqual([path]);
  });
});
