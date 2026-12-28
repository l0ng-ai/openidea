/**
 * Model and settings controls shared by the New Task and session composers.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import type { AgentConfigOption } from "@/bindings";
import { useFormFactor } from "@/platform/formFactor";
import { tx as text, useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { Dialog, Icon, IconButton, Popup, Select, T, Toggle } from "@/ui";
import { SelectListbox, type SelectOption } from "@/ui/Select";
import { Spinner } from "@/ui/Spinner";
import {
  isContextOption,
  isUncategorizedBooleanOption,
  mainOptions,
  modelConfigOptions,
  modeIcon,
  TASK_ONLY_APPROVAL,
  UNREPORTED_MODEL,
} from "./composerModel";
import { agentIcon, customModels, setCustomModels, togglePinnedModel, useAgents } from "./store";
import styles from "./Composer.module.css";

/** Long or multi-provider model catalogs benefit from search and pinning; short lists stay clean. */
export function isLongModelList(option: AgentConfigOption): boolean {
  return option.values.length > 8 || option.values.some((v) => v.value.includes("/"));
}

const OPAQUE_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function configPickerOptions(
  option: AgentConfigOption,
  pinned: readonly string[] = [],
  /** Without each model's description: the model popup lists names only, except when labels collide. */
  descriptions = true,
): SelectOption[] {
  if (option.category !== "model") {
    return option.values.map((v) => pickerValueOption(option, v));
  }
  const pinnedSet = new Set(pinned);
  const seenValues = new Set<string>();
  const parsed = option.values.flatMap((v) => {
    if (seenValues.has(v.value)) return [];
    seenValues.add(v.value);
    const slash = v.value.indexOf("/");
    const prefix = slash >= 0 ? v.value.slice(0, slash) : "";
    // A generated id (Qoder's `qoder-custom-<uuid>`) names no provider a user would recognise:
    // its models are listed without a group, under their names.
    const provider = OPAQUE_ID.test(prefix) ? "" : prefix;
    const path = slash >= 0 ? v.value.slice(slash + 1) : "";
    // Prefer the agent-reported display name (e.g. "opencode/Beam Free" → "Beam Free"); agents
    // that just echo the id keep the compact id tail. The raw id stays in the detail line.
    const reported = prefix && v.name.startsWith(`${prefix}/`) ? v.name.slice(prefix.length + 1).trim() : v.name;
    const label = path
      ? reported && reported !== path
        ? reported
        : path.slice(path.lastIndexOf("/") + 1)
      : v.name || v.value;
    return [{ v, provider, path, label }];
  });

  const labelCounts = new Map<string, number>();
  const descCounts = new Map<string, number>();
  for (const item of parsed) {
    labelCounts.set(item.label, (labelCounts.get(item.label) ?? 0) + 1);
    if (item.v.description) {
      const key = `${item.label}\0${item.v.description}`;
      descCounts.set(key, (descCounts.get(key) ?? 0) + 1);
    }
  }

  const buildItem = ({
    v,
    provider,
    path,
    label,
  }: (typeof parsed)[number]): { provider: string; opt: SelectOption } => {
    const collides = (labelCounts.get(label) ?? 0) > 1;
    const mult = v.usageMultiplier && !v.description?.startsWith(v.usageMultiplier) ? v.usageMultiplier : undefined;
    const uniqueDesc =
      v.description && (descCounts.get(`${label}\0${v.description}`) ?? 0) === 1 ? v.description : undefined;
    const disambiguator = collides
      ? uniqueDesc || (!path && v.value !== label ? v.value : undefined) || v.description || undefined
      : undefined;
    const descPart = descriptions ? v.description || undefined : disambiguator;
    const idPart = path || (collides && !descPart && v.value !== label ? v.value : undefined);
    const parts = [idPart, mult, descPart].filter((p): p is string => !!p);
    const detail = parts.length > 0 ? parts.join(" · ") : undefined;
    return {
      provider,
      opt: { value: v.value, label, verbatim: true, detail, verbatimDetail: true, keywords: provider },
    };
  };

  const pinnedItems: SelectOption[] = [];
  const groups = new Map<string, SelectOption[]>();
  for (const item of parsed) {
    const { provider, opt } = buildItem(item);
    if (pinnedSet.has(item.v.value)) {
      pinnedItems.push(opt);
      continue;
    }
    const bucket = groups.get(provider) ?? [];
    bucket.push(opt);
    groups.set(provider, bucket);
  }
  const plain = groups.get("") ?? [];
  groups.delete("");
  return [
    ...(pinnedItems.length > 0 ? [{ value: "__pinned__", label: "Pinned", section: true }, ...pinnedItems] : []),
    ...(pinnedItems.length > 0 && plain.length > 0 ? [{ value: "__models__", label: "Models", section: true }] : []),
    ...plain,
    ...[...groups].flatMap(([provider, items]) => [
      { value: provider, label: provider, verbatim: true, section: true },
      ...items,
    ]),
  ];
}

/** The search box of a model list that also takes an ID the agent doesn't list. */
export const typedModelSearch = {
  searchable: true,
  searchPlaceholder: "Search or enter a model ID",
  customOption: (id: string): SelectOption => ({ value: id, label: text`Use "${id}"`, verbatim: true, icon: "plus" }),
};

/** Lets the search find models by ID as well as by name. */
export const findableById = (options: SelectOption[]) =>
  options.map((o) => (o.section ? o : { ...o, keywords: `${o.keywords ?? ""} ${o.value}` }));

function isClientApproval(option: AgentConfigOption): boolean {
  return option.id === TASK_ONLY_APPROVAL || option.id === "openidea.cursor.approval";
}

// The external ACP adapter also uses "ultracode" but supplies its own copy.
function isNativeUltracode(option: AgentConfigOption): boolean {
  return (
    option.id === "ultracode" &&
    option.name === "Ultracode" &&
    option.description === "Run a dynamic workflow on every task, at any effort level"
  );
}

function optionLabel(option: AgentConfigOption, tx: ReturnType<typeof useTx>) {
  return option.id === "ultracode" && !isNativeUltracode(option) ? option.name : tx(option.name);
}

/** Agent text is shown verbatim. Approval text supplied by OpenIDEA uses the catalog. */
function pickerValueOption(option: AgentConfigOption, v: AgentConfigOption["values"][number]): SelectOption {
  const verbatim = !isClientApproval(option);
  return { value: v.value, label: v.name, verbatim, detail: v.description ?? undefined, verbatimDetail: verbatim };
}

/** The on and off values for options presented as switches. */
function switchValues(option: AgentConfigOption): { on: string; off: string } | null {
  const isFast = option.id === "fast" || (option.category === "model_config" && !isContextOption(option.id));
  if (option.category !== "permissions" && !isFast && !isUncategorizedBooleanOption(option)) return null;
  const on = option.values.find((v) => /^(on|true)$/i.test(v.value))?.value;
  const off = option.values.find((v) => /^(off|false)$/i.test(v.value))?.value;
  return on && off ? { on, off } : null;
}

interface ModeApprovalSwitch {
  on: string;
  off: string;
  /** Switch label inside the Mode popup footer (e.g. "Allow All", "Bypass approvals"). */
  label: string;
  /** The label is the agent's name for the "on" value, shown as written. */
  verbatimLabel?: boolean;
  /** Concise detail shown on the Mode chip when enabled (e.g. "Allow All", "Bypass"). */
  chipLabel: string;
}

/** A two-state permissions or approval option tucked as a switch inside the Mode popup. */
function modeApprovalSwitch(option: AgentConfigOption): ModeApprovalSwitch | null {
  if (option.category === "permissions") {
    const sw = switchValues(option);
    return sw ? { ...sw, label: option.name, chipLabel: option.name } : null;
  }
  if (option.category === "approval" && option.values.length === 2) {
    const on = option.values.find((v) => v.value.toLowerCase() === "bypass");
    const off = option.values.find((v) => v !== on);
    if (on && off) {
      return {
        on: on.value,
        off: off.value,
        label: on.name || option.name,
        verbatimLabel: !!on.name && !isClientApproval(option),
        chipLabel: "Bypass",
      };
    }
  }
  return null;
}

export interface OverflowInput {
  available: number;
  gap: number;
  fixedWidths: readonly number[];
  secondaryWidths: readonly number[];
  detailWidth: number;
  detailIndex: number;
  menuWidth: number;
}

export interface OverflowLayout {
  /** Hide secondary detail text inside chips (e.g. "Allow All" / "Bypass") before collapsing items. */
  compactDetail: boolean;
  /** Number of trailing secondary items moved into the overflow settings menu. */
  collapsedCount: number;
}

/**
 * Decides how many secondary pickers fit on a single toolbar row before spilling into the
 * settings menu: first drops optional chip detail labels, then collapses trailing secondary
 * items one by one from right to left.
 */
export function computeOverflowLayout({
  available,
  gap,
  fixedWidths,
  secondaryWidths,
  detailWidth,
  detailIndex,
  menuWidth,
}: OverflowInput): OverflowLayout {
  if (available <= 0 || secondaryWidths.length === 0) {
    return { compactDetail: false, collapsedCount: 0 };
  }

  const fixedCount = fixedWidths.length;
  const fixedTotal = fixedWidths.reduce((sum, w) => sum + w, 0);

  const widthFor = (kept: number, compactDetail: boolean): number => {
    const hasMenu = kept < secondaryWidths.length;
    const itemCount = fixedCount + kept + (hasMenu ? 1 : 0);
    if (itemCount === 0) return 0;
    let total = fixedTotal;
    for (let i = 0; i < kept; i++) total += secondaryWidths[i]!;
    if (compactDetail && detailWidth > 0 && detailIndex >= 0 && detailIndex < kept) {
      total -= detailWidth;
    }
    if (hasMenu) total += menuWidth;
    return total + gap * (itemCount - 1);
  };

  if (widthFor(secondaryWidths.length, false) <= available) {
    return { compactDetail: false, collapsedCount: 0 };
  }
  if (detailWidth > 0 && detailIndex >= 0 && widthFor(secondaryWidths.length, true) <= available) {
    return { compactDetail: true, collapsedCount: 0 };
  }

  for (let collapsed = 1; collapsed <= secondaryWidths.length; collapsed++) {
    const kept = secondaryWidths.length - collapsed;
    if (kept === 0) return { compactDetail: false, collapsedCount: collapsed };
    if (widthFor(kept, false) <= available) {
      return { compactDetail: false, collapsedCount: collapsed };
    }
    if (detailWidth > 0 && detailIndex >= 0 && detailIndex < kept && widthFor(kept, true) <= available) {
      return { compactDetail: true, collapsedCount: collapsed };
    }
  }

  return { compactDetail: false, collapsedCount: secondaryWidths.length };
}

const selected = (option: AgentConfigOption, value: string | null) =>
  option.values.find((v) => v.value === value) ?? null;

type ChangeOption = (option: string, value: string) => void;

interface ModelRefresh {
  draft?: boolean;
  refreshing: boolean;
  loadingSettings?: boolean;
  retryAtMs: number | null;
  error: string | null;
  onOpen?: () => void;
  onRefresh: () => void;
}

interface ConfigPickerProps {
  provider?: string;
  config: readonly AgentConfigOption[];
  /** Chosen values that override `current`, by option id. */
  values?: Record<string, string>;
  onChange: ChangeOption;
  modelRefresh?: ModelRefresh;
}

function composerOptions(config: readonly AgentConfigOption[], draft = false) {
  const options = mainOptions(config);
  if (draft && !options.some((o) => o.category === "model")) options.unshift(UNREPORTED_MODEL);
  return options;
}

/** On phones the composer presents its provider and settings together. */
export function ComposerConfigPickers({
  provider,
  agentName,
  agentPicker,
  extraControls,
  ...props
}: ConfigPickerProps & {
  agentName: string;
  agentPicker: (phone: boolean) => ReactNode;
  extraControls?: (phone: boolean) => ReactNode;
}) {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  if (!phone)
    return (
      <>
        {agentPicker(false)}
        {extraControls?.(false)}
        <ConfigPickers key={provider} provider={provider} {...props} />
      </>
    );
  return (
    <PhoneConfigPickers
      {...props}
      provider={provider}
      agentName={agentName}
      agentPicker={agentPicker(true)}
      extraControls={extraControls?.(true)}
    />
  );
}

function PhoneConfigPickers({
  config,
  values,
  provider,
  onChange,
  modelRefresh,
  agentName,
  agentPicker,
  extraControls,
}: ConfigPickerProps & { agentName: string; agentPicker: ReactNode; extraControls?: ReactNode }) {
  const tx = useTx();
  const [open, setOpen] = useState(false);
  const icon = useAgents((s) => agentIcon(provider ?? "", s.providers));
  const options = composerOptions(config, modelRefresh?.draft).map((o) => ({
    ...o,
    current: values?.[o.id] ?? o.current,
  }));
  const model = options.find((o) => o.category === "model");
  const name = (model && selected(model, model.current)?.name) || model?.current || agentName;
  const access = options.find((o) => {
    if (!o.current) return false;
    if (o.category === "mode") return modeIcon(o.current) === "unlock";
    return modeApprovalSwitch(o)?.on === o.current;
  });
  const accessName =
    access && (modeApprovalSwitch(access)?.chipLabel ?? selected(access, access.current)?.name ?? access.name);
  return (
    <>
      <button
        type="button"
        className={styles.phoneModel}
        title={tx("Agent settings")}
        aria-label={`${tx("Agent settings")}: ${name}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-description={accessName ? tx(accessName) : undefined}
        onClick={() => setOpen(true)}
      >
        <Icon name={icon} size={16} />
        <span>{name}</span>
        {access && <Icon name="unlock" size={14} />}
        <Icon name="chevron-down" size={12} />
      </button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        phoneBottomSheet
        dismissOnBackdrop
        title={tx("Agent settings")}
      >
        <div className={styles.phoneSettings}>
          <div className={styles.phoneRow}>
            <span>{tx("Agent")}</span>
            {agentPicker || <span>{agentName}</span>}
          </div>
          {options.map((o) => (
            <div className={styles.phoneRow} key={o.id}>
              <span>{settingName(o, tx)}</span>
              {o === model ? (
                <ModelPicker
                  provider={provider}
                  model={o}
                  modelValue={o.current}
                  settings={[]}
                  onChange={onChange}
                  modelRefresh={modelRefresh}
                />
              ) : (
                <Select
                  variant="ghost"
                  aria-label={settingName(o, tx)}
                  value={o.current}
                  placeholder={tx("Default")}
                  options={configPickerOptions(o)}
                  onChange={(value) => onChange(o.id, value)}
                />
              )}
            </div>
          ))}
          {!model && modelRefresh && <ModelRefreshFooter {...modelRefresh} />}
          {extraControls}
        </div>
      </Dialog>
    </>
  );
}

export function ConfigPickers({ provider, config, values, onChange, modelRefresh }: ConfigPickerProps) {
  const tx = useTx();
  const [open, setOpen] = useState(false);
  const [overflow, setOverflow] = useState<OverflowLayout>({ compactDetail: false, collapsedCount: 0 });
  const anchor = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const base = useProviderBase(provider);
  const options = composerOptions(config, modelRefresh?.draft);
  const valueOf = (o: AgentConfigOption) => values?.[o.id] ?? o.current ?? null;
  const model = options.find((o) => o.category === "model");
  const effort = config.find((o) => o.category === "thought_level" && o.values.length > 0);
  const modelConfigs = modelConfigOptions(config);
  const hasCostMeta = model?.values.some((v) => !!v.costCategory || !!v.usageMultiplier || !!v.pricing) ?? false;
  const combinedModel = !!model && (!!modelRefresh || modelConfigs.length > 0 || hasCostMeta || !!effort);
  const tuckedEffort = combinedModel ? (effort ?? null) : null;
  const tuckedModelConfig = new Set(modelConfigs.map((o) => o.id));
  const mode = options.find((o) => o.category === "mode");
  const allowAll = mode && options.find((o) => !!modeApprovalSwitch(o));
  const inline = options.filter(
    (o) => o !== effort && o !== allowAll && !(combinedModel && tuckedModelConfig.has(o.id)),
  );
  if (effort && !tuckedEffort) inline.splice(model ? inline.indexOf(model) + 1 : 0, 0, effort);
  const collapsible = inline.filter((o) => o.category !== "model" && o !== effort);
  // The overflow menu holds everything except the model, effort, and model-specific parameters.
  const secondary = options.filter(
    (o) => o.category !== "model" && o !== effort && !(combinedModel && tuckedModelConfig.has(o.id)),
  );
  const signature = [
    ...inline.map((o) => `${o.id}:${valueOf(o) ?? ""}`),
    ...(tuckedEffort ? [`${tuckedEffort.id}:${valueOf(tuckedEffort) ?? ""}`] : []),
    ...modelConfigs.map((o) => `${o.id}:${valueOf(o) ?? ""}`),
    allowAll ? `${allowAll.id}:${valueOf(allowAll) ?? ""}` : "",
    modelRefresh?.loadingSettings ? "loading" : "",
  ].join("|");

  useLayoutEffect(() => {
    const menuEl = menuRef.current;
    const toolbar = menuEl?.closest<HTMLElement>("[data-composer-toolbar]");
    if (!toolbar) return;

    const measure = () => {
      const style = getComputedStyle(toolbar);
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const available = toolbar.getBoundingClientRect().width - padX;
      if (available <= 0) return;

      toolbar.classList.add(styles.toolbarMeasuring!);
      const gap = parseFloat(style.columnGap) || 0;
      const fixedWidths: number[] = [];
      const secondaryWidths: number[] = [];
      let detailWidth = 0;
      let detailIndex = -1;
      let menuWidth = 0;

      for (const child of Array.from(toolbar.children) as HTMLElement[]) {
        if (child.hasAttribute("data-config-menu")) {
          menuWidth = child.getBoundingClientRect().width;
          continue;
        }
        if (child.hasAttribute("data-config-secondary")) {
          const idx = secondaryWidths.length;
          secondaryWidths.push(child.getBoundingClientRect().width);
          const detail = child.querySelector<HTMLElement>("[data-chip-detail]");
          if (detail) {
            const chipGap = parseFloat(getComputedStyle(detail.parentElement!).columnGap) || 0;
            detailWidth = detail.getBoundingClientRect().width + chipGap;
            detailIndex = idx;
          }
          continue;
        }
        const w = child.getBoundingClientRect().width;
        if (w > 0) fixedWidths.push(w);
      }

      toolbar.classList.remove(styles.toolbarMeasuring!);

      const next = computeOverflowLayout({
        available,
        gap,
        fixedWidths,
        secondaryWidths,
        detailWidth,
        detailIndex,
        menuWidth,
      });
      setOverflow((prev) => {
        if (prev.compactDetail === next.compactDetail && prev.collapsedCount === next.collapsedCount) return prev;
        if (prev.collapsedCount > 0 && next.collapsedCount === 0) setOpen(false);
        return next;
      });
    };

    measure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(toolbar);
    const mo = typeof MutationObserver === "undefined" ? null : new MutationObserver(measure);
    mo?.observe(toolbar, { childList: true });
    return () => {
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [signature, tx]);

  const collapsedCount = Math.min(overflow.collapsedCount, collapsible.length);
  const modeIndex = mode ? collapsible.indexOf(mode) : -1;
  const modeVisible = modeIndex >= 0 && modeIndex < collapsible.length - collapsedCount;
  const approval = secondary.find((o) => o.category === "approval" || o.category === "mode");
  const summary = secondary
    .map((o) => {
      const label = selected(o, valueOf(o))?.name;
      return `${optionLabel(o, tx)}: ${(isClientApproval(o) ? tx(label) : label) ?? tx("Default")}`;
    })
    .join(" · ");
  return (
    <>
      {inline.map((o) => {
        const secondaryIndex = collapsible.indexOf(o);
        const isSecondary = secondaryIndex >= 0;
        const collapsed = isSecondary && secondaryIndex >= collapsible.length - collapsedCount;
        return (
          <span
            key={o.id}
            data-config-secondary={isSecondary ? "" : undefined}
            className={clsx(styles.configPicker, isSecondary && styles.inlineSetting, collapsed && styles.collapsed)}
          >
            {o === model && combinedModel ? (
              <ModelPicker
                provider={provider}
                model={o}
                modelValue={valueOf(o)}
                settings={(tuckedEffort ? [tuckedEffort, ...modelConfigs] : modelConfigs)
                  .filter((opt) => opt.values.length > 0)
                  .map((opt) => ({ ...opt, current: valueOf(opt) }))}
                onChange={onChange}
                modelRefresh={modelRefresh}
              />
            ) : o === mode && allowAll ? (
              <ModePicker
                mode={o}
                modeValue={valueOf(o)}
                allowAll={allowAll}
                allowAllValue={valueOf(allowAll)}
                compactDetail={overflow.compactDetail}
                onChange={onChange}
              />
            ) : (
              <ConfigPicker option={o} base={base} value={valueOf(o)} onChange={onChange} />
            )}
            {o === model && !combinedModel && modelRefresh?.loadingSettings && <LoadingSettingsChip />}
          </span>
        );
      })}
      {secondary.length > 0 && (
        <div
          ref={menuRef}
          data-config-menu=""
          className={clsx(styles.settingsMenu, collapsedCount > 0 && styles.settingsMenuVisible)}
        >
          <IconButton
            ref={anchor}
            icon={!modeVisible && approval ? modeIcon(valueOf(approval) ?? "", base) : "settings"}
            title={`${tx("Agent settings")}: ${summary}`}
            aria-label={tx("Agent settings")}
            aria-haspopup="dialog"
            aria-expanded={open}
            size="small"
            onClick={() => setOpen((v) => !v)}
          />
          <Popup
            open={open}
            anchor={anchor}
            onClose={() => setOpen(false)}
            aria-label={tx("Agent settings")}
            className={styles.settingsPopup}
          >
            <div className={styles.settingsTitle}>
              <T>Agent settings</T>
            </div>
            {secondary.map((o) => (
              <div key={o.id} className={styles.settingsRow}>
                <span className={styles.settingsLabel}>{optionLabel(o, tx)}</span>
                <ConfigPicker option={o} base={base} value={valueOf(o)} onChange={onChange} framed />
              </div>
            ))}
          </Popup>
        </div>
      )}
    </>
  );
}

/** The built-in agent a provider runs: a user's copy of Codex behaves like Codex. */
function useProviderBase(provider: string | undefined) {
  return useAgents((s) => s.providers.find((p) => p.id === provider)?.base ?? provider);
}

function ConfigPicker({
  option,
  base,
  value,
  onChange,
  framed = false,
}: {
  option: AgentConfigOption;
  base?: string;
  value: string | null;
  onChange: (option: string, value: string) => void;
  framed?: boolean;
}) {
  const tx = useTx();
  const toggle = switchValues(option);
  if (toggle) {
    return (
      <Toggle
        checked={value === toggle.on}
        aria-label={optionLabel(option, tx)}
        label={framed ? undefined : optionLabel(option, tx)}
        onChange={(checked) => onChange(option.id, checked ? toggle.on : toggle.off)}
      />
    );
  }
  const planActive =
    !framed &&
    !!value &&
    ((option.category === "collaboration_mode" && value.toLowerCase().includes("plan")) ||
      (option.category === "mode" && modeIcon(value) === "todo"));
  return (
    <Select
      variant={framed ? "framed" : "ghost"}
      className={clsx(planActive && styles.chipActive)}
      aria-label={isClientApproval(option) ? tx(option.name) : option.name}
      title={isClientApproval(option) ? tx(option.description ?? undefined) : undefined}
      value={value}
      placeholder={tx(option.name)}
      options={configPickerOptions(option).map((opt) => ({
        ...opt,
        icon:
          option.category === "approval"
            ? opt.value === "bypass"
              ? "unlock"
              : "lock"
            : option.category === "mode"
              ? modeIcon(opt.value, base)
              : option.category === "collaboration_mode"
                ? opt.value.toLowerCase().includes("plan")
                  ? "todo"
                  : undefined
                : undefined,
      }))}
      alignDetails
      searchable={option.category === "model" && isLongModelList(option)}
      onChange={(v) => onChange(option.id, v)}
      renderValue={
        option.category === "thought_level" && !framed
          ? (current) => <span className={styles.pickerValue}>{current?.label ?? tx("Default")}</span>
          : undefined
      }
    />
  );
}

function settingName(option: AgentConfigOption, tx: ReturnType<typeof useTx>) {
  return option.category === "thought_level"
    ? tx("Effort Level")
    : isContextOption(option.id)
      ? tx("Context Size")
      : optionLabel(option, tx);
}

function settingValue(option: AgentConfigOption) {
  return selected(option, option.current) ?? option.values[0];
}

function settingsSummary(options: AgentConfigOption[], tx: ReturnType<typeof useTx>, includeInactiveSwitches = false) {
  const format = (o: AgentConfigOption) => {
    const current = settingValue(o);
    const label = (isClientApproval(o) ? tx(current?.name) : current?.name) ?? tx("Default");
    const sw = switchValues(o);
    if (sw) {
      const isOn = current?.value === sw.on;
      if (!includeInactiveSwitches && !isOn && options.length > 1) return null;
      return isOn ? optionLabel(o, tx) : `${optionLabel(o, tx)}: ${label}`;
    }
    return o.category === "thought_level" || o.category === "context_tier" || isContextOption(o.id)
      ? label
      : `${optionLabel(o, tx)}: ${label}`;
  };
  const parts = options.map(format).filter((p): p is string => p !== null);
  if (parts.length > 0) return parts.join(" · ");
  return options.map((o) => `${optionLabel(o, tx)}: ${settingValue(o)?.name ?? tx("Default")}`).join(" · ");
}

function ModelPicker({
  provider: providerId,
  model,
  modelValue,
  settings,
  onChange,
  modelRefresh,
}: {
  provider?: string;
  model: AgentConfigOption;
  modelValue: string | null;
  settings: AgentConfigOption[];
  onChange: ChangeOption;
  modelRefresh?: ModelRefresh;
}) {
  const tx = useTx();
  // The model chip picks a model; the settings chip next to it holds the model's settings.
  const [open, setOpen] = useState<"models" | "settings" | null>(null);
  const pinnedModels = useAgents((s) => s.pinnedModels);
  const provider = useAgents((s) => s.providers.find((p) => p.id === providerId));
  const typedModels = useProject((s) => customModels(provider, s.settings));
  const longList = isLongModelList(model);
  const anchor = useRef<HTMLSpanElement>(null);
  const selectedModel = selected(model, modelValue);
  const unavailable = !!modelRefresh && modelValue !== null && !selectedModel;
  const modelName = unavailable
    ? tx`${modelValue} (unavailable)`
    : (selectedModel?.name ?? (modelRefresh ? modelValue : null) ?? tx("Default"));
  const shown = settings.filter((o) => o.values.length > 0);
  const summary = settingsSummary(shown, tx);
  const fullSummary = settingsSummary(shown, tx, true);
  const toggle = (which: "models" | "settings") => {
    if (open === which) return setOpen(null);
    if (which === "models") modelRefresh?.onOpen?.();
    setOpen(which);
  };

  const saveTypedModels = (id: string, models: readonly string[], then?: () => void) =>
    void setCustomModels(id, models).then(then, (e: unknown) =>
      notifications().notify({ level: "error", title: "Couldn't change the setting", body: String(e) }),
    );
  const choose = (value: string) => {
    setOpen(null);
    if (provider && typedModels && !model.values.some((v) => v.value === value))
      saveTypedModels(provider.id, [...typedModels, value], () => onChange(model.id, value));
    else onChange(model.id, value);
  };

  const noModels = (
    <p className={styles.catalogNote} role="status">
      {modelRefresh?.refreshing ? <T>Loading models…</T> : <T>No models reported by this agent.</T>}
    </p>
  );

  const hasSettingsChip = !unavailable && !modelRefresh?.loadingSettings && !!summary;

  return (
    <span ref={anchor} className={styles.modelControl}>
      <button
        type="button"
        className={clsx(styles.chip, styles.modelPrimary, hasSettingsChip && styles.modelPrimarySplit)}
        aria-label={tx(model.name)}
        aria-haspopup="dialog"
        aria-expanded={open === "models"}
        title={`${tx(model.name)}: ${modelName}`}
        onClick={() => toggle("models")}
      >
        <span className={styles.chipValue}>{modelName}</span>
        {!hasSettingsChip && <Icon name="chevron-down" size={12} className={styles.chipChevron} />}
      </button>
      {!unavailable && modelRefresh?.loadingSettings ? (
        <LoadingSettingsChip />
      ) : (
        hasSettingsChip && (
          <>
            <span className={styles.modelDot} aria-hidden="true">
              ·
            </span>
            <button
              type="button"
              className={clsx(styles.chip, styles.modelSettingsChip)}
              aria-label={tx`Model settings: ${summary}`}
              title={
                fullSummary && fullSummary !== summary
                  ? `${tx`Configure ${modelName}…`} (${fullSummary})`
                  : tx`Configure ${modelName}…`
              }
              aria-haspopup="dialog"
              aria-expanded={open === "settings"}
              onClick={() => toggle("settings")}
            >
              <span className={styles.chipValue}>{summary}</span>
              <Icon name="chevron-down" size={12} className={styles.chipChevron} />
            </button>
          </>
        )
      )}
      <Popup
        open={!!open}
        anchor={anchor}
        onClose={() => setOpen(null)}
        aria-label={tx(open === "settings" ? "Model settings" : "Model")}
        className={styles.modelEffortPopup}
      >
        {open === "settings" ? (
          <ModelSettings settings={shown} onChange={onChange} onDone={() => setOpen(null)} />
        ) : (
          <>
            {unavailable && (
              <p className={styles.catalogError} role="alert">
                <T>Choose another model before starting.</T>
              </p>
            )}
            {model.values.length > 0 || !modelRefresh || typedModels ? (
              <SelectListbox
                aria-label={tx(model.name)}
                value={modelValue}
                searchable={longList}
                {...(typedModels && typedModelSearch)}
                options={
                  typedModels
                    ? findableById(configPickerOptions(model, pinnedModels, false))
                    : configPickerOptions(model, pinnedModels, false)
                }
                alignDetails
                listClassName={styles.modelList}
                empty={model.values.length === 0 && noModels}
                onChoose={choose}
                renderAction={(opt) => {
                  const raw = model.values.find((v) => v.value === opt.value);
                  if (!raw) return null;
                  const pinned = pinnedModels.includes(raw.value);
                  const showPin = longList || pinned;
                  const removable =
                    provider && typedModels && typedModels.includes(raw.value) && raw.value !== modelValue;
                  if (!raw.costCategory && !showPin && !removable) return null;
                  return (
                    <>
                      <CostBadge category={raw.costCategory} />
                      {showPin && (
                        <button
                          type="button"
                          className={clsx(styles.modelRowConfigure, pinned && styles.pinnedButton)}
                          aria-label={pinned ? tx("Unpin model") : tx("Pin model")}
                          aria-pressed={pinned}
                          title={pinned ? tx("Unpin model") : tx("Pin model")}
                          onClick={() => togglePinnedModel(raw.value)}
                        >
                          <Icon name="pin" size={12} />
                        </button>
                      )}
                      {removable && (
                        <button
                          type="button"
                          className={styles.modelRowConfigure}
                          aria-label={tx("Remove model")}
                          title={tx("Remove model")}
                          onClick={() =>
                            saveTypedModels(
                              provider.id,
                              typedModels.filter((id) => id !== raw.value),
                            )
                          }
                        >
                          <Icon name="close" size={12} />
                        </button>
                      )}
                    </>
                  );
                }}
              />
            ) : (
              noModels
            )}
            {modelRefresh && <ModelRefreshFooter key={modelRefresh.retryAtMs} {...modelRefresh} />}
          </>
        )}
      </Popup>
    </span>
  );
}

/**
 * The current model's settings (effort, context size, fast mode…), each a click away: on/off
 * settings as a switch row, and choice settings consistently as a vertical list so every model
 * shares the same layout, description display, and close behavior. A model with one setting
 * closes on a choice.
 */
function ModelSettings({
  settings,
  onChange,
  onDone,
}: {
  settings: AgentConfigOption[];
  onChange: ChangeOption;
  onDone: () => void;
}) {
  const tx = useTx();
  const only = settings.length === 1;
  return (
    <div className={styles.quickSettings}>
      {settings.map((o) => {
        const label = settingName(o, tx);
        const description = isClientApproval(o) ? tx(o.description ?? undefined) : (o.description ?? undefined);
        if (switchValues(o)) {
          return (
            <div key={o.id} className={clsx(styles.quickRow, styles.quickToggleRow)}>
              <span className={styles.quickLabel} title={isNativeUltracode(o) ? undefined : description}>
                {label}
                {isNativeUltracode(o) && <span className={styles.quickDetail}>{tx(description)}</span>}
              </span>
              <ConfigPicker option={o} value={o.current} onChange={onChange} framed />
            </div>
          );
        }
        const currentValue = settingValue(o)?.value ?? null;
        return (
          <div key={o.id} className={styles.quickRow}>
            <span className={styles.quickLabel} title={description}>
              {label}
            </span>
            <SelectListbox
              aria-label={label}
              alignDetails
              value={currentValue}
              options={o.values.map((v) => pickerValueOption(o, v))}
              onChoose={(v) => {
                if (v !== currentValue) onChange(o.id, v);
                if (only) onDone();
              }}
            />
          </div>
        );
      })}
    </div>
  );
}

/** Where the model's settings chip appears once they arrive. */
function LoadingSettingsChip() {
  const tx = useTx();
  return (
    <span className={clsx(styles.chip, styles.chipLoading)} title={tx("Loading model settings…")}>
      <Spinner size={12} label={tx("Loading model settings…")} />
    </span>
  );
}

function ModelRefreshFooter({ refreshing, retryAtMs, error, onRefresh }: ModelRefresh) {
  const tx = useTx();
  const [now, setNow] = useState(Date.now);
  const remaining = retryAtMs == null ? 0 : Math.max(0, Math.ceil((retryAtMs - now) / 1000));
  const coolingDown = remaining > 0;
  useEffect(() => {
    if (!coolingDown) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [retryAtMs, coolingDown]);
  return (
    <div className={styles.catalogFooter}>
      {error && (
        <p className={styles.catalogError} role="alert">
          {tx`Could not refresh models: ${error}`}
        </p>
      )}
      <button type="button" className={styles.refreshModels} disabled={refreshing || coolingDown} onClick={onRefresh}>
        {refreshing ? tx("Refreshing…") : coolingDown ? tx`Refresh in ${remaining}s` : tx("Refresh models")}
      </button>
    </div>
  );
}

function CostBadge({ category }: { category: string | null | undefined }) {
  if (!category) return null;
  const label =
    category === "free" ? (
      <T>Free</T>
    ) : category === "low" ? (
      <T>Low cost</T>
    ) : category === "medium" ? (
      <T>Medium cost</T>
    ) : category === "high" ? (
      <T>High cost</T>
    ) : category === "very_high" ? (
      <T>Very high cost</T>
    ) : null;
  if (!label) return null;
  return (
    <span className={clsx(styles.costBadge, (category === "high" || category === "very_high") && styles.costBadgeHigh)}>
      {label}
    </span>
  );
}

/** The mode menu, with the agent's two-state permissions or approval option as a switch under it. */
function ModePicker({
  mode,
  modeValue,
  allowAll,
  allowAllValue,
  compactDetail = false,
  onChange,
}: {
  mode: AgentConfigOption;
  modeValue: string | null;
  allowAll: AgentConfigOption;
  allowAllValue: string | null;
  compactDetail?: boolean;
  onChange: (option: string, value: string) => void;
}) {
  const tx = useTx();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const toggle = modeApprovalSwitch(allowAll)!;
  const switchLabel = toggle.verbatimLabel ? toggle.label : tx(toggle.label);
  const current = selected(mode, modeValue);
  const on = allowAllValue === toggle.on;
  const isPlan = !on && !!current?.value && modeIcon(current.value) === "todo";
  const approvalName = allowAll.category === "approval" ? selected(allowAll, allowAllValue)?.name : undefined;
  const localApproval = isClientApproval(allowAll);
  const approvalText = (localApproval ? tx(approvalName) : approvalName) ?? (on ? tx("On") : tx("Off"));
  const approvalHelp = allowAll.description ?? undefined;
  const summary = `${tx(mode.name)}: ${current?.name ?? tx("Default")} · ${tx(allowAll.name)}: ${approvalText}`;
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={clsx(styles.chip, isPlan && styles.chipActive)}
        aria-label={tx(mode.name)}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={summary}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name={on ? "unlock" : modeIcon(current?.value ?? "")} size={13} />
        <span className={styles.chipValue}>{current?.name ?? tx("Default")}</span>
        {on && (
          <span className={clsx(styles.chipDetail, compactDetail && styles.compactDetail)} data-chip-detail="">
            {tx(toggle.chipLabel)}
          </span>
        )}
        <Icon name="chevron-down" size={12} className={styles.chipChevron} />
      </button>
      <Popup
        open={open}
        anchor={anchor}
        onClose={() => setOpen(false)}
        aria-label={tx(mode.name)}
        className={styles.modePopup}
      >
        <div role="listbox" aria-label={tx(mode.name)} className={styles.modeList}>
          {mode.values.map((v) => (
            <button
              key={v.value}
              type="button"
              role="option"
              aria-selected={v.value === current?.value}
              title={v.description ?? undefined}
              className={styles.modeOption}
              onClick={() => {
                onChange(mode.id, v.value);
                setOpen(false);
              }}
            >
              <span className={styles.modeCheck}>{v.value === current?.value && <Icon name="check" size={12} />}</span>
              <Icon name={modeIcon(v.value)} size={14} />
              <span className={styles.chipValue}>{v.name}</span>
            </button>
          ))}
        </div>
        <div className={styles.modeFooter}>
          <span title={localApproval ? tx(approvalHelp) : approvalHelp}>{switchLabel}</span>
          <Toggle
            checked={on}
            aria-label={switchLabel}
            onChange={(checked) => onChange(allowAll.id, checked ? toggle.on : toggle.off)}
          />
        </div>
      </Popup>
    </>
  );
}
