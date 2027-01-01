import { fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { PageContext } from "../components/context";
import { validateSettings } from "../model/schema";
import { openSettings, stagedValue, useSettingsDialog } from "../model/staging";
import { OptionsPage } from "../pages/OptionsPage";
import { TOOLS_PAGES } from "../pages/tools";

describe("agent chat settings", () => {
  it("defaults every meter but the cost to on and keeps stored values", () => {
    expect(validateSettings({}).agents).toEqual({
      showContextUsage: true,
      showWorkTime: true,
      showUsageLimits: true,
      showCost: false,
      showClaudeStatusLine: false,
      smoothText: true,
      conversationWidth: "normal",
      optimizePromptButton: true,
      dictationButton: true,
      readAloudVoice: "",
      readAloudSpeed: "normal",
      readRepliesAloud: false,
      thinking: "auto",
      toolCalls: "grouped",
      expandToolOutput: false,
      sendWith: "enter",
      whileRunning: "queue",
      attachOpenFile: true,
      newTaskApprovals: "bypass",
      reviewEdits: false,
      networkRetryWindow: "1h",
      resumeInterrupted: "ask",
      confirmTerminateOnClose: true,
      idleReleaseMinutes: 5,
      chatUseUiFont: true,
      chatFontFamily: "Inter",
      chatFontFallback: "",
      chatFontSize: 13,
      codeUseDefaultFont: true,
      codeFontFamily: "JetBrains Mono",
      codeFontFallback: "",
      codeFontSize: 13,
      defaults: {},
      customModels: {},
      mcpServers: {},
      mcpRegistryUrl: "",
      defaultAgent: "",
      skills: {},
      memory: {
        providers: {},
      },
      plugins: {
        marketplaces: [],
        entries: {},
      },
      automations: {
        autoStartService: false,
        keepAliveInBackground: true,
        keepRemoteDaemonAlive: true,
        preventSleep: "ac",
        misfirePolicy: "runOnce",
        autoCleanWorktrees: true,
        maxDirtyWorktrees: 5,
      },
      swarm: { machines: {}, memberModels: {}, memberEfforts: {} },
      observability: {
        enabled: true,
        deadWeightMinSessions: 3,
        otlpEndpoint: "",
        otlpHeaders: {},
      },
      statusBar: { show: true, onlyWhenActive: false, scope: "current" },
      placement: { topMenu: "current", panel: "current" },
      navigation: { click: "window", followWorktree: true },
      panel: { scope: "all" },
    });
    const stored = validateSettings({
      agents: { showUsageLimits: false, showCost: true, showWorkTime: "no", conversationWidth: "wide" },
    }).agents;
    expect(stored).toMatchObject({
      showContextUsage: true,
      showWorkTime: true,
      showUsageLimits: false,
      showCost: true,
      showClaudeStatusLine: false,
      conversationWidth: "wide",
    });
    expect(validateSettings({ agents: { conversationWidth: "huge" } }).agents.conversationWidth).toBe("normal");
    const fonts = validateSettings({
      agents: { chatUseUiFont: false, chatFontFamily: "Maple Mono NF CN", chatFontSize: 16, codeFontSize: 999 },
    }).agents;
    expect(fonts).toMatchObject({ chatUseUiFont: false, chatFontFamily: "Maple Mono NF CN", chatFontSize: 16 });
    expect(fonts.codeFontSize).toBe(72);
  });

  it("keeps the Claude status line enabled and falls back to the default for invalid values", () => {
    expect(validateSettings({ agents: { showClaudeStatusLine: true } }).agents.showClaudeStatusLine).toBe(true);
    for (const showClaudeStatusLine of ["true", 1, null]) {
      expect(validateSettings({ agents: { showClaudeStatusLine } }).agents.showClaudeStatusLine).toBe(false);
    }
  });

  it("offers the Claude Code status line only in global settings", () => {
    const page = TOOLS_PAGES.find((p) => p.id === "agents.chat")!;
    expect(page.projectScope).not.toBe(true);
    openSettings(page.id);
    render(
      createElement(
        PageContext.Provider,
        { value: { pageId: page.id, scope: "global" } },
        createElement(OptionsPage, { spec: page }),
      ),
    );
    const toggle = screen.getByRole("checkbox", { name: "Show Claude Code status line" });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    const state = useSettingsDialog.getState();
    expect(stagedValue(state, "global", "agents.showClaudeStatusLine")).toBe(true);
    expect(stagedValue(state, "project", "agents.showClaudeStatusLine")).toBe(false);
  });

  it("keeps the voice choices and drops invalid ones", () => {
    const stored = validateSettings({
      agents: { dictationButton: false, readAloudVoice: "Kanya", readAloudSpeed: "faster", readRepliesAloud: true },
    }).agents;
    expect(stored).toMatchObject({
      dictationButton: false,
      readAloudVoice: "Kanya",
      readAloudSpeed: "faster",
      readRepliesAloud: true,
    });
    const invalid = validateSettings({
      agents: { readAloudSpeed: "warp", readAloudVoice: 3, readRepliesAloud: "yes" },
    }).agents;
    expect(invalid).toMatchObject({ readAloudSpeed: "normal", readAloudVoice: "", readRepliesAloud: false });
  });

  it("keeps the default agent pin and validates the web server block", () => {
    expect(validateSettings({ agents: { defaultAgent: "codex" } }).agents.defaultAgent).toBe("codex");
    expect(validateSettings({ agents: { defaultAgent: 42 } }).agents.defaultAgent).toBe("");
    expect(validateSettings({ agents: { defaultAgent: "  opencode  " } }).agents.defaultAgent).toBe("opencode");

    // Unset listener options stay unset: the backend applies its own defaults.
    expect(validateSettings({}).webServer).toEqual({ username: "", password: "", token: "", port: null, host: null });
    const stored = validateSettings({ webServer: { port: 9000, host: "0.0.0.0", token: "abc" } }).webServer;
    expect(stored).toEqual({ username: "", password: "", token: "abc", port: 9000, host: "0.0.0.0" });
    const invalid = validateSettings({ webServer: { port: "x", username: null } }).webServer;
    expect(invalid).toEqual({ username: "", password: "", token: "", port: null, host: null });
  });

  it("defaults the status bar and placement settings, keeping only valid choices", () => {
    expect(validateSettings({}).agents.statusBar).toEqual({ show: true, onlyWhenActive: false, scope: "current" });
    expect(validateSettings({}).agents.placement).toEqual({ topMenu: "current", panel: "current" });
    expect(validateSettings({}).agents.navigation).toEqual({ click: "window", followWorktree: true });
    expect(validateSettings({}).agents.panel).toEqual({ scope: "all" });
    // Invalid enum values fall back to the defaults, never crash.
    const invalid = validateSettings({
      agents: { navigation: { click: "teleport" }, panel: { scope: "galaxy" } },
    } as never).agents;
    expect(invalid.navigation).toEqual({ click: "window", followWorktree: true });
    expect(invalid.panel).toEqual({ scope: "all" });
    const stored = validateSettings({
      agents: {
        statusBar: { show: false, onlyWhenActive: true, scope: "all" },
        placement: { topMenu: "current", panel: "current" },
      },
    }).agents;
    expect(stored.statusBar).toEqual({ show: false, onlyWhenActive: true, scope: "all" });
    expect(stored.placement).toEqual({ topMenu: "current", panel: "current" });
    const bad = validateSettings({
      agents: { statusBar: { show: "yes", scope: "world" }, placement: { topMenu: "middle", panel: "bottom" } },
    }).agents;
    expect(bad.statusBar).toEqual({ show: true, onlyWhenActive: false, scope: "current" });
    expect(bad.placement).toEqual({ topMenu: "current", panel: "current" });
  });

  it("keeps valid chat choices and per-agent defaults", () => {
    const stored = validateSettings({
      agents: {
        thinking: "collapsed",
        toolCalls: "nope",
        sendWith: "modEnter",
        attachOpenFile: false,
        newTaskApprovals: "ask",
        networkRetryWindow: "4h",
        resumeInterrupted: "window",
        confirmTerminateOnClose: false,
        idleReleaseMinutes: 30,
        defaults: { claude: { model: "opus", effort: 3 }, codex: "x" },
        customModels: { codex: ["relay/glm-6", 3], claude: "x" },
      },
    }).agents;
    expect(stored).toMatchObject({
      thinking: "collapsed",
      toolCalls: "grouped",
      sendWith: "modEnter",
      attachOpenFile: false,
      newTaskApprovals: "ask",
      networkRetryWindow: "4h",
      resumeInterrupted: "window",
      confirmTerminateOnClose: false,
      idleReleaseMinutes: 30,
      defaults: { claude: { model: "opus" }, codex: {} },
      customModels: { codex: ["relay/glm-6"], claude: [] },
    });
    expect(validateSettings({ agents: { newTaskApprovals: "never" } }).agents.newTaskApprovals).toBe("bypass");
    expect(validateSettings({ agents: { reviewEdits: true } }).agents.reviewEdits).toBe(true);
    expect(validateSettings({ agents: { reviewEdits: "yes" } }).agents.reviewEdits).toBe(false);
    expect(validateSettings({ agents: { networkRetryWindow: "99h" } }).agents.networkRetryWindow).toBe("1h");
    expect(validateSettings({ agents: { resumeInterrupted: "always" } }).agents.resumeInterrupted).toBe("ask");
    expect(validateSettings({ agents: { idleReleaseMinutes: 0 } }).agents.idleReleaseMinutes).toBe(0);
    expect(validateSettings({ agents: { idleReleaseMinutes: -1 } }).agents.idleReleaseMinutes).toBe(0);
    expect(validateSettings({ agents: { idleReleaseMinutes: 1440 } }).agents.idleReleaseMinutes).toBe(1440);
    expect(validateSettings({ agents: { idleReleaseMinutes: 5000 } }).agents.idleReleaseMinutes).toBe(1440);
    expect(validateSettings({ agents: { idleReleaseMinutes: 12.6 } }).agents.idleReleaseMinutes).toBe(13);
    expect(validateSettings({ agents: { idleReleaseMinutes: "off" } }).agents.idleReleaseMinutes).toBe(5);
    expect(
      validateSettings({
        agents: {
          automations: {
            autoStartService: true,
            preventSleep: "always",
            misfirePolicy: "skip",
            maxDirtyWorktrees: 120,
          },
        },
      }).agents.automations,
    ).toEqual({
      autoStartService: true,
      keepAliveInBackground: true,
      keepRemoteDaemonAlive: true,
      preventSleep: "always",
      misfirePolicy: "skip",
      autoCleanWorktrees: true,
      maxDirtyWorktrees: 50,
    });
  });
});

describe("swarm settings", () => {
  it("keeps machines with this computer on by default and others only when turned on", () => {
    const { swarm } = validateSettings({
      agents: {
        swarm: {
          machines: {
            local: { parallel: 99 },
            legacy: { enabled: true, parallel: 3 },
            b1: { parallel: 2, excludedAgents: ["gemini", 3], remoteRepoPath: " /srv/repos/app " },
          },
          memberModels: { codex: " gpt-5 ", claude: "" },
          memberEfforts: { codex: " high ", claude: "" },
        },
      },
    }).agents;
    expect(swarm).toEqual({
      machines: {
        local: { enabled: true, parallel: 32 },
        legacy: { enabled: true, parallel: 3 },
        b1: { enabled: false, parallel: 2, excludedAgents: ["gemini"], remoteRepoPath: "/srv/repos/app" },
      },
      memberModels: { codex: "gpt-5" },
      memberEfforts: { codex: "high" },
    });
  });

  it("strips secret-bearing header names from observability.otlpHeaders", () => {
    const { observability } = validateSettings({
      agents: {
        observability: {
          otlpEndpoint: "http://127.0.0.1:4318/v1/traces",
          otlpHeaders: {
            Authorization: "Bearer secret",
            "X-API-Key": "k",
            "X-Tenant": "acme",
          },
        },
      },
    }).agents;
    expect(observability.otlpHeaders).toEqual({ "X-Tenant": "acme" });
  });
});
