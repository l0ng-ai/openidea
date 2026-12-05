import { describe, expect, it } from "vitest";
import { validateSettings } from "../model/schema";

describe("agent chat settings", () => {
  it("defaults every meter but the cost to on and keeps stored values", () => {
    expect(validateSettings({}).agents).toEqual({
      showContextUsage: true,
      showWorkTime: true,
      showUsageLimits: true,
      showCost: false,
      smoothText: true,
      fitWindowWidth: false,
      thinking: "auto",
      toolCalls: "grouped",
      expandToolOutput: false,
      sendWith: "enter",
      whileRunning: "queue",
      newTaskApprovals: "bypass",
      networkRetryWindow: "1h",
      resumeInterrupted: "ask",
      confirmTerminateOnClose: true,
      chatUseUiFont: true,
      chatFontFamily: "Inter",
      chatFontFallback: "",
      chatFontSize: 13,
      codeUseDefaultFont: true,
      codeFontFamily: "JetBrains Mono",
      codeFontFallback: "",
      codeFontSize: 13,
      defaults: {},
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
      statusBar: { show: true, onlyWhenActive: false, scope: "current" },
      placement: { topMenu: "left-before-project", panel: "left" },
      navigation: { click: "window", followWorktree: true },
      panel: { scope: "all" },
    });
    const stored = validateSettings({
      agents: { showUsageLimits: false, showCost: true, showWorkTime: "no", fitWindowWidth: true },
    }).agents;
    expect(stored).toMatchObject({
      showContextUsage: true,
      showWorkTime: true,
      showUsageLimits: false,
      showCost: true,
      fitWindowWidth: true,
    });
    expect(validateSettings({ agents: { fitWindowWidth: "yes" } }).agents.fitWindowWidth).toBe(false);
    const fonts = validateSettings({
      agents: { chatUseUiFont: false, chatFontFamily: "Maple Mono NF CN", chatFontSize: 16, codeFontSize: 999 },
    }).agents;
    expect(fonts).toMatchObject({ chatUseUiFont: false, chatFontFamily: "Maple Mono NF CN", chatFontSize: 16 });
    expect(fonts.codeFontSize).toBe(72);
  });

  it("keeps the default agent pin and validates the web server block", () => {
    expect(validateSettings({ agents: { defaultAgent: "codex" } }).agents.defaultAgent).toBe("codex");
    expect(validateSettings({ agents: { defaultAgent: 42 } }).agents.defaultAgent).toBe("");
    expect(validateSettings({ agents: { defaultAgent: "  opencode  " } }).agents.defaultAgent).toBe("opencode");

    expect(validateSettings({}).webServer).toEqual({
      username: "user",
      password: "user",
      token: "",
      port: 8080,
      host: "127.0.0.1",
    });
    const stored = validateSettings({ webServer: { port: 9000, host: "0.0.0.0", token: "abc" } }).webServer;
    expect(stored).toEqual({ username: "user", password: "user", token: "abc", port: 9000, host: "0.0.0.0" });
    const invalid = validateSettings({ webServer: { port: "x", username: null } }).webServer;
    expect(invalid).toEqual({ username: "user", password: "user", token: "", port: 8080, host: "127.0.0.1" });
    expect(validateSettings({ webServer: { port: 99999 } }).webServer.port).toBe(65535);
  });

  it("defaults the status bar and placement settings, keeping only valid choices", () => {
    expect(validateSettings({}).agents.statusBar).toEqual({ show: true, onlyWhenActive: false, scope: "current" });
    expect(validateSettings({}).agents.placement).toEqual({ topMenu: "left-before-project", panel: "left" });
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
    expect(bad.placement).toEqual({ topMenu: "left-before-project", panel: "left" });
  });

  it("keeps valid chat choices and per-agent defaults", () => {
    const stored = validateSettings({
      agents: {
        thinking: "collapsed",
        toolCalls: "nope",
        sendWith: "modEnter",
        newTaskApprovals: "ask",
        networkRetryWindow: "4h",
        resumeInterrupted: "window",
        confirmTerminateOnClose: false,
        defaults: { claude: { model: "opus", effort: 3 }, codex: "x" },
      },
    }).agents;
    expect(stored).toMatchObject({
      thinking: "collapsed",
      toolCalls: "grouped",
      sendWith: "modEnter",
      newTaskApprovals: "ask",
      networkRetryWindow: "4h",
      resumeInterrupted: "window",
      confirmTerminateOnClose: false,
      defaults: { claude: { model: "opus" }, codex: {} },
    });
    expect(validateSettings({ agents: { newTaskApprovals: "never" } }).agents.newTaskApprovals).toBe("bypass");
    expect(validateSettings({ agents: { networkRetryWindow: "99h" } }).agents.networkRetryWindow).toBe("1h");
    expect(validateSettings({ agents: { resumeInterrupted: "always" } }).agents.resumeInterrupted).toBe("ask");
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
