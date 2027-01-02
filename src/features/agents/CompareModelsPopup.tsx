import { useEffect, useMemo, useState, type RefObject } from "react";
import clsx from "clsx";
import type { AgentConfigChoice, AgentConfigOption, AgentProvider } from "@/bindings";
import { useTx } from "@/platform/i18n";
import {
  Button,
  Checkbox,
  Icon,
  IconButton,
  Popup,
  SearchField,
  Select,
  T,
  Tabs,
  type SelectOption,
  type TabItem,
} from "@/ui";
import { useAgentSettings } from "@/platform/agentSettings";
import { MAX_COMPARE_ATTEMPTS, type CompareAttemptTarget, type CompareJudgeTarget } from "./compareModel";
import { agentIcon, draftConfig, refreshModelsForProvider, useAgents, useVisibleProviders } from "./store";
import styles from "./CompareModelsPopup.module.css";

interface CatalogModelEntry {
  key: string;
  provider: AgentProvider;
  modelOptionId: string | null;
  modelValue: string | null;
  modelLabel: string;
}

let nextSlotSeq = 1;
function makeSlotId(): string {
  return `cmp-${Date.now()}-${nextSlotSeq++}`;
}

export function CompareModelsPopup({
  open,
  anchor,
  targets,
  judge,
  onChange,
  onClear,
  onClose,
}: {
  open: boolean;
  anchor: RefObject<HTMLElement | null>;
  targets: readonly CompareAttemptTarget[];
  judge: CompareJudgeTarget | null;
  onChange: (targets: CompareAttemptTarget[], judge: CompareJudgeTarget | null) => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const tx = useTx();
  const providers = useVisibleProviders();
  const catalogs = useAgents((s) => s.modelCatalogs);
  const draftProvider = useAgents((s) => s.draft.provider);
  const { defaults, newTaskApprovals } = useAgentSettings();

  const installedProviders = useMemo(
    () => providers.filter((p) => p.installed || p.source.kind !== "builtin" || p.commandOverridden),
    [providers],
  );
  const [providerFilter, setProviderFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [judgeExpanded, setJudgeExpanded] = useState(false);

  useEffect(() => {
    if (!open) return;
    for (const p of installedProviders) {
      if (p.installed && !catalogs.has(p.id)) {
        void refreshModelsForProvider(p.id, false);
      }
    }
  }, [open, installedProviders, catalogs]);

  const showJudge = judgeExpanded || judge !== null;

  const resolveProviderOptions = (
    provider: AgentProvider,
    configOverride: Record<string, string>,
  ): AgentConfigOption[] => {
    const providerDefs = defaults[provider.id] || {};
    const choices: AgentConfigChoice[] = Object.entries(configOverride).map(([id, value]) => ({ id, value }));
    return draftConfig(provider, choices, providerDefs, newTaskApprovals);
  };

  const catalogGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    return installedProviders
      .filter((p) => providerFilter === "all" || p.id === providerFilter)
      .map((provider) => {
        const opts = resolveProviderOptions(provider, {});
        const modelOpt = opts.find((o) => o.category === "model");
        const entries: CatalogModelEntry[] =
          modelOpt && modelOpt.values.length > 0
            ? modelOpt.values.map((v) => ({
                key: `${provider.id}:${v.value}`,
                provider,
                modelOptionId: modelOpt.id,
                modelValue: v.value,
                modelLabel: v.name || v.value,
              }))
            : [
                {
                  key: `${provider.id}:__default__`,
                  provider,
                  modelOptionId: null,
                  modelValue: null,
                  modelLabel: provider.name,
                },
              ];
        const filtered = q
          ? entries.filter(
              (e) =>
                e.modelLabel.toLowerCase().includes(q) ||
                (e.modelValue?.toLowerCase().includes(q) ?? false) ||
                provider.name.toLowerCase().includes(q),
            )
          : entries;
        return { provider, entries: filtered };
      })
      .filter((g) => g.entries.length > 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [installedProviders, providerFilter, query, catalogs, defaults, newTaskApprovals]);

  const countForEntry = (entry: CatalogModelEntry): number =>
    targets.filter((t) => {
      if (t.provider !== entry.provider.id) return false;
      if (!entry.modelOptionId || !entry.modelValue) return true;
      const opts = resolveProviderOptions(entry.provider, t.config);
      const current = t.config[entry.modelOptionId] ?? opts.find((o) => o.id === entry.modelOptionId)?.current ?? null;
      return current === entry.modelValue;
    }).length;

  const addEntryAttempt = (entry: CatalogModelEntry) => {
    if (targets.length >= MAX_COMPARE_ATTEMPTS) return;
    const config: Record<string, string> = {};
    if (entry.modelOptionId && entry.modelValue) {
      config[entry.modelOptionId] = entry.modelValue;
    }
    onChange([...targets, { id: makeSlotId(), provider: entry.provider.id, config }], judge);
  };

  const toggleEntry = (entry: CatalogModelEntry) => {
    const matchingIndices = targets.flatMap((t, idx) => {
      if (t.provider !== entry.provider.id) return [];
      if (!entry.modelOptionId || !entry.modelValue) return [idx];
      const opts = resolveProviderOptions(entry.provider, t.config);
      const current = t.config[entry.modelOptionId] ?? opts.find((o) => o.id === entry.modelOptionId)?.current ?? null;
      return current === entry.modelValue ? [idx] : [];
    });
    if (matchingIndices.length > 0) {
      const dropIdx = matchingIndices[matchingIndices.length - 1]!;
      onChange(
        targets.filter((_, i) => i !== dropIdx),
        judge,
      );
    } else {
      addEntryAttempt(entry);
    }
  };

  const updateSlotOption = (slotId: string, optionId: string, value: string) => {
    onChange(
      targets.map((t) => (t.id === slotId ? { ...t, config: { ...t.config, [optionId]: value } } : t)),
      judge,
    );
  };

  const duplicateSlot = (slot: CompareAttemptTarget) => {
    if (targets.length >= MAX_COMPARE_ATTEMPTS) return;
    const idx = targets.findIndex((t) => t.id === slot.id);
    const copy: CompareAttemptTarget = { id: makeSlotId(), provider: slot.provider, config: { ...slot.config } };
    const next = [...targets];
    next.splice(idx + 1, 0, copy);
    onChange(next, judge);
  };

  const removeSlot = (slotId: string) => {
    onChange(
      targets.filter((t) => t.id !== slotId),
      judge,
    );
  };

  const enableDefaultJudge = () => {
    setJudgeExpanded(true);
    if (judge) return;
    const defaultProvider = installedProviders.find((p) => p.id === draftProvider) ?? installedProviders[0];
    if (!defaultProvider) return;
    onChange(targets.slice(), { provider: defaultProvider.id, config: {} });
  };

  const judgeProvider = judge
    ? (installedProviders.find((p) => p.id === judge.provider) ?? installedProviders[0])
    : null;
  const judgeOptions = judgeProvider && judge ? resolveProviderOptions(judgeProvider, judge.config) : [];
  const judgeModelOpt = judgeOptions.find((o) => o.category === "model");

  const providerSelectOptions: SelectOption[] = installedProviders.map((p) => ({
    value: p.id,
    label: p.name,
    verbatim: true,
    icon: agentIcon(p.id, providers),
  }));

  const providerTabs: TabItem[] = useMemo(
    () => [
      { id: "all", label: <T>All</T>, text: "All" },
      ...installedProviders.map((p) => ({
        id: p.id,
        label: p.name,
        text: p.name,
        verbatim: true,
        icon: agentIcon(p.id, providers),
      })),
    ],
    [installedProviders, providers],
  );

  return (
    <Popup
      open={open}
      anchor={anchor}
      placement="bottom-start"
      onClose={onClose}
      aria-label={tx("Compare Models")}
      className={styles.popup}
    >
      <div className={styles.header}>
        {installedProviders.length > 1 && (
          <Tabs
            variant="compact"
            aria-label="Filter by agent"
            activeId={providerFilter}
            onSelect={setProviderFilter}
            items={providerTabs}
          />
        )}
        <SearchField
          data-autofocus
          value={query}
          onChange={setQuery}
          placeholder="Filter models"
          aria-label="Filter models"
        />
        <p className={styles.hint}>
          <T>Select two or more models to run one prompt in parallel.</T>
        </p>
      </div>

      <div className={styles.body}>
        {catalogGroups.length === 0 ? (
          <p className={styles.emptyCatalog}>
            <T>No matching models found.</T>
          </p>
        ) : (
          <div className={styles.catalogList}>
            {catalogGroups.map(({ provider, entries }) => (
              <div key={provider.id}>
                <div className={styles.groupHeader}>
                  <Icon name={agentIcon(provider.id, providers)} size={12} />
                  <span>{provider.name}</span>
                </div>
                {entries.map((entry) => {
                  const count = countForEntry(entry);
                  const checked = count > 0;
                  return (
                    <div key={entry.key} className={clsx(styles.modelRow, checked && styles.modelRowSelected)}>
                      <Checkbox
                        className={styles.modelCheckbox}
                        checked={checked}
                        disabled={!checked && targets.length >= MAX_COMPARE_ATTEMPTS}
                        onChange={() => toggleEntry(entry)}
                        label={
                          <span className={styles.modelLabelWrap}>
                            <span className={styles.modelLabel}>{entry.modelLabel}</span>
                            {count > 1 && <span className={styles.countPill}>{`${count}×`}</span>}
                          </span>
                        }
                      />
                      {checked && targets.length < MAX_COMPARE_ATTEMPTS && (
                        <IconButton
                          size="small"
                          icon="plus"
                          title="Add another attempt"
                          onClick={() => addEntryAttempt(entry)}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}

        {targets.length > 0 && (
          <div className={styles.selectedSection}>
            <div className={styles.sectionTitle}>
              <T>Selected Attempts</T>
              <span>{`${targets.length} / ${MAX_COMPARE_ATTEMPTS}`}</span>
            </div>
            <div className={styles.attemptRows}>
              {targets.map((slot, idx) => {
                const slotProvider = providers.find((p) => p.id === slot.provider);
                const opts = slotProvider ? resolveProviderOptions(slotProvider, slot.config) : [];
                const modelOpt = opts.find((o) => o.category === "model");
                const curModelVal = modelOpt ? (slot.config[modelOpt.id] ?? modelOpt.current) : null;
                const modelName =
                  modelOpt?.values.find((v) => v.value === curModelVal)?.name ??
                  curModelVal ??
                  slotProvider?.name ??
                  slot.provider;
                const effortOpt = opts.find((o) => o.category === "thought_level" && o.values.length > 0);
                const approvalOpt = opts.find(
                  (o) => (o.category === "approval" || o.category === "mode") && o.values.length > 0,
                );
                return (
                  <div key={slot.id} className={styles.attemptRow} data-testid={`compare-slot-${idx}`}>
                    <span className={styles.attemptIndex}>{idx + 1}</span>
                    <Icon name={agentIcon(slot.provider, providers)} size={13} />
                    <span
                      className={styles.attemptName}
                      title={`${slotProvider?.name ?? slot.provider} · ${modelName}`}
                    >
                      {modelName}
                    </span>
                    {effortOpt && (
                      <Select
                        variant="ghost"
                        aria-label="Effort Level"
                        value={effortOpt.current ?? null}
                        options={effortOpt.values.map((v) => ({
                          value: v.value,
                          label: v.name,
                          verbatim: true,
                        }))}
                        onChange={(v) => updateSlotOption(slot.id, effortOpt.id, v)}
                      />
                    )}
                    {approvalOpt && (
                      <Select
                        variant="ghost"
                        aria-label="Approval mode"
                        value={slot.config[approvalOpt.id] ?? approvalOpt.current ?? null}
                        options={approvalOpt.values.map((v) => ({
                          value: v.value,
                          label: v.name,
                          verbatim: true,
                        }))}
                        onChange={(v) => updateSlotOption(slot.id, approvalOpt.id, v)}
                      />
                    )}
                    <IconButton
                      size="small"
                      icon="copy"
                      title="Duplicate attempt"
                      disabled={targets.length >= MAX_COMPARE_ATTEMPTS}
                      onClick={() => duplicateSlot(slot)}
                    />
                    <IconButton size="small" icon="close" title="Remove attempt" onClick={() => removeSlot(slot.id)} />
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {showJudge && judge && (
          <div className={styles.judgeSection}>
            <span className={styles.judgeLabel}>
              <T>Judge</T>
            </span>
            <Select
              variant="framed"
              aria-label="Judge agent"
              value={judge.provider}
              options={providerSelectOptions}
              onChange={(nextProvider) => onChange(targets.slice(), { provider: nextProvider, config: {} })}
            />
            {judgeModelOpt && judgeModelOpt.values.length > 0 && (
              <Select
                variant="framed"
                aria-label="Judge model"
                value={judge.config[judgeModelOpt.id] ?? judgeModelOpt.current ?? null}
                options={judgeModelOpt.values.map((v) => ({
                  value: v.value,
                  label: v.name || v.value,
                  verbatim: true,
                }))}
                onChange={(v) =>
                  onChange(targets.slice(), {
                    ...judge,
                    config: { ...judge.config, [judgeModelOpt.id]: v },
                  })
                }
              />
            )}
            <IconButton
              size="small"
              icon="close"
              title="Remove judge"
              onClick={() => {
                setJudgeExpanded(false);
                onChange(targets.slice(), null);
              }}
            />
          </div>
        )}
      </div>

      <div className={styles.footer}>
        <span className={styles.footerStatus}>
          {targets.length === 0
            ? tx("Select at least 2 models")
            : targets.length === 1
              ? tx("Select 1 more model to compare")
              : tx`${targets.length} selected`}
        </span>
        {targets.length > 0 && (
          <Button
            variant="ghost"
            size="small"
            onClick={() => {
              setJudgeExpanded(false);
              onClear();
            }}
          >
            Clear
          </Button>
        )}
        {!judge && (
          <Button variant="secondary" size="small" onClick={enableDefaultJudge}>
            Configure Judge
          </Button>
        )}
        <Button variant="primary" size="small" onClick={onClose}>
          Done
        </Button>
      </div>
    </Popup>
  );
}
