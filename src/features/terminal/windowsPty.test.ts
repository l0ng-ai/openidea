import { afterEach, describe, expect, it } from "vitest";
import { blendConsoleBlack, buildTheme, readTerminalTheme } from "./theme";
import type { Terminal } from "@xterm/xterm";
import { windowsPtyOptions, withoutConsoleBlack } from "./windowsPty";
import { usePlatform } from "@/platform/platformInfo";
import { useRemote } from "@/platform/remote";

const initialPlatform = usePlatform.getState();
const initialRemote = useRemote.getState();
afterEach(() => {
  document.documentElement.removeAttribute("style");
  useRemote.setState(initialRemote);
  usePlatform.setState(initialPlatform);
});

it.each(["linux", "windows"])("does not apply the desktop build to a remote %s PTY", (os) => {
  usePlatform.setState({ os: "windows", windowsBuildNumber: 22631 });
  useRemote.setState({
    session: { os, host: "test", root: "/repo", target: { kind: "ssh", config: "test" }, commands: [] },
  });
  expect(windowsPtyOptions()).toEqual({ reflowCursorLine: false });
});

const theme = (tokens: Record<string, string>) => buildTheme((name) => tokens[name] ?? "");

it("draws the default ANSI black like a dark terminal background", () => {
  const dark = theme({ "--bg-console": "#191a1c", "--terminal-ansi-black": "#000000" });
  expect(blendConsoleBlack(dark).black).toBe("#191a1c");
  const custom = theme({ "--bg-console": "#191a1c", "--terminal-ansi-black": "#073642" });
  expect(blendConsoleBlack(custom).black).toBe("#073642");
  const light = theme({ "--bg-console": "#ffffff", "--terminal-ansi-black": "#000000" });
  expect(blendConsoleBlack(light).black).toBe("#000000");
});

it("blends the ANSI black only for terminals of a local Windows", () => {
  document.documentElement.style.setProperty("--bg-console", "#191a1c");
  document.documentElement.style.setProperty("--terminal-ansi-black", "#000000");
  usePlatform.setState({ os: "macos" });
  expect(readTerminalTheme().black).toBe("#000000");
  usePlatform.setState({ os: "windows" });
  expect(readTerminalTheme().black).toBe("#191a1c");
  useRemote.setState({
    session: { os: "linux", host: "test", root: "/repo", target: { kind: "ssh", config: "test" }, commands: [] },
  });
  expect(readTerminalTheme().black).toBe("#000000");
});

describe("the console black of Windows 10's PowerShell (#15280)", () => {
  const term = (background: string, type = "normal") =>
    ({ buffer: { active: { type } }, options: { theme: { background } } }) as unknown as Terminal;
  const typed = "PS C:\\> \x1b[37;40m123\x1b[40m ..\x1b[m";

  it("is left out on a light terminal", () => {
    usePlatform.setState({ os: "windows", windowsBuildNumber: 19044 });
    const light = term("#ffffff");
    expect(withoutConsoleBlack(light, typed)).toBe("PS C:\\> \x1b[37;49m123\x1b[49m ..\x1b[m");
    // 40 in the 256 colour palette and in an RGB colour; other sequences and text.
    const others = "\x1b[38;5;40m\x1b[48;5;40;1m\x1b[48;2;40;40;40m\x1b[4;30;47m\x1b[40C 40m";
    expect(withoutConsoleBlack(light, others)).toBe(others);
    expect(withoutConsoleBlack(light, "\x1b[38;5;40;40m")).toBe("\x1b[38;5;40;49m");
  });

  it("stays on dark terminals, in full-screen programs, on Windows 11 and elsewhere", () => {
    usePlatform.setState({ os: "windows", windowsBuildNumber: 19044 });
    expect(withoutConsoleBlack(term("#191a1c"), typed)).toBe(typed);
    expect(withoutConsoleBlack(term("#ffffff", "alternate"), typed)).toBe(typed);
    usePlatform.setState({ windowsBuildNumber: 22631 });
    expect(withoutConsoleBlack(term("#ffffff"), typed)).toBe(typed);
    usePlatform.setState({ os: "linux", windowsBuildNumber: null });
    expect(withoutConsoleBlack(term("#ffffff"), typed)).toBe(typed);
  });
});
