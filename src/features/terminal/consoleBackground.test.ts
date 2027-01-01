// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const rule = (file: string, selector: string) => {
  const css = readFileSync(resolve(import.meta.dirname, file), "utf8");
  return css.split(`\n${selector} {`)[1]!.split("}")[0];
};

it("fills the padding around a terminal with the console background", () => {
  expect(rule("Terminal.module.css", ".pane")).toContain("background: var(--bg-console);");
  expect(rule("sessionScreen.css", ".xterm .xterm-viewport")).toContain(
    "background-color: var(--xterm-surface, var(--bg-console))",
  );
  expect(rule("sessionScreen.css", ".xterm .xterm-scrollable-element")).toContain(
    "background-color: var(--xterm-surface, var(--bg-console))",
  );
  expect(rule("../run/Run.module.css", ".terminalConsole")).toContain("background: var(--bg-console);");
});

it("clears the xterm background inside a glass surface", () => {
  expect(rule("Terminal.module.css", ".pane")).toContain("--xterm-surface: var(--bg-console);");
  expect(rule("Terminal.module.css", ":global(:root[data-glass]) .pane")).toContain("--xterm-surface: transparent;");
  expect(rule("../run/Run.module.css", ":global(:root[data-glass]) .terminalConsole")).toContain(
    "--xterm-surface: transparent;",
  );
  expect(readFileSync(resolve(import.meta.dirname, "sessionScreen.css"), "utf8")).toContain(
    ".xterm {\n  background-color: var(--xterm-surface, var(--bg-console)) !important;",
  );
  expect(readFileSync(resolve(import.meta.dirname, "xtermInput.css"), "utf8")).toContain(
    "background-color: var(--xterm-surface, var(--bg-console)) !important;",
  );
});
