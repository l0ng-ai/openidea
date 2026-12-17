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
      chatLineHeight: 1.4,
      chatSpacing: 12,
      dictationButton: true,
      readAloudVoice: "",
      readAloudSpeed: "normal",
      readRepliesAloud: false,
      thinking: "auto",
      toolCalls: "grouped",
      expandToolOutput: false,
      sendWith: "enter",
      whileRunning: "queue",
      newTaskApprovals: "bypass",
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
      mcpServers: {},
      mcpRegistryUrl: "",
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

  it("keeps valid layout choices and clamps the layout numbers", () => {
    const stored = validateSettings({ agents: { chatLineHeight: 1.7, chatSpacing: 20 } }).agents;
    expect(stored).toMatchObject({ chatLineHeight: 1.7, chatSpacing: 20 });
    const clamped = validateSettings({ agents: { chatLineHeight: 9, chatSpacing: 999 } }).agents;
    expect(clamped).toMatchObject({ chatLineHeight: 2.2, chatSpacing: 40 });
    expect(validateSettings({ agents: { chatLineHeight: 0.1 } }).agents.chatLineHeight).toBe(1.2);
    expect(validateSettings({ agents: { chatSpacing: 0 } }).agents.chatSpacing).toBe(4);
    expect(validateSettings({ agents: { chatSpacing: 20.6 } }).agents.chatSpacing).toBe(21);
    expect(validateSettings({ agents: { chatLineHeight: "wide", chatSpacing: "wide" } }).agents).toMatchObject({
      chatLineHeight: 1.4,
      chatSpacing: 12,
    });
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
        idleReleaseMinutes: 30,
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
      idleReleaseMinutes: 30,
      defaults: { claude: { model: "opus" }, codex: {} },
    });
    expect(validateSettings({ agents: { newTaskApprovals: "never" } }).agents.newTaskApprovals).toBe("bypass");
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
