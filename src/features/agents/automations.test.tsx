import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  AgentAutomation_Serialize,
  AgentConfigOption,
  AgentProvider,
  AgentTask,
  AutomationRun_Serialize,
  AutomationSnapshot_Serialize,
} from "@/bindings";
import { useProject } from "@/platform/project";
import { disableRemote, enableRemote } from "@/platform/remote";
import { closeSettings, openSettings, useSettingsDialog } from "@/features/settings/model/staging";
import feedbackStyles from "@/ui/Feedback.module.css";
import { maybeEditorService, provideEditorService, type EditorService } from "@/workbench/contributions";
import { AUTOMATIONS_KEY, AUTOMATIONS_KIND, automationRunTone } from "./model";
import { AutomationDialog } from "./AutomationDialog";
import { AutomationsEditor } from "./AutomationsEditor";
import { AutomationsSettingsPage } from "./AutomationsSettingsPage";
import { useAgents } from "./store";
import {
  EMPTY_AUTOMATION_SNAPSHOT,
  automatedTaskVisible,
  closeAutomationDialog,
  compareAutomationsBySchedule,
  describeTrigger,
  formatLoopInterval,
  latestAutomatedTaskIds,
  openAutomationDialog,
  parseIntervalSeconds,
  parseScheduleSlashCommand,
  previewTriggerBrowser,
  setAutomationsTab,
  useAutomations,
  type AutomationsBackend,
} from "./automationsModel";

vi.mock("@/workbench/messages", () => ({
  confirm: vi.fn(async () => true),
  confirmChecked: vi.fn(async () => ({ checked: false })),
  showError: vi.fn(async () => {}),
}));

function makeTask(id: string, status: AgentTask["status"], automated = true): AgentTask {
  return {
    id,
    title: id,
    provider: "claude",
    status,
    isolation: "worktree",
    model: "claude-sonnet-4.6",
    cwd: "/repo",
    branch: "auto/triage",
    base: "main",
    baseCommit: null,
    error: null,
    createdMs: 1_000,
    updatedMs: 2_000,
    config: [],
    commands: [],
    usage: null,
    queue: [],
    mcpOverrides: {},
    skillOverrides: {},
    automation: automated
      ? {
          automationId: "auto-1",
          automationName: "Morning PR Triage",
          runId: "run-1",
          runNumber: 1,
          triggerSummary: "Weekdays · 09:00",
        }
      : null,
  };
}

function makeMockBackend(initial?: Partial<AutomationSnapshot_Serialize>): {
  backend: AutomationsBackend;
  state: AutomationSnapshot_Serialize;
} {
  const state: AutomationSnapshot_Serialize = {
    ...structuredClone(EMPTY_AUTOMATION_SNAPSHOT),
    ...initial,
  };
  let autoStartService = false;
  const backend: AutomationsBackend = {
    snapshot: vi.fn(async () => structuredClone(state)),
    setAutoStartService: vi.fn(async (enabled: boolean) => {
      autoStartService = enabled;
      state.host.bootServiceRegistered = autoStartService && state.host.activeSchedules > 0;
    }),
    save: vi.fn(async (input) => {
      const auto: AgentAutomation_Serialize = {
        id: input.id ?? `auto-${state.automations.length + 1}`,
        name: input.name,
        enabled: input.enabled,
        prompt: input.prompt,
        workspace:
          input.workspace.kind === "chatOnly"
            ? { kind: "chatOnly" }
            : {
                kind: "project",
                root: input.workspace.root,
                isolation: input.workspace.isolation ?? "worktree",
                base: input.workspace.base ?? null,
                autoCleanWorktree: input.workspace.autoCleanWorktree ?? true,
              },
        continuity: input.continuity ?? "newTask",
        lastTaskId: null,
        provider: input.provider,
        config: input.config ?? [],
        permissions: input.permissions ?? "assisted",
        mcpOverrides: input.mcpOverrides ?? {},
        skillOverrides: input.skillOverrides ?? {},
        memoryOverrides: input.memoryOverrides ?? null,
        trigger: input.trigger,
        allowAgentSchedule: input.allowAgentSchedule ?? false,
        misfirePolicy: input.misfirePolicy ?? null,
        disableAfterMs: input.disableAfterMs ?? null,
        maxRuns: input.maxRuns ?? null,
        nextRunMs: input.enabled ? Date.now() + 3_600_000 : null,
        runCount: 0,
        unreadRuns: 0,
        createdMs: Date.now(),
        updatedMs: Date.now(),
      };
      const idx = state.automations.findIndex((a) => a.id === auto.id);
      if (idx >= 0) state.automations[idx] = auto;
      else state.automations.unshift(auto);
      state.host.activeSchedules = state.automations.filter((a) => a.enabled && a.trigger.kind !== "manual").length;
      state.host.bootServiceRegistered = autoStartService && state.host.activeSchedules > 0;
      return auto;
    }),
    setEnabled: vi.fn(async (id, enabled) => {
      const found = state.automations.find((a) => a.id === id)!;
      found.enabled = enabled;
      state.host.activeSchedules = state.automations.filter((a) => a.enabled && a.trigger.kind !== "manual").length;
      state.host.bootServiceRegistered = autoStartService && state.host.activeSchedules > 0;
      return structuredClone(found);
    }),
    remove: vi.fn(async (id) => {
      state.automations = state.automations.filter((a) => a.id !== id);
      state.host.activeSchedules = state.automations.filter((a) => a.enabled && a.trigger.kind !== "manual").length;
      return null;
    }),
    runNow: vi.fn(async (id) => {
      const found = state.automations.find((a) => a.id === id)!;
      found.runCount += 1;
      const run: AutomationRun_Serialize = {
        id: `run-${found.runCount}`,
        automationId: found.id,
        automationName: found.name,
        runNumber: found.runCount,
        taskId: null,
        projectRoot: "/repo",
        provider: found.provider,
        origin: { kind: "manual" },
        status: "completed",
        startedMs: Date.now(),
        finishedMs: Date.now(),
        error: null,
        unread: true,
        added: 4,
        removed: 1,
        branch: "auto/triage",
        worktreeCleaned: false,
      };
      state.runs.unshift(run);
      state.host.unreadRuns = state.runs.filter((r) => r.unread).length;
      return run;
    }),
    pauseAll: vi.fn(async () => {
      let count = 0;
      for (const a of state.automations) {
        if (a.enabled) {
          a.enabled = false;
          count += 1;
        }
      }
      state.host.activeSchedules = 0;
      state.host.bootServiceRegistered = false;
      return count;
    }),
    markRead: vi.fn(async (runId) => {
      for (const r of state.runs) {
        if (!runId || r.id === runId) r.unread = false;
      }
      state.host.unreadRuns = state.runs.filter((r) => r.unread).length;
      return null;
    }),
    previewSchedule: vi.fn(async (trigger, count) => previewTriggerBrowser(trigger, Date.now(), count)),
    exportMarkdown: vi.fn(
      async (id) => `---\nversion: 1\nid: ${id}\nname: "Exported"\nschedule:\n  kind: manual\n---\n\nRun checks.\n`,
    ),
    importMarkdown: vi.fn(async (_md, chatOnly, provider) =>
      backend.save({
        name: "Imported Triage",
        enabled: false,
        prompt: { text: "Check CI", files: [], images: [] },
        workspace: chatOnly ? { kind: "chatOnly" } : { kind: "project", root: "/repo", isolation: "worktree" },
        provider,
        trigger: { kind: "weekdays", hour: 9, minute: 0, timeZone: "local" },
      }),
    ),
    createSessionSchedule: vi.fn(async (input) => ({
      id: "ssched-1",
      taskId: input.taskId,
      projectRoot: "/repo",
      prompt: input.prompt,
      kind: input.kind,
      paused: false,
      nextRunMs: Date.now() + 60_000,
      runs: 0,
      createdMs: Date.now(),
    })),
    setSessionSchedulePaused: vi.fn(),
    deleteSessionSchedule: vi.fn(),
    runSessionScheduleNow: vi.fn(),
  };
  return { backend, state };
}

afterEach(() => {
  closeAutomationDialog();
  setAutomationsTab("schedules");
  useAutomations.setState({
    loaded: false,
    focusAutomationId: null,
    focusSeq: 0,
    snapshot: structuredClone(EMPTY_AUTOMATION_SNAPSHOT),
  });
  useAgents.setState({
    providers: [],
    modelCatalogs: new Map(),
    modelRequests: new Set(),
    modelRequestTargets: new Map(),
  });
});

describe("automation run tones", () => {
  it.each([
    ["completed", "success"],
    ["needsInput", "warning"],
    ["failed", "danger"],
    ["running", "neutral"],
    ["cancelled", "neutral"],
  ] as const)("maps %s runs to %s", (status, tone) => {
    expect(automationRunTone(status)).toBe(tone);
  });
});

describe("Agent Automations model & UI", () => {
  it("parses interval units, clamps minimum 10s, and parses /loop, /after, and /automate slash commands", () => {
    expect(parseIntervalSeconds("5s")).toBe(10);
    expect(parseIntervalSeconds("10m")).toBe(600);
    expect(parseIntervalSeconds("2h")).toBe(7200);
    expect(parseIntervalSeconds("1d")).toBe(86_400);
    expect(parseIntervalSeconds("invalid")).toBeNull();
    expect(formatLoopInterval(600)).toBe("10m");
    expect(formatLoopInterval(7200)).toBe("2h");

    expect(parseScheduleSlashCommand("/loop 15m check CI status")).toEqual({
      kind: "loop",
      intervalSecs: 900,
      prompt: "check CI status",
    });
    expect(parseScheduleSlashCommand("/after 2h run nightly suite")).toEqual({
      kind: "sendLater",
      delaySecs: 7200,
      prompt: "run nightly suite",
    });
    expect(parseScheduleSlashCommand("/automate summarize PRs")).toEqual({
      kind: "automate",
      prompt: "summarize PRs",
    });
    expect(parseScheduleSlashCommand("/help")).toBeNull();
  });

  it("evaluates 5-field cron expressions and rejects invalid expressions or timezones", () => {
    const baseMs = Date.parse("2026-11-30T16:30:00Z"); // Mon 08:30 PST
    const hits = previewTriggerBrowser(
      { kind: "cron", expression: "0 9,15 * * MON-FRI", timeZone: "America/Los_Angeles" },
      baseMs,
      3,
    );
    expect(hits).toHaveLength(3);
    expect(hits[0]!).toBeLessThan(hits[1]!);
    expect(hits[1]!).toBeLessThan(hits[2]!);

    expect(() =>
      previewTriggerBrowser({ kind: "cron", expression: "99 9 * * *", timeZone: "UTC" }, baseMs, 1),
    ).toThrow();
    expect(() =>
      previewTriggerBrowser({ kind: "cron", expression: "5/15 9 * * *", timeZone: "UTC" }, baseMs, 1),
    ).toThrow(/Step values require/);
    expect(() =>
      previewTriggerBrowser({ kind: "cron", expression: "0 9 * * *", timeZone: "Mars/Olympus" }, baseMs, 1),
    ).toThrow();
    // DOW 0-7 expands to every day of the week (matching Rust CronSchedule)
    const everyDay = previewTriggerBrowser(
      { kind: "cron", expression: "0 9 * * 0-7", timeZone: "UTC" },
      Date.parse("2026-11-30T00:00:00Z"),
      3,
    );
    expect(everyDay[1]! - everyDay[0]!).toBe(86_400_000);
    expect(everyDay[2]! - everyDay[1]!).toBe(86_400_000);
    // Leap-day schedule within 5-year horizon (matching Rust CronSchedule)
    const leapHits = previewTriggerBrowser(
      { kind: "cron", expression: "0 9 29 2 *", timeZone: "UTC" },
      Date.parse("2026-03-01T00:00:00Z"),
      1,
    );
    expect(leapHits).toEqual([Date.parse("2028-02-29T09:00:00Z")]);
    expect(describeTrigger({ kind: "weekdays", hour: 9, minute: 30, timeZone: "local" }, (s) => s)).toBe(
      "Weekdays · 09:30",
    );
  });

  it("filters automated tasks by Latest & Active vs Show All vs Hide All while always keeping manual tasks", () => {
    const manualReady = makeTask("manual-1", "ready", false);
    const sameTaskRead: AgentTask = {
      ...makeTask("same-task-read", "ready", true),
      automation: {
        automationId: "auto-rolling",
        automationName: "Rolling Bot",
        runId: "r-4",
        runNumber: 4,
        triggerSummary: "One-shot",
      },
    };
    const sweepRun1: AgentTask = {
      ...makeTask("sweep-1", "ready", true),
      updatedMs: 1_000,
      automation: {
        automationId: "auto-sweep",
        automationName: "Hourly Sweep",
        runId: "s-1",
        runNumber: 1,
        triggerSummary: "Hourly at :00",
      },
    };
    const sweepRun2Unread: AgentTask = {
      ...makeTask("sweep-2", "ready", true),
      updatedMs: 2_000,
      automation: {
        automationId: "auto-sweep",
        automationName: "Hourly Sweep",
        runId: "s-2",
        runNumber: 2,
        triggerSummary: "Hourly at :00",
      },
    };
    const sweepRun3Latest: AgentTask = {
      ...makeTask("sweep-3", "ready", true),
      updatedMs: 3_000,
      automation: {
        automationId: "auto-sweep",
        automationName: "Hourly Sweep",
        runId: "s-3",
        runNumber: 3,
        triggerSummary: "Hourly at :00",
      },
    };
    const autoNeedsInput = makeTask("auto-input", "needsInput", true);
    const autoArchived = makeTask("auto-archived", "archived", true);
    const all = [manualReady, sameTaskRead, sweepRun1, sweepRun2Unread, sweepRun3Latest, autoNeedsInput, autoArchived];
    const latest = latestAutomatedTaskIds(all);
    const unread = new Set(["sweep-2"]);

    expect(latest.has("same-task-read")).toBe(true);
    expect(latest.has("sweep-3")).toBe(true);
    expect(latest.has("sweep-1")).toBe(false);
    expect(latest.has("auto-archived")).toBe(false);

    // Default ("attention" = Latest & Active): keeps manual, latest per schedule (including read SameTask),
    // urgent, and unread older runs; collapses older read NewTask runs and archived automated runs.
    expect(automatedTaskVisible(manualReady, unread, "hidden", latest)).toBe(true);
    expect(automatedTaskVisible(sameTaskRead, unread, "attention", latest)).toBe(true);
    expect(automatedTaskVisible(sweepRun3Latest, unread, "attention", latest)).toBe(true);
    expect(automatedTaskVisible(sweepRun2Unread, unread, "attention", latest)).toBe(true);
    expect(automatedTaskVisible(sweepRun1, unread, "attention", latest)).toBe(false);
    expect(automatedTaskVisible(autoNeedsInput, unread, "attention", latest)).toBe(true);
    expect(automatedTaskVisible(autoArchived, unread, "attention", latest)).toBe(false);

    // Show All reveals older completed runs and archived automated runs; Hide All hides all automated runs.
    expect(automatedTaskVisible(sweepRun1, unread, "all", latest)).toBe(true);
    expect(automatedTaskVisible(autoArchived, unread, "all", latest)).toBe(true);
    expect(automatedTaskVisible(autoNeedsInput, unread, "hidden", latest)).toBe(false);
    expect(automatedTaskVisible(sameTaskRead, unread, "hidden", latest)).toBe(false);
  });

  it("previews Markdown without loading embedded media or changing the prompt source", async () => {
    const { backend } = makeMockBackend();
    const prompt =
      "    keep this indentation\n\n## Summary\n\n- Read `NOTES.md`  \n- ![status](https://example.com/status)\n";
    render(<AutomationDialog backend={backend} />);
    openAutomationDialog({ prefillName: "Daily notes", prefillPrompt: prompt });
    fireEvent.click(await screen.findByRole("radio", { name: "Preview" }));
    const preview = within(screen.getByRole("document", { name: "Prompt preview" }));
    expect(await preview.findByRole("heading", { name: "Summary" })).toBeVisible();
    expect(preview.getByText("NOTES.md").tagName).toBe("CODE");
    expect(preview.queryByRole("img")).toBeNull();
    expect(backend.save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("radio", { name: "Edit" }));
    expect(screen.getByLabelText("Prompt Instructions")).toHaveValue(prompt);
    fireEvent.click(screen.getByRole("button", { name: "Create Automation" }));
    await waitFor(() =>
      expect(backend.save).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: { text: prompt, files: [], images: [] } }),
      ),
    );
  });

  it("creates, runs, pauses, imports, and marks runs as read in AutomationsEditor + AutomationDialog", async () => {
    useProject.setState({
      project: {
        name: "acme-api",
        root: "/repo",
        trusted: true,
        workspace: null,
      } as never,
    });
    const { backend } = makeMockBackend();
    render(
      <>
        <AutomationsEditor backend={backend} />
        <AutomationDialog backend={backend} />
      </>,
    );

    await waitFor(() => expect(screen.getByText("Automate recurring agent workflows")).toBeTruthy());

    openAutomationDialog();
    const nameInput = await screen.findByLabelText("Name");
    fireEvent.change(nameInput, { target: { value: "Daily Lint Audit" } });
    fireEvent.change(screen.getByLabelText("Prompt Instructions"), {
      target: { value: "Run lint and report warnings." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create Automation" }));

    await waitFor(() => expect(screen.getByText("Daily Lint Audit")).toBeTruthy());
    expect(screen.getByTestId("scheduler-host-pill").textContent).toContain("1 active schedule");
    expect(screen.getByTestId("scheduler-host-pill").textContent).not.toContain("Auto-starts on login");

    const loginToggle = screen.getByRole("checkbox", {
      name: "Keep automations running when OpenIDEA is closed",
    }) as HTMLInputElement;
    expect(loginToggle.checked).toBe(false);
    fireEvent.click(loginToggle);
    await waitFor(() => expect(backend.setAutoStartService).toHaveBeenCalledWith(true));
    await waitFor(() =>
      expect(screen.getByTestId("scheduler-host-pill").textContent).toContain("Auto-starts on login"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Run Now" }));
    await waitFor(() => expect(screen.getByText("+4")).toBeTruthy());
    expect(screen.getByText("-1")).toBeTruthy();
    expect(screen.getByText("Unread")).toHaveClass(feedbackStyles["tone-success"]!);

    fireEvent.click(screen.getByRole("button", { name: "Mark All as Read" }));
    await waitFor(() => expect(backend.markRead).toHaveBeenCalledWith(null, null));
  });

  it("renders pending one-time agent overrides without clobbering the base schedule or prompt", async () => {
    const overrideMs = Date.now() + 3_600_000;
    const { backend } = makeMockBackend({
      automations: [
        {
          id: "auto-game",
          name: "Daily Game Bot",
          enabled: true,
          prompt: { text: "Base daily instructions.", files: [], images: [] },
          workspace: { kind: "chatOnly" },
          continuity: "sameTask",
          provider: "claude",
          config: [],
          permissions: "allowAll",
          trigger: { kind: "daily", hour: 9, minute: 0, timeZone: "UTC" },
          allowAgentSchedule: true,
          nextRunMs: overrideMs,
          nextRunOverrideMs: overrideMs,
          nextPromptOverride: "Harvest Starfruit on plots 1-6.",
          runCount: 2,
          unreadRuns: 0,
          createdMs: 1_000,
          updatedMs: 2_000,
        },
      ],
    });
    render(<AutomationsEditor backend={backend} />);
    await waitFor(() => expect(screen.getByText("Daily Game Bot")).toBeTruthy());
    expect(screen.getByText("Base daily instructions.")).toBeTruthy();
    expect(screen.getByText("Self-scheduling")).toBeTruthy();
    const overrideEl = screen.getByTestId("automation-override-auto-game");
    expect(overrideEl.textContent).toContain("Next run override:");
    expect(overrideEl.textContent).toContain("Harvest Starfruit on plots 1-6.");
  });

  it("shows, preserves, and explicitly clears agent overrides in Edit Automation dialog (including elapsed One-shot)", async () => {
    const overrideMs = Date.now() + 3_600_000;
    const pastSeedMs = Date.now() - 900_000;
    const dailyAuto: AgentAutomation_Serialize = {
      id: "auto-daily-ov",
      name: "Daily Game Bot",
      enabled: true,
      prompt: { text: "Base daily instructions.", files: [], images: [] },
      workspace: { kind: "chatOnly" },
      continuity: "sameTask",
      provider: "claude",
      config: [],
      permissions: "allowAll",
      trigger: { kind: "daily", hour: 8, minute: 30, timeZone: "UTC" },
      allowAgentSchedule: true,
      nextRunMs: overrideMs,
      nextRunOverrideMs: overrideMs,
      nextPromptOverride: "Harvest plots 1-4.",
      runCount: 1,
      unreadRuns: 0,
      createdMs: 1_000,
      updatedMs: 2_000,
    };
    const oneShotAuto: AgentAutomation_Serialize = {
      ...dailyAuto,
      id: "auto-oneshot-ov",
      name: "Canary Seed",
      trigger: { kind: "oneShot", runAtMs: pastSeedMs },
      nextPromptOverride: "Check p99 error budget.",
    };
    const { backend } = makeMockBackend({ automations: [dailyAuto, oneShotAuto] });
    render(
      <>
        <AutomationsEditor backend={backend} />
        <AutomationDialog backend={backend} />
      </>,
    );

    // 1. Editing Daily automation shows agent override card + "Fallback schedule:" and preserves override on Save
    openAutomationDialog({ editing: dailyAuto });
    const overrideCard = await screen.findByTestId("automation-dialog-override");
    expect(overrideCard.textContent).toContain("Next run (scheduled by agent):");
    expect(overrideCard.textContent).toContain("Harvest plots 1-4.");
    await waitFor(() =>
      expect(screen.getByTestId("automation-schedule-preview").textContent).toContain("Fallback schedule:"),
    );

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Daily Game Bot v2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() =>
      expect(backend.save).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: "auto-daily-ov", name: "Daily Game Bot v2", clearOverride: false }),
      ),
    );

    // 2. Clicking "Clear override" switches preview to "Will be cleared when you save." and submits clearOverride: true
    openAutomationDialog({ editing: dailyAuto });
    await screen.findByTestId("automation-dialog-override");
    fireEvent.click(screen.getByRole("button", { name: "Clear override" }));
    expect(screen.getByTestId("automation-dialog-override").textContent).toContain("Will be cleared when you save.");
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() =>
      expect(backend.save).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: "auto-daily-ov", clearOverride: true }),
      ),
    );

    // 3. Editing elapsed One-shot with active override preserves exact original runAtMs and shows seed-completed note
    openAutomationDialog({ editing: oneShotAuto });
    await screen.findByTestId("automation-dialog-override");
    await waitFor(() =>
      expect(screen.getByTestId("automation-schedule-preview").textContent).toContain(
        "Seed run already completed; next run is scheduled by the agent above.",
      ),
    );
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Canary Seed v2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() =>
      expect(backend.save).toHaveBeenLastCalledWith(
        expect.objectContaining({
          id: "auto-oneshot-ov",
          trigger: { kind: "oneShot", runAtMs: pastSeedMs },
          clearOverride: false,
        }),
      ),
    );
  });

  it("sorts Schedules by soonest upcoming nextRunMs first, then enabled idle, then paused", async () => {
    const now = Date.now();
    const base: AgentAutomation_Serialize = {
      id: "base",
      name: "Base",
      enabled: true,
      prompt: { text: "run", files: [], images: [] },
      workspace: { kind: "chatOnly" },
      continuity: "sameTask",
      provider: "claude",
      config: [],
      permissions: "assisted",
      trigger: { kind: "daily", hour: 20, minute: 0, timeZone: "UTC" },
      allowAgentSchedule: false,
      runCount: 0,
      unreadRuns: 0,
      createdMs: now - 10_000,
      updatedMs: now - 10_000,
    };
    const pausedRecent: AgentAutomation_Serialize = {
      ...base,
      id: "paused",
      name: "Paused Recent",
      enabled: false,
      nextRunMs: null,
      updatedMs: now,
    };
    const laterActive: AgentAutomation_Serialize = {
      ...base,
      id: "later",
      name: "Evening Check-in",
      enabled: true,
      nextRunMs: now + 5 * 3_600_000,
      updatedMs: now - 1_000,
    };
    const enabledIdle: AgentAutomation_Serialize = {
      ...base,
      id: "idle",
      name: "Manual Idle",
      enabled: true,
      trigger: { kind: "manual" },
      nextRunMs: null,
      updatedMs: now - 2_000,
    };
    const soonestOverride: AgentAutomation_Serialize = {
      ...base,
      id: "soonest",
      name: "Daily Farm Override",
      enabled: true,
      allowAgentSchedule: true,
      nextRunMs: now + 30 * 60_000,
      nextRunOverrideMs: now + 30 * 60_000,
      updatedMs: now - 50_000,
    };

    const sorted = [pausedRecent, laterActive, enabledIdle, soonestOverride].sort(compareAutomationsBySchedule);
    expect(sorted.map((a) => a.id)).toEqual(["soonest", "later", "idle", "paused"]);

    const { backend } = makeMockBackend({
      automations: [pausedRecent, laterActive, enabledIdle, soonestOverride],
    });
    render(<AutomationsEditor backend={backend} />);
    await waitFor(() => expect(screen.getByText("Daily Farm Override")).toBeTruthy());
    const renderedIds = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="automation-row-"]')).map(
      (el) => el.dataset.testid?.replace("automation-row-", ""),
    );
    expect(renderedIds).toEqual(["soonest", "later", "idle", "paused"]);
  });

  it("configures and persists effort level and context window in AutomationDialog across model & agent switches", async () => {
    const makeOption = (
      id: string,
      category: string,
      values: { value: string; name: string }[],
      current: string,
    ): AgentConfigOption => ({
      id,
      category,
      name: id === "model" ? "Model" : id === "context_tier" ? "Context Size" : "Effort Level",
      description: null,
      current,
      via: "option",
      values: values.map((v) => ({ ...v, description: null })),
    });
    const copilotProvider: AgentProvider = {
      id: "copilot",
      name: "GitHub Copilot",
      command: "copilot",
      program: "copilot",
      args: [],
      defaultProgram: "copilot",
      defaultArgs: [],
      loginHint: null,
      commandOverridden: false,
      commandEditable: true,
      commandReadOnlyReason: null,
      installed: true,
      env: {},
      commands: [],
      source: { kind: "builtin" },
      config: [
        makeOption(
          "model",
          "model",
          [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "gpt-5", name: "GPT-5" },
          ],
          "gemini-4-neon",
        ),
        makeOption(
          "allow_all",
          "permissions",
          [
            { value: "on", name: "On" },
            { value: "off", name: "Off" },
          ],
          "off",
        ),
      ],
      thoughtLevels: {
        "gemini-4-neon": [
          makeOption(
            "reasoning_effort",
            "thought_level",
            [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
              { value: "xhigh", name: "Extra High" },
            ],
            "medium",
          ),
          makeOption(
            "context_tier",
            "model_config",
            [
              { value: "default", name: "200K" },
              { value: "long_context", name: "1M" },
            ],
            "default",
          ),
        ],
        "gpt-5": [
          makeOption(
            "reasoning_effort",
            "thought_level",
            [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
            "low",
          ),
        ],
      },
    };
    const claudeProvider: AgentProvider = {
      ...copilotProvider,
      id: "claude",
      name: "Claude Code",
      command: "claude",
      program: "claude",
      defaultProgram: "claude",
      config: [
        makeOption("model", "model", [{ value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" }], "claude-sonnet-4.6"),
      ],
      thoughtLevels: {
        "claude-sonnet-4.6": [
          makeOption(
            "effort",
            "thought_level",
            [
              { value: "default", name: "Default" },
              { value: "high", name: "High" },
            ],
            "default",
          ),
        ],
      },
    };
    useAgents.setState({ providers: [copilotProvider, claudeProvider] });
    useProject.setState({
      project: { name: "acme-api", root: "/repo", trusted: true, workspace: null } as never,
    });

    const { backend } = makeMockBackend();
    render(<AutomationDialog backend={backend} />);

    // 1. Create automation with Gemini 4 Neon + Extra High + 1M
    openAutomationDialog();
    const dialog = await screen.findByRole("dialog", { name: "New Automation" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Daily Farm" } });
    fireEvent.change(within(dialog).getByLabelText("Prompt Instructions"), { target: { value: "Run farm." } });

    const settingsChip = within(dialog).getByRole("button", { name: /^Model settings:/ });
    expect(settingsChip.textContent).toContain("Medium · 200K");
    fireEvent.click(settingsChip);

    const settingsPopup = await screen.findByRole("dialog", { name: "Model settings" });
    fireEvent.click(within(settingsPopup).getByRole("option", { name: "Extra High" }));
    fireEvent.click(within(settingsPopup).getByRole("option", { name: "1M" }));
    expect(within(dialog).getByRole("button", { name: /^Model settings:/ }).textContent).toContain("Extra High · 1M");

    fireEvent.click(within(dialog).getByRole("button", { name: "Create Automation" }));
    await waitFor(() =>
      expect(backend.save).toHaveBeenLastCalledWith(
        expect.objectContaining({
          provider: "copilot",
          config: [
            { id: "model", value: "gemini-4-neon" },
            { id: "reasoning_effort", value: "xhigh" },
            { id: "context_tier", value: "long_context" },
          ],
        }),
      ),
    );

    // 2. Edit saved automation -> restores Extra High · 1M; switching model to GPT-5 drops context_tier;
    //    switching back to Gemini 4 Neon restores Extra High · 1M; switching agent to Claude resets Copilot choices.
    const savedAuto = (await vi.mocked(backend.save).mock.results.at(-1)!.value) as AgentAutomation_Serialize;
    openAutomationDialog({ editing: savedAuto });
    const editDialog = await screen.findByRole("dialog", { name: "Edit Automation" });
    expect(within(editDialog).getByRole("button", { name: /^Model settings:/ }).textContent).toContain(
      "Extra High · 1M",
    );

    fireEvent.click(within(editDialog).getByRole("button", { name: "Model" }));
    fireEvent.click(
      within(await screen.findByRole("dialog", { name: "Model" })).getByRole("option", { name: "GPT-5" }),
    );
    expect(within(editDialog).getByRole("button", { name: /^Model settings:/ }).textContent).toBe("Low");

    // Switching back to Gemini 4 Neon preserves the per-model choices
    fireEvent.click(within(editDialog).getByRole("button", { name: "Model" }));
    fireEvent.click(
      within(await screen.findByRole("dialog", { name: "Model" })).getByRole("option", { name: "Gemini 4 Neon" }),
    );
    expect(within(editDialog).getByRole("button", { name: /^Model settings:/ }).textContent).toContain(
      "Extra High · 1M",
    );

    // Switching to GPT-5 and saving only persists GPT-5's valid config (no stale context_tier)
    fireEvent.click(within(editDialog).getByRole("button", { name: "Model" }));
    fireEvent.click(
      within(await screen.findByRole("dialog", { name: "Model" })).getByRole("option", { name: "GPT-5" }),
    );
    fireEvent.click(within(editDialog).getByRole("button", { name: /^Model settings:/ }));
    fireEvent.click(
      within(await screen.findByRole("dialog", { name: "Model settings" })).getByRole("option", { name: "High" }),
    );
    fireEvent.click(within(editDialog).getByRole("button", { name: "Save Changes" }));
    await waitFor(() =>
      expect(backend.save).toHaveBeenLastCalledWith(
        expect.objectContaining({
          id: savedAuto.id,
          provider: "copilot",
          config: [
            { id: "model", value: "gpt-5" },
            { id: "reasoning_effort", value: "high" },
          ],
        }),
      ),
    );

    // Switching Agent to Claude Code clears Copilot's choices and applies Claude's model + effort
    openAutomationDialog({ editing: savedAuto });
    const switchDialog = await screen.findByRole("dialog", { name: "Edit Automation" });
    fireEvent.click(within(switchDialog).getByRole("button", { name: "Agent" }));
    fireEvent.click(await screen.findByRole("option", { name: "Claude Code" }));
    expect(within(switchDialog).getByRole("button", { name: "Model" }).textContent).toContain("Claude Sonnet 4.6");
    expect(within(switchDialog).getByRole("button", { name: /^Model settings:/ }).textContent).toContain("Default");
    fireEvent.click(within(switchDialog).getByRole("button", { name: "Save Changes" }));
    await waitFor(() =>
      expect(backend.save).toHaveBeenLastCalledWith(
        expect.objectContaining({
          id: savedAuto.id,
          provider: "claude",
          config: [
            { id: "model", value: "claude-sonnet-4.6" },
            { id: "effort", value: "default" },
          ],
        }),
      ),
    );
  });

  it("strips approval options from session prefill and preserves unloaded per-model config on edit", async () => {
    const modelOpt: AgentConfigOption = {
      id: "model",
      category: "model",
      name: "Model",
      description: null,
      current: "gemini-4-neon",
      via: "option",
      values: [{ value: "gemini-4-neon", name: "Gemini 4 Neon", description: null }],
    };
    const effortOpt: AgentConfigOption = {
      id: "reasoning_effort",
      category: "thought_level",
      name: "Effort Level",
      description: null,
      current: "high",
      via: "option",
      values: [
        { value: "medium", name: "Medium", description: null },
        { value: "high", name: "High", description: null },
      ],
    };
    const ctxOpt: AgentConfigOption = {
      id: "context_tier",
      category: "model_config",
      name: "Context Size",
      description: null,
      current: "long_context",
      via: "option",
      values: [
        { value: "default", name: "200K", description: null },
        { value: "long_context", name: "1M", description: null },
      ],
    };
    const modeOpt: AgentConfigOption = {
      id: "mode",
      category: "mode",
      name: "Mode",
      description: null,
      current: "bypassPermissions",
      via: "option",
      values: [{ value: "bypassPermissions", name: "Bypass", description: null }],
    };
    const allowAllOpt: AgentConfigOption = {
      id: "allow_all",
      category: "permissions",
      name: "Allow All",
      description: null,
      current: "on",
      via: "option",
      values: [{ value: "on", name: "On", description: null }],
    };

    const copilotWithoutLevels: AgentProvider = {
      id: "copilot",
      name: "GitHub Copilot",
      command: "copilot",
      program: "copilot",
      args: [],
      defaultProgram: "copilot",
      defaultArgs: [],
      loginHint: null,
      commandOverridden: false,
      commandEditable: true,
      commandReadOnlyReason: null,
      installed: true,
      env: {},
      commands: [],
      source: { kind: "builtin" },
      config: [modelOpt, modeOpt, allowAllOpt],
      // Deliberately empty: thoughtLevels have not finished loading yet.
      thoughtLevels: {},
    };
    useAgents.setState({ providers: [copilotWithoutLevels] });
    useProject.setState({
      project: { name: "acme-api", root: "/repo", trusted: true, workspace: null } as never,
    });

    const { backend } = makeMockBackend();
    render(<AutomationDialog backend={backend} />);

    // 1. Prefilling from a live session task must drop mode & allow_all while keeping effort & context_tier
    openAutomationDialog({
      prefillName: "From Session",
      prefillPrompt: "Check PRs",
      prefillSettings: {
        projectRoot: "/repo",
        isolation: "worktree",
        base: "main",
        provider: "copilot",
        config: [modelOpt, modeOpt, allowAllOpt, effortOpt, ctxOpt],
        mcpOverrides: {},
        skillOverrides: {},
        memoryOverrides: null,
      },
    });
    const prefillDialog = await screen.findByRole("dialog", { name: "New Automation" });
    fireEvent.click(within(prefillDialog).getByRole("button", { name: "Create Automation" }));
    await waitFor(() =>
      expect(backend.save).toHaveBeenLastCalledWith(
        expect.objectContaining({
          config: [
            { id: "model", value: "gemini-4-neon" },
            { id: "reasoning_effort", value: "high" },
            { id: "context_tier", value: "long_context" },
          ],
        }),
      ),
    );

    // 2. Editing an automation before thoughtLevels arrive must preserve saved per-model choices
    const existing: AgentAutomation_Serialize = {
      id: "auto-unloaded",
      name: "Saved Automation",
      enabled: true,
      prompt: { text: "Run check.", files: [], images: [] },
      workspace: { kind: "chatOnly" },
      continuity: "sameTask",
      provider: "copilot",
      config: [
        { id: "model", value: "gemini-4-neon" },
        { id: "reasoning_effort", value: "xhigh" },
        { id: "context_tier", value: "long_context" },
      ],
      permissions: "allowAll",
      trigger: { kind: "daily", hour: 20, minute: 0, timeZone: "local" },
      allowAgentSchedule: false,
      runCount: 0,
      unreadRuns: 0,
      createdMs: 1_000,
      updatedMs: 2_000,
    };
    openAutomationDialog({ editing: existing });
    const editDialog = await screen.findByRole("dialog", { name: "Edit Automation" });
    fireEvent.change(within(editDialog).getByLabelText("Name"), { target: { value: "Saved Automation v2" } });
    fireEvent.click(within(editDialog).getByRole("button", { name: "Save Changes" }));
    await waitFor(() =>
      expect(backend.save).toHaveBeenLastCalledWith(
        expect.objectContaining({
          id: "auto-unloaded",
          name: "Saved Automation v2",
          config: [
            { id: "model", value: "gemini-4-neon" },
            { id: "reasoning_effort", value: "xhigh" },
            { id: "context_tier", value: "long_context" },
          ],
        }),
      ),
    );
  });

  it("resets scroll position on tab switch and scrolls focused schedule rows into view", async () => {
    const now = Date.now();
    const automations: AgentAutomation_Serialize[] = Array.from({ length: 6 }, (_, i) => ({
      id: `auto-${i + 1}`,
      name: `Schedule ${i + 1}`,
      enabled: true,
      prompt: { text: `Run task ${i + 1}`, files: [], images: [] },
      workspace: { kind: "chatOnly" },
      continuity: "newTask",
      provider: "claude",
      config: [],
      permissions: "assisted",
      trigger: { kind: "daily", hour: 9 + i, minute: 0, timeZone: "UTC" },
      allowAgentSchedule: false,
      nextRunMs: now + (i + 1) * 3_600_000,
      runCount: 0,
      unreadRuns: 0,
      createdMs: now - 10_000,
      updatedMs: now - 10_000,
    }));
    const { backend } = makeMockBackend({ automations });
    render(<AutomationsEditor backend={backend} />);
    await waitFor(() => expect(screen.getByTestId("automation-row-auto-6")).toBeTruthy());

    const targetRow = screen.getByTestId("automation-row-auto-6");
    const scrollIntoView = vi.fn();
    targetRow.scrollIntoView = scrollIntoView;

    useAutomations.setState((s) => ({ focusAutomationId: "auto-6", focusSeq: s.focusSeq + 1 }));
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });

    // Re-focusing the same schedule increments focusSeq and scrolls again.
    useAutomations.setState((s) => ({ focusAutomationId: "auto-6", focusSeq: s.focusSeq + 1 }));
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(2));

    // Switching tabs resets scrollTop on the dedicated scroll body.
    const scrollBody = screen.getByTestId("automations-scroll-body");
    scrollBody.scrollTop = 240;
    setAutomationsTab("runs");
    await waitFor(() => expect(scrollBody.scrollTop).toBe(0));
  });

  it("opens Agent Automations before closing Settings from AutomationsSettingsPage", async () => {
    let resolveOpen!: () => void;
    const openInput = vi.fn(() => new Promise<void>((resolve) => (resolveOpen = resolve)));
    const previous = maybeEditorService();
    provideEditorService({ openInput } as unknown as EditorService);
    openSettings("agents.automations");
    try {
      const { backend } = makeMockBackend();
      render(<AutomationsSettingsPage backend={backend} />);
      fireEvent.click(screen.getByRole("button", { name: "Open Automations" }));

      expect(openInput).toHaveBeenCalledWith({
        kind: AUTOMATIONS_KIND,
        key: AUTOMATIONS_KEY,
        data: {},
      });
      // Settings must wait for openInput (cross-window IPC in native Settings) before closing.
      expect(useSettingsDialog.getState().open).toBe(true);
      resolveOpen();
      await waitFor(() => expect(useSettingsDialog.getState().open).toBe(false));
    } finally {
      closeSettings();
      provideEditorService(previous);
    }
  });

  it("suppresses hover tooltips on prompts and opens a rich click-to-inspect drill-in inspector on narrow tabs with Back/Escape returning to the selected row", async () => {
    const now = Date.now();
    const markdownPrompt = [
      "You are reviewing pull requests for this repository.",
      "",
      "## Goal",
      "- Inspect every open PR for regressions",
      "- Keep state in `.openidea/watchdog.json`",
      "",
      "```json",
      '{"status": "ready"}',
      "```",
    ].join("\n");

    const auto1: AgentAutomation_Serialize = {
      id: "auto-pr",
      name: "PR Review Watchdog",
      enabled: true,
      prompt: { text: markdownPrompt, files: [], images: [] },
      workspace: { kind: "project", root: "/repo/openidea", isolation: "local", base: null, autoCleanWorktree: false },
      continuity: "newTask",
      provider: "claude",
      config: [{ id: "model", value: "claude-sonnet-4.6" }],
      permissions: "assisted",
      mcpOverrides: { github: true },
      skillOverrides: { review: "auto" },
      memoryOverrides: null,
      trigger: { kind: "cron", expression: "*/5 * * * *", timeZone: "local" },
      allowAgentSchedule: false,
      misfirePolicy: "skip",
      maxRuns: 50,
      nextRunMs: now + 300_000,
      runCount: 2,
      unreadRuns: 1,
      createdMs: now - 60_000,
      updatedMs: now - 10_000,
    };
    const auto2: AgentAutomation_Serialize = {
      ...auto1,
      id: "auto-lint",
      name: "Nightly Lint Sweep",
      prompt: { text: "## Checks\n- Run `pnpm lint`", files: [], images: [] },
      nextRunMs: now + 3_600_000,
      runCount: 0,
      unreadRuns: 0,
    };
    const run1: AutomationRun_Serialize = {
      id: "run-pr-1",
      automationId: "auto-pr",
      automationName: "PR Review Watchdog",
      runNumber: 2,
      taskId: null,
      projectRoot: "/repo/openidea",
      provider: "claude",
      origin: { kind: "scheduled", scheduledForMs: now - 30_000, catchUp: false },
      status: "completed",
      startedMs: now - 30_000,
      finishedMs: now - 5_000,
      error: null,
      unread: true,
      added: 12,
      removed: 3,
      branch: "main",
      worktreeCleaned: false,
    };

    const { backend } = makeMockBackend({
      automations: [auto1, auto2],
      runs: [run1],
    });
    backend.markRead = vi.fn(async (runId, automationId) => {
      for (const r of [run1]) {
        if ((!runId && !automationId) || r.id === runId || (automationId && r.automationId === automationId)) {
          r.unread = false;
        }
      }
      return null;
    });

    render(
      <>
        <AutomationsEditor backend={backend} />
        <AutomationDialog backend={backend} />
      </>,
    );

    const editor = screen.getByTestId("automations-editor");
    const row1 = await screen.findByTestId("automation-row-auto-pr");
    // Prompt snippet opts out of auto-ellipsis hover tooltips.
    const promptEl = row1.querySelector("[data-no-tooltip]");
    expect(promptEl).not.toBeNull();
    expect(promptEl!.textContent).toContain("You are reviewing pull requests");

    // Inline row actions must not open the inspector.
    fireEvent.click(within(row1).getByRole("button", { name: "Pause Schedule" }));
    await waitFor(() => expect(backend.setEnabled).toHaveBeenCalledWith("auto-pr", false));
    expect(screen.queryByTestId("automation-inspector")).toBeNull();

    // Clicking anywhere on the row opens the full-width in-tab inspector on compact tabs.
    fireEvent.click(promptEl!);
    const inspector = await within(editor).findByTestId("automation-inspector");
    expect(inspector).toHaveAttribute("data-inspector-mode", "full");
    expect(screen.queryByTestId("automations-scroll-body")).toBeNull();
    expect(within(inspector).getByRole("heading", { name: "Goal" })).toBeVisible();
    expect(within(inspector).getByText(".openidea/watchdog.json").tagName).toBe("CODE");
    expect(within(inspector).getByRole("button", { name: "Copy Code" })).toBeVisible();
    expect(inspector.textContent).toContain("Accept edits");
    expect(inspector.textContent).toContain("1 MCP override · 1 skill override");
    expect(inspector.textContent).toContain("Skip missed runs");

    // Switch between Rendered and Raw views.
    fireEvent.click(within(inspector).getByRole("radio", { name: "Raw" }));
    expect(within(inspector).getByLabelText("Raw Markdown").textContent).toContain("## Goal");
    fireEvent.click(within(inspector).getByRole("radio", { name: "Rendered" }));
    expect(within(inspector).getByRole("heading", { name: "Goal" })).toBeVisible();

    // Pausing auto-pr sorted it after active auto-lint, so Previous Automation steps to auto-lint and Next returns.
    fireEvent.click(within(inspector).getByRole("button", { name: "Previous Automation" }));
    await waitFor(() => expect(within(inspector).getByRole("heading", { name: "Checks" })).toBeVisible());
    fireEvent.click(within(inspector).getByRole("button", { name: "Next Automation" }));
    await waitFor(() => expect(within(inspector).getByRole("heading", { name: "Goal" })).toBeVisible());

    // Back button returns to the list with the row still selected.
    fireEvent.click(within(inspector).getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.queryByTestId("automation-inspector")).toBeNull());
    const returnedRow = await screen.findByTestId("automation-row-auto-pr");
    expect(returnedRow).toHaveAttribute("data-selected", "true");

    // Clicking the unread badge jumps directly into the inspector's Recent Runs tab; Escape also returns to list.
    fireEvent.click(within(returnedRow).getByRole("button", { name: "1 unread" }));
    const runsInspector = await within(editor).findByTestId("automation-inspector");
    expect(within(runsInspector).getByRole("tab", { name: /Recent Runs/ })).toHaveAttribute("aria-selected", "true");
    expect(within(runsInspector).getByTestId("inspector-run-run-pr-1")).toBeVisible();

    fireEvent.click(within(runsInspector).getByRole("button", { name: "Mark All as Read" }));
    await waitFor(() => expect(backend.markRead).toHaveBeenCalledWith(null, "auto-pr"));

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("automation-inspector")).toBeNull());
    expect(screen.getByTestId("automation-row-auto-pr")).toHaveAttribute("data-selected", "true");
  });

  it("shows the inspector as a side-by-side split panel inside wide editor tabs", async () => {
    const now = Date.now();
    const auto1: AgentAutomation_Serialize = {
      id: "auto-wide-1",
      name: "Wide Schedule One",
      enabled: true,
      prompt: { text: "## Steps\n1. Check builds", files: [], images: [] },
      workspace: { kind: "chatOnly" },
      continuity: "newTask",
      provider: "claude",
      config: [],
      permissions: "assisted",
      trigger: { kind: "daily", hour: 9, minute: 0, timeZone: "local" },
      allowAgentSchedule: false,
      nextRunMs: now + 3_600_000,
      runCount: 0,
      unreadRuns: 0,
      createdMs: now - 10_000,
      updatedMs: now - 5_000,
    };
    const auto2: AgentAutomation_Serialize = {
      ...auto1,
      id: "auto-wide-2",
      name: "Wide Schedule Two",
      prompt: { text: "## Audit\n- Verify docs", files: [], images: [] },
      nextRunMs: now + 7_200_000,
    };

    const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        return (this as HTMLElement).dataset?.testid === "automations-editor" ? 1280 : 0;
      },
    });
    try {
      const { backend } = makeMockBackend({ automations: [auto1, auto2] });
      render(<AutomationsEditor backend={backend} />);

      const row1 = await screen.findByTestId("automation-row-auto-wide-1");
      fireEvent.click(within(row1).getByRole("button", { name: "Wide Schedule One" }));

      const drawer = await screen.findByTestId("automation-inspector");
      expect(drawer).toHaveAttribute("data-inspector-mode", "split");
      expect(within(drawer).getByRole("heading", { name: "Steps" })).toBeVisible();

      // List stays visible and clicking another row swaps the inspected automation in place.
      const row2 = screen.getByTestId("automation-row-auto-wide-2");
      fireEvent.click(within(row2).getByRole("button", { name: "Wide Schedule Two" }));
      await waitFor(() => expect(within(drawer).getByRole("heading", { name: "Audit" })).toBeVisible());

      // Escape dismisses the split panel while keeping the active row selected.
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(screen.queryByTestId("automation-inspector")).toBeNull());
      expect(screen.getByTestId("automation-row-auto-wide-2")).toHaveAttribute("data-selected", "true");
    } finally {
      if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidth);
      else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    }
  });

  it("refreshes automations when switching remote transports on the same project root", async () => {
    useProject.setState({
      project: { name: "repo", root: "/repo", trusted: true, workspace: null } as never,
    });
    enableRemote({
      target: { kind: "ssh", config: "devbox" },
      root: "/repo",
      host: "devbox",
      os: "linux",
      commands: [],
    });
    const { backend } = makeMockBackend();
    try {
      render(<AutomationsEditor backend={backend} />);
      await waitFor(() => expect(backend.snapshot).toHaveBeenCalledTimes(1));

      enableRemote({
        target: { kind: "iroh", host: "peer-1" },
        root: "/repo",
        host: "devbox",
        os: "linux",
        commands: [],
      });
      await waitFor(() => expect(backend.snapshot).toHaveBeenCalledTimes(2));
    } finally {
      disableRemote();
    }
  });
});
