// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const read = (file: string) => readFileSync(resolve(import.meta.dirname, file), "utf8");

it("uses the console background for terminal padding and xterm scrollback", () => {
  expect(read("Terminal.module.css")).toContain("background: var(--bg-console, var(--bg-island, var(--bg-app)));");
  expect(read("sessionScreen.css")).toContain(
    "background-color: var(--bg-console, var(--bg-island, var(--bg-app))) !important;",
  );
});
