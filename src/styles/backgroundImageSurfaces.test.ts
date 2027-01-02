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
  const match = css.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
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

it.each([
  ["features/terminal/Terminal.module.css", ".root", 'from "../../styles/BackgroundImage.module.css"'],
  ["features/terminal/Terminal.module.css", ".pane", 'from "../../styles/BackgroundImage.module.css"'],
  ["features/run/Run.module.css", ".console", 'from "../../styles/BackgroundImage.module.css"'],
  ["features/run/Run.module.css", ".terminalConsole", 'from "../../styles/BackgroundImage.module.css"'],
  ["features/agents/Composer.module.css", ".composer", 'from "../../styles/BackgroundImage.module.css"'],
  ["features/agents/Agents.module.css", ".taskSearch", 'from "../../styles/BackgroundImage.module.css"'],
  ["features/agents/Session.module.css", ".activityBar", 'from "../../styles/BackgroundImage.module.css"'],
  ["features/agents/Session.module.css", ".activityDrawer", 'from "../../styles/BackgroundImage.module.css"'],
  ["features/agents/Session.module.css", ".output", 'from "../../styles/BackgroundImage.module.css"'],
  ["features/agents/Session.module.css", ".terminalBlock", 'from "../../styles/BackgroundImage.module.css"'],
  ["features/agents/Session.module.css", ".toolCard", 'from "../../styles/BackgroundImage.module.css"'],
  ["features/agents/Session.module.css", ".toolCardHeader", 'from "../../styles/BackgroundImage.module.css"'],
  ["features/agents/Session.module.css", ".toolCardOutput", 'from "../../styles/BackgroundImage.module.css"'],
  ["features/agents/Session.module.css", ".inlineDiff", 'from "../../styles/BackgroundImage.module.css"'],
  ["features/agents/Session.module.css", ".inlineDiffHunk", 'from "../../styles/BackgroundImage.module.css"'],
  [
    "features/http-client/endpointsWindow/EndpointsView.module.css",
    ".request",
    'from "../../../styles/BackgroundImage.module.css"',
  ],
  ["features/http-client/HttpClient.module.css", ".toolbar", 'from "../../styles/BackgroundImage.module.css"'],
])("keeps %s %s clear over a glass surface", (relPath, selector, from) => {
  const body = ruleBody(readCss(relPath), selector);
  expect(body).toContain(`composes: glassClear ${from};`);
});

it("keeps the user message bubble visible over glass", () => {
  const bubble = ruleBody(readCss("features/agents/Session.module.css"), ":global(:root[data-glass]) .user");
  expect(bubble).toContain("background: color-mix(in srgb, var(--bg-hover) 78%, transparent);");
  expect(bubble).toContain("border: 1px solid var(--border-strong);");
});

it("lets glass popups use the popup tint", () => {
  const css = readCss("styles/BackgroundImage.module.css");
  const popup = ruleBody(css, ":global(:root[data-glass]) .glassPopup");
  expect(popup).toContain("--background-image-surface: var(--glass-popup-tint);");
  expect(popup).toContain("background-color: var(--glass-popup-tint);");
  expect(popup).toContain("backdrop-filter: var(--glass-filter);");
});

it("paints notification balloons over the glass popup surface, not an unblurred image", () => {
  const css = readCss("ui/Feedback.module.css");
  const balloon = ruleBody(css, ".toastBalloon");
  expect(balloon).toContain('composes: glassPopup from "../styles/BackgroundImage.module.css";');
  expect(balloon).not.toContain("surface");
  expect(balloon).not.toContain("--workbench-background-image");
  expect(ruleBody(css, ".toast")).toContain("background-color: var(--bg-popup);");
});

it("shows the background image on the project opening screen", () => {
  const body = ruleBody(readCss("workbench/Workbench.module.css"), ".opening");
  expect(body).toContain('composes: surface glassClear from "../styles/BackgroundImage.module.css";');
  expect(body).toContain("--workbench-background-image: var(--background-image, none);");
});
