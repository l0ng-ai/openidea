import { afterEach, expect, it } from "vitest";
import { blendConsoleBlack, buildTheme, readTerminalTheme } from "./theme";
import { windowsPtyOptions } from "./windowsPty";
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
