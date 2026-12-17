// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");

function readCss(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
}

function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  expect(match, `expected rule for "${selector}"`).not.toBeNull();
  return match![1]!.replace(/\s+/g, " ").trim();
}

it("keeps window background image and glass intact when project colors are off (#10681)", () => {
  const css = readCss("workbench/Workbench.module.css");
  const body = ruleBody(css, ':global(:root[data-project-colors="off"]) .framed');
  expect(body).toContain("--project-gradient: none;");
  expect(body).not.toMatch(/\bbackground\s*:/);
});

it("softens tree row tint bands when a background image is active (#10681)", () => {
  const css = readCss("ui/Tree.module.css");
  const body = ruleBody(css, ":global(:root[data-background-image-scope]) .tinted::before");
  expect(body).toContain("var(--background-image-opacity");
  expect(body).toContain("color-mix(");
});

it("lets glassClear override surface blur in glass mode (#10681)", () => {
  const css = readCss("styles/BackgroundImage.module.css");
  expect(css).toContain(":global(:root[data-glass]) .surface.glassClear");
});

it.each([
  ["features/agents/Home.module.css", ".home"],
  ["features/agents/Session.module.css", ".session"],
  ["features/agents/Session.module.css", ".changes"],
  ["features/agents/Automations.module.css", ".editor"],
  ["features/agents/Observability.module.css", ".usageEditor"],
  ["features/agents/ParallelComparison.module.css", ".root"],
  ["features/agents/Swarm.module.css", ".panel"],
])("paints the window background image on %s %s (#10681)", (relPath, selector) => {
  const css = readCss(relPath);
  const body = ruleBody(css, selector);
  expect(body).toContain('composes: surface glassClear from "../../styles/BackgroundImage.module.css";');
  expect(body).toContain("--background-image-surface:");
  expect(body).toContain("background-color: var(--background-image-surface);");
  expect(body).not.toMatch(/\bbackground\s*:/);
});
