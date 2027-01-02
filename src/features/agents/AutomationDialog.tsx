/**
 * Modal dialog for creating or editing a host-owned Agent Automation.
 */
import clsx from "clsx";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentConfigChoice,
  AgentConfigOption,
  AgentMemoryOverrides,
  AgentModelCatalog,
  AgentProvider,
  AgentSkillMode,
  AutomationContinuity,
  AutomationMisfirePolicy,
  AutomationPermissionMode,
  AutomationTrigger,
  Branch,
  Isolation,
} from "@/bindings";
import { useMarkupHtml } from "@/editor/lsp/markdown";
import { executeAction } from "@/platform/actions";
import { useFormFactor } from "@/platform/formFactor";
import { useTx } from "@/platform/i18n";
import { proseInputProps } from "@/platform/ime";
import { call, commands, isTauri } from "@/platform/ipc";
import { basename, useProject } from "@/platform/project";
import {
  Button,
  Checkbox,
  Dialog,
  Icon,
  Input,
  SegmentedControl,
  Select,
  selectableText,
  T,
  type SelectOption,
} from "@/ui";
import { useWorkbenchSlots } from "@/workbench/contributions";
import { ErrorBoundary, Slot } from "@/workbench/ErrorBoundary";
import { ConfigPickers } from "./ConfigPickers";
import { McpPicker } from "./McpPicker";
import { MemoryPicker } from "./MemoryPicker";
import { SkillsPicker } from "./SkillsPicker";
import { isPerModelOption, isPerModelOptionId, TASK_ONLY_APPROVAL, withCustomModels } from "./composerModel";
import {
  closeAutomationDialog,
  confirmDiscardAutomationPrompt,
  defaultAutomationsBackend,
  formatShortTimestamp,
  refreshAutomations,
  setAutomationPrompt,
  triggersEqual,
  useAutomations,
  type AutomationsBackend,
} from "./automationsModel";
import { useAgentSettings } from "@/platform/agentSettings";
import { ADD_AGENT, providerOptions as buildProviderOptions } from "./providerOptions";
import { customModels, draftModelSettings, refreshModelsForProvider, useAgents, useVisibleProviders } from "./store";
import styles from "./Automations.module.css";

type TriggerKind = AutomationTrigger["kind"];

const SCHEDULE_KIND_OPTIONS: ReadonlyArray<SelectOption<TriggerKind>> = [
  { value: "weekdays", label: "Weekdays" },
  { value: "daily", label: "Daily" },
  { value: "weekly", label: "Weekly" },
  { value: "hourly", label: "Hourly" },
  { value: "cron", label: "Cron expression" },
  { value: "oneShot", label: "One-shot" },
  { value: "manual", label: "Manual only" },
];

const PERMISSION_OPTIONS: ReadonlyArray<SelectOption<AutomationPermissionMode>> = [
  {
    value: "assisted",
    label: "Accept edits",
    detail: "Edit workspace files without asking; ask before commands",
  },
  {
    value: "allowAll",
    label: "Allow all",
    detail: "Capped by your interactive approval setting",
  },
  {
    value: "default",
    label: "Ask for approval",
    detail: "Ask before edits and commands",
  },
];

const CONTINUITY_OPTIONS: ReadonlyArray<SelectOption<AutomationContinuity>> = [
  { value: "newTask", label: "Fresh session on each run" },
  { value: "sameTask", label: "Reuse rolling session" },
];

const MISFIRE_OPTIONS: ReadonlyArray<SelectOption<string>> = [
  { value: "default", label: "Use global setting" },
  { value: "runOnce", label: "Run once on wake" },
  { value: "skip", label: "Skip missed runs" },
];

const WEEKDAYS = [
  { day: 1, label: "Mon" },
  { day: 2, label: "Tue" },
  { day: 3, label: "Wed" },
  { day: 4, label: "Thu" },
  { day: 5, label: "Fri" },
  { day: 6, label: "Sat" },
  { day: 0, label: "Sun" },
] as const;

const EMPTY_BRANCHES: Branch[] = [];

const EXCLUDED_AUTOMATION_CATEGORIES = new Set(["permissions", "approval", "mode"]);
const EXCLUDED_AUTOMATION_OPTION_IDS = new Set([
  "mode",
  "allow_all",
  "permissions",
  "approval",
  "approval_policy",
  "openidea.cursor.approval",
  TASK_ONLY_APPROVAL,
]);

function isExcludedAutomationOption(opt: Pick<AgentConfigOption, "id" | "category">): boolean {
  return (
    (opt.category != null && EXCLUDED_AUTOMATION_CATEGORIES.has(opt.category)) ||
    EXCLUDED_AUTOMATION_OPTION_IDS.has(opt.id)
  );
}

interface ConfigChoicesState {
  base: Record<string, string>;
  byModel: Record<string, Record<string, string>>;
  unscopedPerModel: Record<string, string>;
}

const EMPTY_CONFIG_CHOICES: ConfigChoicesState = {
  base: {},
  byModel: {},
  unscopedPerModel: {},
};

function initialConfigChoices(
  editingConfig: readonly AgentConfigChoice[] | undefined,
  prefillConfig: readonly AgentConfigOption[] | undefined,
  provider: AgentProvider | undefined,
  catalog: AgentModelCatalog | undefined,
): ConfigChoicesState {
  if (editingConfig) {
    const base: Record<string, string> = {};
    const byModel: Record<string, Record<string, string>> = {};
    const unscopedPerModel: Record<string, string> = {};
    const offered = catalog?.config ?? provider?.config ?? [];
    const modelOptionId = offered.find((o) => o.category === "model")?.id ?? "model";
    const initialModel = editingConfig.find((c) => c.id === modelOptionId || c.id === "model")?.value ?? null;
    const knownOptions = [
      ...offered,
      ...(initialModel ? ((catalog ?? provider)?.thoughtLevels?.[initialModel] ?? []) : []),
    ];
    for (const choice of editingConfig) {
      if (!choice.value) continue;
      const opt = knownOptions.find((o) => o.id === choice.id);
      if (opt ? isExcludedAutomationOption(opt) : EXCLUDED_AUTOMATION_OPTION_IDS.has(choice.id)) continue;
      const perModel = opt ? isPerModelOption(opt) : isPerModelOptionId(choice.id);
      if (perModel) {
        if (initialModel) {
          byModel[initialModel] = { ...byModel[initialModel], [choice.id]: choice.value };
        } else {
          unscopedPerModel[choice.id] = choice.value;
        }
      } else {
        base[choice.id] = choice.value;
      }
    }
    return { base, byModel, unscopedPerModel };
  }
  if (prefillConfig) {
    const base: Record<string, string> = {};
    const byModel: Record<string, Record<string, string>> = {};
    const unscopedPerModel: Record<string, string> = {};
    const initialModel = prefillConfig.find((o) => o.category === "model")?.current ?? null;
    for (const opt of prefillConfig) {
      if (!opt.current || isExcludedAutomationOption(opt)) continue;
      if (isPerModelOption(opt)) {
        if (initialModel) {
          byModel[initialModel] = { ...byModel[initialModel], [opt.id]: opt.current };
        } else {
          unscopedPerModel[opt.id] = opt.current;
        }
      } else {
        base[opt.id] = opt.current;
      }
    }
    return { base, byModel, unscopedPerModel };
  }
  return EMPTY_CONFIG_CHOICES;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toDatetimeLocalValue(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function AutomationDialog({ backend = defaultAutomationsBackend }: { backend?: AutomationsBackend }) {
  const dialog = useAutomations((s) => s.dialog);
  if (!dialog.open) return null;
  const formKey = `${dialog.editing?.id ?? "new"}:${dialog.editing?.updatedMs ?? 0}:${dialog.prefillName}:${dialog.prefillPrompt}:${JSON.stringify(dialog.prefillSettings)}`;
  return <AutomationDialogBody key={formKey} backend={backend} />;
}

function PromptPreview({ text }: { text: string }) {
  const tx = useTx();
  const html = useMarkupHtml({ kind: "markdown", value: text }, true);
  return (
    <div
      className={clsx(styles.promptPreview, selectableText)}
      role="document"
      aria-label={tx("Prompt preview")}
      tabIndex={0}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function PromptContent({ preview }: { preview: boolean }) {
  const tx = useTx();
  const touch = useFormFactor((s) => s.touch);
  const text = useAutomations((s) => s.draftPrompt);
  return (
    <div className={styles.promptContent}>
      <textarea
        id="automation-prompt-input"
        hidden={preview}
        className={styles.promptTextarea}
        {...proseInputProps(touch, { desktopSpellCheck: true })}
        value={text}
        onChange={(e) => setAutomationPrompt(e.target.value)}
        placeholder={tx("Describe what the agent should inspect, verify, or report on each run…")}
      />
      {preview && <PromptPreview text={text || tx("Enter instructions for the agent.")} />}
    </div>
  );
}

export function AutomationPromptEditor() {
  const tx = useTx();
  const Editor = useWorkbenchSlots((s) => s.markdownDraftEditor);
  const [initialValue] = useState(() => useAutomations.getState().draftPrompt);
  const back = (
    <Button
      icon="arrow-left"
      variant="ghost"
      size="small"
      onClick={() => void executeAction("agents.backToAutomation")}
    >
      <T>Back to Automation</T>
    </Button>
  );
  const unavailable = (
    <>
      {back}
      <div role="alert">{tx("Could not open the prompt editor.")}</div>
    </>
  );
  if (!Editor) return unavailable;
  return (
    <ErrorBoundary name="automation prompt" fallback={unavailable}>
      <Slot
        component={Editor}
        initialValue={initialValue}
        onChange={setAutomationPrompt}
        ariaLabel={tx("Prompt Instructions")}
      >
        {back}
        <span className={styles.fieldHint}>
          <T>Draft only. Save in the automation dialog.</T>
        </span>
      </Slot>
    </ErrorBoundary>
  );
}

function AutomationDialogBody({ backend }: { backend: AutomationsBackend }) {
  const tx = useTx();
  const agentSettings = useAgentSettings();
  const dialog = useAutomations((s) => s.dialog);
  const project = useProject((s) => s.project);
  const providers = useVisibleProviders(dialog.editing?.provider);
  const hidden = useAgents((s) => s.hiddenProviders);
  const draftProvider = useAgents((s) => s.draft.provider);

  const editing = dialog.editing;
  const preSettings = dialog.prefillSettings;
  const defaultRoot = project?.root ?? "";
  const fallbackProvider = providers[0]?.id ?? draftProvider ?? "claude";

  const name = useAutomations((s) => s.draftName);
  const [enabled, setEnabled] = useState(() => editing?.enabled ?? true);
  const promptEditor = useAutomations((s) => s.promptEditor);
  const canOpenEditor = useWorkbenchSlots((s) => !!s.markdownDraftEditor);
  const [promptMode, setPromptMode] = useState<"edit" | "preview">("edit");
  const [workspaceMode, setWorkspaceMode] = useState<"project" | "chatOnly">(() => {
    if (editing) return editing.workspace.kind === "chatOnly" ? "chatOnly" : "project";
    return defaultRoot ? "project" : "chatOnly";
  });
  const [projectRoot, setProjectRoot] = useState(() => {
    if (editing && editing.workspace.kind === "project") return editing.workspace.root || defaultRoot;
    return preSettings?.projectRoot ?? defaultRoot;
  });
  const [isolation, setIsolation] = useState<Isolation>(() => {
    if (editing && editing.workspace.kind === "project") return editing.workspace.isolation;
    return preSettings?.isolation ?? "worktree";
  });
  const [baseBranch, setBaseBranch] = useState<string>(() => {
    if (editing && editing.workspace.kind === "project") return editing.workspace.base ?? "";
    return preSettings?.base ?? "";
  });
  const [autoCleanWorktree, setAutoCleanWorktree] = useState(() =>
    editing && editing.workspace.kind === "project" ? editing.workspace.autoCleanWorktree : true,
  );
  const [continuity, setContinuity] = useState<AutomationContinuity>(() => editing?.continuity ?? "newTask");
  const initialProviderId =
    editing?.provider ||
    (preSettings?.provider && !hidden.includes(preSettings.provider) ? preSettings.provider : fallbackProvider);
  const [providerId, setProviderId] = useState(() => initialProviderId);
  const [configChoices, setConfigChoices] = useState<ConfigChoicesState>(() => {
    const state = useAgents.getState();
    const initialProvider = state.providers.find((p) => p.id === initialProviderId);
    const initialCatalog = state.modelCatalogs.get(initialProviderId);
    return initialConfigChoices(editing?.config, preSettings?.config, initialProvider, initialCatalog);
  });
  const [permissions, setPermissions] = useState<AutomationPermissionMode>(() => editing?.permissions ?? "assisted");
  const [mcpOverrides, setMcpOverrides] = useState<Record<string, boolean>>(() => ({
    ...(editing?.mcpOverrides ?? preSettings?.mcpOverrides ?? {}),
  }));
  const [skillOverrides, setSkillOverrides] = useState<Record<string, AgentSkillMode>>(() => ({
    ...(editing?.skillOverrides ?? preSettings?.skillOverrides ?? {}),
  }));
  const [memoryOverrides, setMemoryOverrides] = useState<AgentMemoryOverrides | null>(
    () => editing?.memoryOverrides ?? preSettings?.memoryOverrides ?? null,
  );

  const [triggerKind, setTriggerKind] = useState<TriggerKind>(() => editing?.trigger.kind ?? "weekdays");
  const [timeStr, setTimeStr] = useState(() => {
    const t = editing?.trigger;
    if (t && (t.kind === "daily" || t.kind === "weekdays" || t.kind === "weekly")) {
      return `${pad2(t.hour)}:${pad2(t.minute)}`;
    }
    return "09:00";
  });
  const [hourlyMinute, setHourlyMinute] = useState(() =>
    editing?.trigger.kind === "hourly" ? String(editing.trigger.minute) : "0",
  );
  const [weeklyDays, setWeeklyDays] = useState<number[]>(() =>
    editing?.trigger.kind === "weekly" && editing.trigger.days.length ? [...editing.trigger.days] : [1, 3, 5],
  );
  const [cronExpr, setCronExpr] = useState(() =>
    editing?.trigger.kind === "cron" ? editing.trigger.expression : "0 9 * * MON-FRI",
  );
  const [timeZone, setTimeZone] = useState(() => {
    const t = editing?.trigger;
    if (t && "timeZone" in t && t.timeZone) return t.timeZone;
    return "local";
  });
  const initialOneShotValue = useMemo(
    () =>
      editing?.trigger.kind === "oneShot" && editing.trigger.runAtMs
        ? toDatetimeLocalValue(editing.trigger.runAtMs)
        : null,
    [editing],
  );
  const [oneShotValue, setOneShotValue] = useState(
    () => initialOneShotValue ?? toDatetimeLocalValue(Date.now() + 3_600_000),
  );
  const [misfirePolicy, setMisfirePolicy] = useState<string>(() => editing?.misfirePolicy ?? "default");
  const [allowAgentSchedule, setAllowAgentSchedule] = useState(() => editing?.allowAgentSchedule ?? false);
  const [clearOverride, setClearOverride] = useState(false);
  const [maxRunsStr, setMaxRunsStr] = useState(() => (editing?.maxRuns != null ? String(editing.maxRuns) : ""));
  const [disableAfterStr, setDisableAfterStr] = useState(() =>
    editing?.disableAfterMs ? toDatetimeLocalValue(editing.disableAfterMs).slice(0, 10) : "",
  );
  // Expand Advanced automatically when editing a schedule with non-default advanced options.
  const [advancedOpen, setAdvancedOpen] = useState(() =>
    Boolean(
      editing &&
      (editing.allowAgentSchedule ||
        editing.permissions !== "assisted" ||
        editing.continuity !== "newTask" ||
        editing.misfirePolicy != null ||
        editing.maxRuns != null ||
        editing.disableAfterMs != null ||
        (editing.workspace.kind === "project" && !editing.workspace.autoCleanWorktree)),
    ),
  );

  const [fetchedBranches, setFetchedBranches] = useState<{ root: string; list: Branch[] }>({ root: "", list: [] });
  const [previewState, setPreviewState] = useState<{ runs: number[]; error: string | null }>({
    runs: [],
    error: null,
  });
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (workspaceMode !== "project" || !projectRoot || !isTauri()) return;
    let active = true;
    void call(commands.vcsBranches(project?.workspace ? projectRoot : null))
      .then((list) => {
        if (active) setFetchedBranches({ root: projectRoot, list: list.filter((b) => !b.remote) });
      })
      .catch(() => {
        if (active) setFetchedBranches({ root: projectRoot, list: [] });
      });
    return () => {
      active = false;
    };
  }, [workspaceMode, projectRoot, project?.workspace]);

  const currentTrigger = useMemo<AutomationTrigger>(() => {
    const [hRaw, mRaw] = timeStr.split(":");
    const hour = Math.max(0, Math.min(23, Number(hRaw) || 0));
    const minute = Math.max(0, Math.min(59, Number(mRaw) || 0));
    const tz = timeZone.trim() || "local";
    switch (triggerKind) {
      case "manual":
        return { kind: "manual" };
      case "hourly":
        return { kind: "hourly", minute: Math.max(0, Math.min(59, Number(hourlyMinute) || 0)), timeZone: tz };
      case "daily":
        return { kind: "daily", hour, minute, timeZone: tz };
      case "weekdays":
        return { kind: "weekdays", hour, minute, timeZone: tz };
      case "weekly":
        return { kind: "weekly", days: weeklyDays, hour, minute, timeZone: tz };
      case "cron":
        return { kind: "cron", expression: cronExpr.trim(), timeZone: tz };
      case "oneShot": {
        if (editing?.trigger.kind === "oneShot" && initialOneShotValue && oneShotValue === initialOneShotValue) {
          return editing.trigger;
        }
        const parsed = Date.parse(oneShotValue);
        return { kind: "oneShot", runAtMs: Number.isFinite(parsed) ? parsed : null };
      }
    }
  }, [triggerKind, timeStr, hourlyMinute, weeklyDays, cronExpr, timeZone, oneShotValue, editing, initialOneShotValue]);

  const pendingOverrideMs = editing?.nextRunOverrideMs ?? null;
  const pendingPromptOverride = editing?.nextPromptOverride ?? null;
  const triggerChanged = Boolean(editing && !triggersEqual(editing.trigger, currentTrigger));
  const parsedMaxRuns = maxRunsStr.trim() ? Number(maxRunsStr.trim()) : null;
  const maxRunsBlocksOverride = Boolean(
    editing && parsedMaxRuns && parsedMaxRuns > 0 && editing.runCount >= Math.round(parsedMaxRuns),
  );
  const parsedDisableAfterMs = disableAfterStr.trim() ? Date.parse(`${disableAfterStr.trim()}T23:59:59`) : null;
  const disableAfterBlocksOverride = Boolean(
    pendingOverrideMs != null &&
    parsedDisableAfterMs &&
    Number.isFinite(parsedDisableAfterMs) &&
    pendingOverrideMs >= parsedDisableAfterMs,
  );
  const willPreserveOverride = Boolean(
    pendingOverrideMs != null &&
    !clearOverride &&
    enabled &&
    allowAgentSchedule &&
    !triggerChanged &&
    !maxRunsBlocksOverride &&
    !disableAfterBlocksOverride,
  );
  const canToggleKeepOverride = Boolean(
    pendingOverrideMs != null &&
    enabled &&
    allowAgentSchedule &&
    !triggerChanged &&
    !maxRunsBlocksOverride &&
    !disableAfterBlocksOverride,
  );

  useEffect(() => {
    if (currentTrigger.kind === "manual") return;
    let live = true;
    void backend
      .previewSchedule(currentTrigger, 3)
      .then((runs) => {
        if (live) setPreviewState({ runs, error: null });
      })
      .catch((e: unknown) => {
        if (live) setPreviewState({ runs: [], error: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      live = false;
    };
  }, [currentTrigger, backend]);

  const branches =
    workspaceMode === "project" && fetchedBranches.root === projectRoot ? fetchedBranches.list : EMPTY_BRANCHES;
  const previewRuns = currentTrigger.kind === "manual" ? [] : previewState.runs;
  const previewError = currentTrigger.kind === "manual" ? null : previewState.error;

  const selectedProvider = providers.find((p) => p.id === providerId);
  const catalog = useAgents((s) => s.modelCatalogs.get(selectedProvider?.id ?? ""));
  const requestingModels = useAgents((s) => s.modelRequests.has(selectedProvider?.id ?? ""));
  const requestTarget = useAgents((s) => s.modelRequestTargets.get(selectedProvider?.id ?? ""));
  const providerDefaultsMap = useMemo(
    () => (selectedProvider && agentSettings.defaults[selectedProvider.id]) || {},
    [selectedProvider, agentSettings.defaults],
  );

  const typedModels = useProject((s) => customModels(selectedProvider, s.settings));

  // Exclude interactive permission/approval controls here so they don't conflict with Unattended Permissions.
  const providerConfig = useMemo<AgentConfigOption[]>(() => {
    const offered = catalog?.config ?? selectedProvider?.config ?? [];
    const priorModel = selectedProvider?.config.find((o) => o.category === "model");
    const source =
      priorModel && configChoices.base[priorModel.id] !== undefined && !offered.some((o) => o.category === "model")
        ? [...offered, { ...priorModel, values: [] }]
        : offered;
    const base = withCustomModels(source, typedModels).filter(
      (o) => !isPerModelOption(o) && !isExcludedAutomationOption(o),
    );
    const resolved = base.map((o) => {
      const explicit = configChoices.base[o.id];
      const choice = explicit ?? providerDefaultsMap[o.id];
      return {
        ...o,
        defaultValue: o.defaultValue ?? o.current,
        current:
          o.category === "model" && explicit !== undefined
            ? explicit
            : choice !== undefined && o.values.some((v) => v.value === choice)
              ? choice
              : o.current,
      };
    });
    const model = resolved.find((o) => o.category === "model")?.current;
    if (model) {
      const modelChoices = {
        ...configChoices.unscopedPerModel,
        ...configChoices.byModel[model],
      };
      resolved.push(
        ...(
          draftModelSettings(
            (catalog ?? selectedProvider)?.thoughtLevels?.[model],
            modelChoices,
            providerDefaultsMap,
            selectedProvider?.base ?? selectedProvider?.id,
          ) ?? []
        ).filter((o) => !isExcludedAutomationOption(o)),
      );
    }
    return resolved;
  }, [catalog, selectedProvider, configChoices, providerDefaultsMap, typedModels]);

  const modelOption = providerConfig.find((o) => o.category === "model");
  const selectedModel = modelOption?.current ?? null;
  const selectedModelRef = useRef(selectedModel);
  useEffect(() => {
    selectedModelRef.current = selectedModel;
  }, [selectedModel]);
  const attemptedModels = useRef(new Set<string>());
  const providerLaunch =
    selectedProvider &&
    JSON.stringify([selectedProvider.program, selectedProvider.args, selectedProvider.env, selectedProvider.command]);
  const selectedProviderId = selectedProvider?.id;
  const selectedProviderInstalled = Boolean(selectedProvider?.installed);
  const canRefreshModels = Boolean(selectedProviderInstalled && isTauri());

  useEffect(() => {
    if (!selectedProviderId || !canRefreshModels) return;
    const refresh = () => void refreshModelsForProvider(selectedProviderId, false, selectedModelRef.current);
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [selectedProviderId, canRefreshModels, providerLaunch, project?.root]);

  const thoughtLevelsLoaded = Boolean(
    selectedModel && Object.hasOwn((catalog ?? selectedProvider)?.thoughtLevels ?? {}, selectedModel),
  );
  const unknownModelSettings = Boolean(
    selectedModel &&
    modelOption?.values.some((v) => v.value === selectedModel) &&
    !typedModels?.includes(selectedModel) &&
    !thoughtLevelsLoaded,
  );
  useEffect(() => {
    if (!selectedProviderId || !canRefreshModels || !selectedModel || !unknownModelSettings) return;
    const key = JSON.stringify([selectedProviderId, providerLaunch, project?.root, selectedModel]);
    if (requestTarget === selectedModel) attemptedModels.current.add(key);
    if (requestingModels || catalog?.refreshing || attemptedModels.current.has(key)) return;
    attemptedModels.current.add(key);
    void refreshModelsForProvider(selectedProviderId, false, selectedModel);
  }, [
    selectedProviderId,
    canRefreshModels,
    providerLaunch,
    project?.root,
    selectedModel,
    unknownModelSettings,
    requestingModels,
    catalog,
    requestTarget,
  ]);
  const currentModelRequest = requestTarget === undefined || requestTarget === selectedModel;

  const handleProviderChange = (nextProviderId: string) => {
    if (nextProviderId === providerId) return;
    setProviderId(nextProviderId);
    setConfigChoices(EMPTY_CONFIG_CHOICES);
  };

  const handleConfigChange = (id: string, value: string) => {
    const target = providerConfig.find((o) => o.id === id);
    const currentModel = modelOption?.current ?? null;
    if (currentModel && target && isPerModelOption(target)) {
      setConfigChoices((prev) => ({
        ...prev,
        byModel: {
          ...prev.byModel,
          [currentModel]: { ...prev.byModel[currentModel], [id]: value },
        },
      }));
      return;
    }
    setConfigChoices((prev) => ({
      ...prev,
      base: { ...prev.base, [id]: value },
      ...(target?.category === "model" && value !== currentModel
        ? {
            byModel:
              currentModel && Object.keys(prev.unscopedPerModel).length > 0
                ? {
                    ...prev.byModel,
                    [currentModel]: { ...prev.unscopedPerModel, ...prev.byModel[currentModel] },
                  }
                : prev.byModel,
            unscopedPerModel: {},
          }
        : {}),
    }));
  };

  const providerSelectOptions = useMemo<SelectOption[]>(() => {
    const built = buildProviderOptions(providers, tx).filter((o) => o.value !== ADD_AGENT);
    if (built.length || hidden.length) return built;
    return [
      { value: "claude", label: "Claude Code" },
      { value: "codex", label: "Codex" },
      { value: "copilot", label: "GitHub Copilot" },
      { value: "gemini", label: "Gemini CLI" },
    ];
  }, [providers, hidden, tx]);

  const workspaceProjects = project?.workspace?.projects ?? (project?.root ? [project.root] : []);
  const branchOptions = useMemo<SelectOption[]>(
    () => [{ value: "", label: tx("Current HEAD") }, ...branches.map((b) => ({ value: b.name, label: b.name }))],
    [branches, tx],
  );

  const permissionSummary = tx(PERMISSION_OPTIONS.find((o) => o.value === permissions)?.label ?? "Accept edits");
  const continuitySummary = continuity === "sameTask" ? tx("Rolling session") : tx("Fresh session");

  const toggleWeekday = (day: number) => {
    setWeeklyDays((cur) =>
      cur.includes(day) ? (cur.length > 1 ? cur.filter((d) => d !== day) : cur) : [...cur, day].sort(),
    );
  };

  const handleSave = async () => {
    const promptText = useAutomations.getState().draftPrompt;
    if (!name.trim()) {
      setSaveError(tx("Enter a name for the automation."));
      return;
    }
    if (!promptText.trim()) {
      setPromptMode("edit");
      setSaveError(tx("Enter instructions for the agent."));
      return;
    }
    if (previewError) {
      setSaveError(previewError);
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const modelChoices = selectedModel
        ? { ...configChoices.unscopedPerModel, ...configChoices.byModel[selectedModel] }
        : configChoices.unscopedPerModel;
      const choices: AgentConfigChoice[] = [];
      const seenIds = new Set<string>();
      const pushChoice = (id: string, value: string) => {
        if (!value || seenIds.has(id) || EXCLUDED_AUTOMATION_OPTION_IDS.has(id)) return;
        seenIds.add(id);
        choices.push({ id, value });
      };

      if (providerConfig.length === 0 && editing && providerId === editing.provider) {
        for (const c of editing.config) pushChoice(c.id, c.value);
      } else {
        for (const o of providerConfig) {
          if (isExcludedAutomationOption(o)) continue;
          // An untouched Codex tier inherits the runtime's default; explicit choice must still be sent.
          const value = o.id === "service_tier" ? (modelChoices[o.id] ?? providerDefaultsMap[o.id] ?? null) : o.current;
          if (value === null) continue;
          const valid = o.values.length === 0 || o.values.some((v) => v.value === value);
          const untouchedSavedModel =
            o.category === "model" &&
            Boolean(editing && providerId === editing.provider) &&
            editing!.config.some((c) => c.id === o.id && c.value === value);
          if (valid || untouchedSavedModel) pushChoice(o.id, value);
        }
        // Preserve previously saved per-model settings if the user saves before `thoughtLevels` load.
        if (selectedModel && !thoughtLevelsLoaded) {
          for (const [id, value] of Object.entries(modelChoices)) pushChoice(id, value);
        }
      }
      const maxRunsNum = maxRunsStr.trim() ? Number(maxRunsStr.trim()) : null;
      const disableAfterMs = disableAfterStr.trim() ? Date.parse(`${disableAfterStr.trim()}T23:59:59`) : null;
      await backend.save({
        id: editing?.id ?? null,
        name: name.trim(),
        enabled,
        prompt: { text: promptText, files: [], images: [] },
        workspace:
          workspaceMode === "chatOnly" || !projectRoot
            ? { kind: "chatOnly" }
            : {
                kind: "project",
                root: projectRoot,
                isolation,
                base: isolation === "worktree" && baseBranch ? baseBranch : null,
                autoCleanWorktree: isolation === "worktree" && continuity === "newTask" ? autoCleanWorktree : false,
              },
        continuity,
        provider: providerId,
        config: choices,
        permissions,
        mcpOverrides,
        skillOverrides,
        memoryOverrides,
        trigger: currentTrigger,
        allowAgentSchedule,
        clearOverride,
        misfirePolicy: misfirePolicy === "default" ? null : (misfirePolicy as AutomationMisfirePolicy),
        maxRuns: maxRunsNum && maxRunsNum > 0 ? Math.round(maxRunsNum) : null,
        disableAfterMs: disableAfterMs && Number.isFinite(disableAfterMs) ? disableAfterMs : null,
      });
      await refreshAutomations(backend);
      closeAutomationDialog();
    } catch (e: unknown) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={dialog.open && promptEditor !== "tab"}
      restoreFocus={() => useAutomations.getState().promptEditor !== "tab"}
      onClose={async () => {
        if (promptEditor === "inline" || (await confirmDiscardAutomationPrompt())) closeAutomationDialog();
      }}
      title={editing ? tx("Edit Automation") : tx("New Automation")}
      width={560}
      maxHeight={760}
      resizable="both"
      footerStart={<Checkbox checked={enabled} onChange={setEnabled} label="Active schedule" />}
      buttons={[
        { label: "Cancel", role: "cancel" },
        {
          label: editing ? "Save Changes" : "Create Automation",
          role: "default",
          disabled:
            saving ||
            !!previewError ||
            !providerId ||
            (providerId !== editing?.provider && hidden.includes(providerId)),
          onClick: () => void handleSave(),
        },
      ]}
    >
      <div className={styles.dialogForm}>
        {saveError && (
          <div className={styles.errorBox} role="alert">
            <Icon name="error" size={14} />
            <span>{saveError}</span>
          </div>
        )}

        <div className={styles.fieldRow}>
          <div className={styles.fieldGroup}>
            <label className={styles.fieldLabel} htmlFor="automation-name-input">
              <T>Name</T>
            </label>
            <Input
              id="automation-name-input"
              value={name}
              onChange={(e) => useAutomations.setState({ draftName: e.target.value })}
              placeholder="Morning PR & CI Triage"
            />
          </div>

          <div className={styles.fieldGroup}>
            <span className={styles.fieldLabel}>
              <T>Agent</T>
            </span>
            <Select
              aria-label={tx("Agent")}
              value={providerId}
              options={providerSelectOptions}
              onChange={handleProviderChange}
            />
          </div>
        </div>

        <div className={styles.fieldGroup}>
          <div className={styles.promptHeader}>
            <label className={styles.fieldLabel} htmlFor="automation-prompt-input">
              <T>Prompt Instructions</T>
            </label>
            <div className={styles.promptActions}>
              <SegmentedControl
                aria-label="Prompt view"
                options={[
                  { value: "edit", label: "Edit" },
                  { value: "preview", label: "Preview" },
                ]}
                value={promptMode}
                onChange={setPromptMode}
              />
              {canOpenEditor && (
                <Button
                  variant="ghost"
                  size="small"
                  icon="edit-source"
                  disabled={saving}
                  data-autofocus={promptEditor === "returned" ? "" : undefined}
                  onClick={() => void executeAction("agents.openAutomationPrompt")}
                >
                  <T>Open in Editor</T>
                </Button>
              )}
            </div>
          </div>
          <div className={styles.promptBox}>
            <PromptContent preview={promptMode === "preview"} />
            <div className={styles.promptBar}>
              <ConfigPickers
                key={providerId}
                provider={providerId}
                config={providerConfig}
                onChange={handleConfigChange}
                modelRefresh={
                  canRefreshModels && selectedProvider
                    ? {
                        draft: true,
                        refreshing: requestingModels || (catalog?.refreshing ?? false),
                        loadingSettings: unknownModelSettings && (requestingModels || (catalog?.refreshing ?? false)),
                        retryAtMs:
                          currentModelRequest || (!unknownModelSettings && !catalog?.error)
                            ? (catalog?.retryAtMs ?? null)
                            : null,
                        error: !requestingModels && currentModelRequest ? (catalog?.error ?? null) : null,
                        onRefresh: () => void refreshModelsForProvider(selectedProvider.id, true, selectedModel),
                      }
                    : undefined
                }
              />
              <McpPicker provider={providerId} overrides={mcpOverrides} onChange={setMcpOverrides} />
              <SkillsPicker provider={providerId} overrides={skillOverrides} onChange={setSkillOverrides} />
              <MemoryPicker provider={providerId} overrides={memoryOverrides} onChange={setMemoryOverrides} />
            </div>
          </div>
        </div>

        <div className={styles.fieldRow}>
          <div className={styles.fieldGroup}>
            <span className={styles.fieldLabel}>
              <T>Schedule</T>
            </span>
            <Select
              aria-label={tx("Schedule")}
              value={triggerKind}
              options={SCHEDULE_KIND_OPTIONS}
              onChange={(v) => setTriggerKind(v)}
            />
          </div>

          {(triggerKind === "daily" || triggerKind === "weekdays" || triggerKind === "weekly") && (
            <div className={styles.fieldGroup}>
              <label className={styles.fieldLabel} htmlFor="automation-time-input">
                <T>Run Time</T>
              </label>
              <Input
                id="automation-time-input"
                type="time"
                value={timeStr}
                onChange={(e) => setTimeStr(e.target.value)}
              />
            </div>
          )}

          {triggerKind === "hourly" && (
            <div className={styles.fieldGroup}>
              <label className={styles.fieldLabel} htmlFor="automation-minute-input">
                <T>Minute Past Hour (0–59)</T>
              </label>
              <Input
                id="automation-minute-input"
                type="number"
                min={0}
                max={59}
                value={hourlyMinute}
                onChange={(e) => setHourlyMinute(e.target.value)}
              />
            </div>
          )}

          {triggerKind === "oneShot" && (
            <div className={styles.fieldGroup}>
              <label className={styles.fieldLabel} htmlFor="automation-oneshot-input">
                <T>Run Once At</T>
              </label>
              <Input
                id="automation-oneshot-input"
                type="datetime-local"
                value={oneShotValue}
                onChange={(e) => setOneShotValue(e.target.value)}
              />
            </div>
          )}
        </div>

        {triggerKind === "weekly" && (
          <div className={styles.fieldGroup}>
            <span className={styles.fieldLabel}>
              <T>Days of Week</T>
            </span>
            <div className={styles.weekdayRow}>
              {WEEKDAYS.map((w) => (
                <button
                  key={w.day}
                  type="button"
                  className={clsx(styles.dayBtn, weeklyDays.includes(w.day) && styles.dayBtnActive)}
                  aria-pressed={weeklyDays.includes(w.day)}
                  onClick={() => toggleWeekday(w.day)}
                >
                  {tx(w.label)}
                </button>
              ))}
            </div>
          </div>
        )}

        {triggerKind === "cron" && (
          <div className={styles.fieldRow}>
            <div className={styles.fieldGroup}>
              <label className={styles.fieldLabel} htmlFor="automation-cron-input">
                <T>Cron Expression (5-field)</T>
              </label>
              <Input
                id="automation-cron-input"
                value={cronExpr}
                onChange={(e) => setCronExpr(e.target.value)}
                placeholder="0 9,15 * * MON-FRI"
              />
            </div>
            <div className={styles.fieldGroup}>
              <label className={styles.fieldLabel} htmlFor="automation-tz-input">
                <T>Time Zone</T>
              </label>
              <Input
                id="automation-tz-input"
                value={timeZone}
                onChange={(e) => setTimeZone(e.target.value)}
                placeholder="America/Los_Angeles"
              />
            </div>
          </div>
        )}

        {pendingOverrideMs != null && (
          <div
            className={clsx(styles.overrideCard, !willPreserveOverride && styles.overrideCardClearing)}
            data-testid="automation-dialog-override"
          >
            <div className={styles.overrideHeader}>
              <span className={styles.overrideTitle}>
                <Icon name="clock" size={13} />
                <strong>
                  <T>Next run (scheduled by agent):</T>
                </strong>
                <span>{formatShortTimestamp(pendingOverrideMs)}</span>
              </span>
              {willPreserveOverride ? (
                <Button size="small" onClick={() => setClearOverride(true)}>
                  <T>Clear override</T>
                </Button>
              ) : canToggleKeepOverride ? (
                <Button size="small" onClick={() => setClearOverride(false)}>
                  <T>Keep override</T>
                </Button>
              ) : null}
            </div>
            {willPreserveOverride ? (
              pendingPromptOverride ? (
                <div className={styles.overridePrompt}>“{pendingPromptOverride}”</div>
              ) : null
            ) : (
              <div className={styles.fieldHint}>
                <T>Will be cleared when you save.</T>
              </div>
            )}
          </div>
        )}

        {triggerKind !== "manual" && (
          <div className={styles.previewLine} data-testid="automation-schedule-preview">
            {previewError ? (
              <span className={styles.previewError}>{previewError}</span>
            ) : previewRuns.length > 0 ? (
              <>
                <span className={styles.previewLabel}>
                  {willPreserveOverride ? <T>Fallback schedule:</T> : <T>Upcoming runs:</T>}
                </span>
                <span>{previewRuns.map((ms) => formatShortTimestamp(ms)).join(" · ")}</span>
              </>
            ) : willPreserveOverride && triggerKind === "oneShot" ? (
              <span>
                <T>Seed run already completed; next run is scheduled by the agent above.</T>
              </span>
            ) : (
              <span>
                <T>No future runs match this schedule.</T>
              </span>
            )}
          </div>
        )}

        <div className={styles.workspaceRow}>
          <div className={styles.fieldGroup}>
            <span className={styles.fieldLabel}>
              <T>Workspace Target</T>
            </span>
            <Select
              aria-label={tx("Workspace Target")}
              value={workspaceMode}
              options={[
                ...(projectRoot ? [{ value: "project", label: tx("Project workspace") }] : []),
                { value: "chatOnly", label: tx("No workspace (chat only)") },
              ]}
              onChange={(v) => setWorkspaceMode(v as "project" | "chatOnly")}
            />
          </div>

          {workspaceMode === "project" && projectRoot && workspaceProjects.length > 1 && (
            <div className={styles.fieldGroup}>
              <span className={styles.fieldLabel}>
                <T>Repository</T>
              </span>
              <Select
                aria-label={tx("Repository")}
                value={projectRoot}
                options={workspaceProjects.map((p) => ({ value: p, label: basename(p) }))}
                onChange={setProjectRoot}
              />
            </div>
          )}

          {workspaceMode === "project" && projectRoot && (
            <div className={styles.fieldGroup}>
              <span className={styles.fieldLabel}>
                <T>Checkout Isolation</T>
              </span>
              <Select
                aria-label={tx("Checkout Isolation")}
                value={isolation}
                options={[
                  { value: "worktree", label: tx("Isolated Git worktree"), detail: tx("Recommended") },
                  { value: "local", label: tx("Local checkout") },
                ]}
                onChange={(v) => setIsolation(v as Isolation)}
              />
            </div>
          )}

          {workspaceMode === "project" && projectRoot && isolation === "worktree" && (
            <div className={styles.fieldGroup}>
              <span className={styles.fieldLabel}>
                <T>Base Branch</T>
              </span>
              <Select
                aria-label={tx("Base Branch")}
                value={baseBranch}
                options={branchOptions}
                onChange={setBaseBranch}
              />
            </div>
          )}
        </div>

        <div className={styles.advancedSection}>
          <button
            type="button"
            className={styles.advancedToggle}
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((v) => !v)}
          >
            <span className={styles.advancedTitle}>
              <Icon name={advancedOpen ? "chevron-down" : "chevron-right"} size={13} />
              <T>Advanced</T>
            </span>
            {!advancedOpen && (
              <span className={styles.advancedSummary}>
                {permissionSummary} · {continuitySummary}
                {allowAgentSchedule ? ` · ${tx("Self-scheduling")}` : ""}
              </span>
            )}
          </button>

          {advancedOpen && (
            <div className={styles.advancedBody}>
              <div className={styles.fieldGroup}>
                <Checkbox
                  checked={allowAgentSchedule}
                  onChange={setAllowAgentSchedule}
                  label="Allow agent to schedule its next run (unattended)"
                />

                {allowAgentSchedule && (
                  <div className={styles.fieldHint}>
                    <T>
                      Active runs of this automation can call schedule_next_run over MCP to set a one-time next-run
                      override (keeping the base schedule and prompt intact; 60s minimum delay, respects Stop After Runs
                      and Disable After Date).
                    </T>
                    {triggerKind === "oneShot" && (
                      <>
                        {" "}
                        <T>
                          With One-shot, the schedule stays active while a run executes and disables automatically once
                          a run finishes without scheduling another.
                        </T>
                      </>
                    )}
                  </div>
                )}
              </div>

              <div className={styles.fieldGroup}>
                <div className={styles.fieldRow}>
                  <div className={styles.fieldGroup}>
                    <span className={styles.fieldLabel}>
                      <T>Unattended Permissions</T>
                    </span>
                    <Select
                      aria-label={tx("Unattended Permissions")}
                      value={permissions}
                      options={PERMISSION_OPTIONS}
                      onChange={(v) => setPermissions(v)}
                    />
                  </div>

                  <div className={styles.fieldGroup}>
                    <span className={styles.fieldLabel}>
                      <T>Session Continuity</T>
                    </span>
                    <Select
                      aria-label={tx("Session Continuity")}
                      value={continuity}
                      options={CONTINUITY_OPTIONS}
                      onChange={(v) => setContinuity(v)}
                    />
                  </div>
                </div>

                {agentSettings.newTaskApprovals === "ask" && permissions !== "default" && (
                  <div className={styles.fieldHint}>
                    <T>
                      Your interactive New Tasks setting is Asking for approval, so scheduled turns are capped to ask
                      before edits and commands.
                    </T>
                  </div>
                )}

                {agentSettings.newTaskApprovals === "auto" && permissions === "allowAll" && (
                  <div className={styles.fieldHint}>
                    <T>
                      Your interactive New Tasks setting is Auto, so scheduled turns are capped to the agent's auto
                      mode, or to asking before edits and commands if it has none.
                    </T>
                  </div>
                )}

                {permissions === "allowAll" && workspaceMode === "project" && isolation === "local" && (
                  <div className={styles.fieldHint} style={{ color: "var(--warning)" }}>
                    <T>
                      Warning: Autonomous mode on a local checkout can modify your working files directly. Prefer an
                      isolated Git worktree.
                    </T>
                  </div>
                )}
              </div>

              {workspaceMode === "project" && isolation === "worktree" && continuity === "newTask" && (
                <Checkbox
                  checked={autoCleanWorktree}
                  onChange={setAutoCleanWorktree}
                  label="Auto-delete temporary worktree when the run makes zero file changes"
                />
              )}

              <div className={styles.fieldRow}>
                <div className={styles.fieldGroup}>
                  <span className={styles.fieldLabel}>
                    <T>Missed Schedule Policy</T>
                  </span>
                  <Select
                    aria-label={tx("Missed Schedule Policy")}
                    value={misfirePolicy}
                    options={MISFIRE_OPTIONS}
                    onChange={setMisfirePolicy}
                  />
                </div>

                <div className={styles.fieldGroup}>
                  <label className={styles.fieldLabel} htmlFor="automation-max-runs-input">
                    <T>Stop After Runs (optional)</T>
                  </label>
                  <Input
                    id="automation-max-runs-input"
                    type="number"
                    min={1}
                    value={maxRunsStr}
                    onChange={(e) => setMaxRunsStr(e.target.value)}
                    placeholder="50"
                  />
                </div>
              </div>

              <div className={styles.fieldRow}>
                <div className={styles.fieldGroup}>
                  <label className={styles.fieldLabel} htmlFor="automation-disable-after-input">
                    <T>Disable After Date (optional)</T>
                  </label>
                  <Input
                    id="automation-disable-after-input"
                    type="date"
                    value={disableAfterStr}
                    onChange={(e) => setDisableAfterStr(e.target.value)}
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}
