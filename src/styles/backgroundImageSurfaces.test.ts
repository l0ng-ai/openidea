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

it("keeps the agent tool cards clear over glass and the user bubble visible", () => {
  const css = readCss("features/agents/Session.module.css");
  expect(css).toContain('\n.toolCard {\n  composes: glassClear from "../../styles/BackgroundImage.module.css";');
  const bubble = ruleBody(css, ":global(:root[data-glass]) .user");
  expect(bubble).toContain("background: color-mix(in srgb, var(--bg-hover) 78%, transparent);");
  expect(bubble).toContain("border: 1px solid var(--border-strong);");
});

it("lets the commit message field show the glass surface behind its margin guide", () => {
  const css = readCss("features/vcs/CommitView.module.css");
  expect(ruleBody(css, ".message")).toContain("background-color: var(--bg-editor);");
  expect(ruleBody(css, ":global(:root[data-glass]) .message")).toContain("background-color: transparent;");
});

it("styles the chat file hover card as a glass popup", () => {
  const css = readCss("features/agents/ReferenceChip.module.css");
  const card = ruleBody(css, ":global(:root[data-glass]) .card");
  expect(card).toContain("background: var(--glass-popup-tint);");
  expect(card).toContain("backdrop-filter: var(--glass-filter);");
  expect(ruleBody(css, ":global(:root[data-glass]) .cardCode")).toContain("background: transparent;");
});

it("lets the settings window title bar show its glass frame", () => {
  const css = readCss("workbench/TitleBar.module.css");
  expect(ruleBody(css, ":global(:root[data-glass]) .dialogBar")).toContain("background: transparent;");
});

it("shows the glass frame on the welcome page", () => {
  const welcome = readCss("workbench/Welcome.module.css");
  expect(ruleBody(welcome, ":global(:root[data-glass]) .root")).toContain("background: transparent;");
  const view = readCss("features/welcome/Welcome.module.css");
  for (const selector of [".sidebar", ".content"]) {
    const body = ruleBody(view, `:global(:root[data-glass]) ${selector}`);
    expect(body).toContain("background: var(--glass-ui-tint);");
    expect(body).toContain("backdrop-filter: var(--glass-filter);");
  }
  expect(ruleBody(readCss("workbench/TitleBar.module.css"), ":global(:root[data-glass]) .minimal")).toContain(
    "background: transparent;",
  );
});

it("keeps selected tabs translucent over the glass image", () => {
  const tabs = readCss("ui/Tabs.module.css");
  expect(tabs).toContain("--tab-selected-bg: color-mix(in srgb, var(--bg-tab-selected) 62%, transparent);");
  expect(tabs).toContain("--tab-selected-bg: color-mix(in srgb, var(--bg-tab-selected-inactive) 55%, transparent);");
  const groupTabs = readCss("workbench/WindowGroupTabs.module.css");
  expect(groupTabs).toContain(":global(:root[data-glass]) .selected,");
  expect(groupTabs).toContain("background: var(--glass-ui-tint);");
  expect(groupTabs).toContain("backdrop-filter: var(--glass-filter);");
});

it("gives the settings window body a glass surface over its frame", () => {
  const css = readCss("features/settings/dialog/SettingsDialog.module.css");
  expect(ruleBody(css, ":global(:root[data-glass]) .window")).toContain("background: var(--glass-frame-tint);");
  expect(ruleBody(css, ":global(:root[data-glass]) .window")).not.toContain("backdrop-filter");
  const body = ruleBody(css, ":global(:root[data-glass]) .windowBody");
  expect(body).toContain("background: var(--glass-ui-tint);");
  expect(body).toContain("backdrop-filter: var(--glass-filter);");
});

it("gives the observability table headers the glass surface", () => {
  const css = readCss("features/agents/Observability.module.css");
  const header = ruleBody(css, ":global(:root[data-glass]) .table th");
  expect(header).toContain("background: transparent;");
  expect(header).toContain("backdrop-filter: var(--glass-filter);");
});

it("lets glass popups use the popup tint", () => {
  const css = readCss("styles/BackgroundImage.module.css");
  expect(css).toContain(":global(:root[data-glass]) .surface.glassPopup,");
  const popup = ruleBody(css, ":global(:root[data-glass]) .glassPopup");
  expect(popup).toContain("--background-image-surface: var(--glass-popup-tint);");
  expect(popup).toContain("background-color: var(--glass-popup-tint);");
  expect(popup).toContain("backdrop-filter: var(--glass-filter);");
});

it("paints the background image on notification balloons", () => {
  const css = readCss("ui/Feedback.module.css");
  const balloon = ruleBody(css, ".toastBalloon");
  expect(balloon).toContain('composes: surface glassPopup from "../styles/BackgroundImage.module.css";');
  expect(balloon).toContain("--background-image-surface: var(--bg-popup);");
  expect(balloon).toContain("--workbench-background-image: var(--background-image, none);");
  expect(ruleBody(css, ".toast")).toContain("background-color: var(--bg-popup);");
});

it("shows the background image on the start-up splash and project opening screen", () => {
  const splash = readCss("../public/splash.css");
  expect(splash).toContain("--splash-background-image");
  expect(splash).toContain("--splash-image-tint");
  expect(splash).toContain("--splash-frame-tint");
  expect(splash).toContain("--splash-border-size: var(--h-titlebar, 40px);");
  expect(splash).toContain("--splash-island-radius: var(--island-radius, 10px);");
  expect(splash).toContain("--splash-border-size: var(--h-titlebar, 32px);");
  expect(splash).toContain("--splash-island-radius: var(--island-radius, 8px);");
  const island = ruleBody(splash, ":root[data-splash-image] .splash-island");
  expect(island).toContain("inset: var(--splash-border-size, 40px);");
  expect(island).toContain("border-radius: var(--splash-island-radius, 10px);");
  const glass = ruleBody(splash, ":root[data-glass][data-splash-image] .splash-island");
  expect(glass).toContain("background-color: var(--glass-ui-tint");
  expect(glass).toContain("backdrop-filter: var(--glass-filter");
  expect(ruleBody(readCss("workbench/Workbench.module.css"), ".opening")).toContain(
    'composes: surface glassClear from "../styles/BackgroundImage.module.css";',
  );
});
