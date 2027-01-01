/** Settings › Editor › Live Templates. */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Button, Checkbox, Icon, IconButton, Input, SplitGroup, SplitHandle, SplitPanel, T } from "@/ui";
import { bodyVariables, type LiveTemplate, type TemplateVariable } from "../live/model";
import {
  duplicateTemplate,
  isModifiedBuiltin,
  newTemplateId,
  removeTemplate,
  resetTemplate,
  saveTemplate,
  updateLiveTemplateOptions,
  useLiveTemplateOptions,
  useLiveTemplates,
} from "../live/store";
import { BUILTIN_IDS } from "../live/builtins";
import { ContextPicker } from "./ContextPicker";
import { TemplateFunctionsHint, TemplateVariablesTable } from "./TemplateVariables";
import styles from "./Settings.module.css";
import { tx } from "@/platform/i18n";
import { useSettingsPageFocus } from "@/workbench/contributions";

export function groupTemplates(templates: readonly LiveTemplate[], filter: string): Array<[string, LiveTemplate[]]> {
  const q = filter.trim().toLowerCase();
  const groups = new Map<string, LiveTemplate[]>();
  for (const t of templates) {
    if (q && !`${t.abbrev} ${t.description} ${t.group}`.toLowerCase().includes(q)) continue;
    const list = groups.get(t.group) ?? [];
    list.push(t);
    groups.set(t.group, list);
  }
  return [...groups];
}

/** A user's own template keeps the description they wrote. */
const descriptionOf = (t: LiveTemplate) => (BUILTIN_IDS.has(t.id) ? tx(t.description) : t.description);

export function LiveTemplatesPage() {
  const templates = useLiveTemplates((s) => s.templates);
  useLiveTemplates((s) => s.custom);
  const options = useLiveTemplateOptions();
  const [filter, setFilter] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // IDEA's Live Templates tree folds whole language groups; keep the folded ones here.
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const groups = useMemo(() => groupTemplates(templates, filter), [templates, filter]);
  const selected = templates.find((t) => t.id === selectedId) ?? null;
  // While filtering, matching groups always show their contents (as IDEA's search does).
  const isFiltering = filter.trim().length > 0;
  const isExpanded = (group: string) => isFiltering || !folded.has(group);
  const toggleGroup = (group: string) => {
    // Filtering forces matching groups open; toggling then would only change state that
    // surfaces after the filter is cleared, so ignore it while a filter is active.
    if (isFiltering) return;
    setFolded((prev) => {
      const next = new Set(prev);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });
  };
  const unfold = (group: string) =>
    setFolded((prev) => {
      if (!prev.has(group)) return prev;
      const next = new Set(prev);
      next.delete(group);
      return next;
    });

  // Opened as `editor.liveTemplates#<id>` (Save as Live Template): select that template
  // and reveal its group even if it was folded before.
  const { focus, consume } = useSettingsPageFocus();
  useEffect(() => {
    if (!focus) return;
    const frame = requestAnimationFrame(() => {
      const target = templates.find((t) => t.id === focus);
      setFilter("");
      setSelectedId(focus);
      if (target)
        setFolded((prev) => {
          if (!prev.has(target.group)) return prev;
          const next = new Set(prev);
          next.delete(target.group);
          return next;
        });
      consume();
    });
    return () => cancelAnimationFrame(frame);
  }, [focus, consume, templates]);
  const listRef = useRef<HTMLDivElement>(null);
  const shownId =
    selected && groups.some(([group, list]) => isExpanded(group) && list.includes(selected)) ? selected.id : undefined;
  const shownGroup = shownId ? selected?.group : undefined;
  useEffect(() => {
    if (shownId) listRef.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [shownGroup, shownId]);

  const add = () => {
    const t: LiveTemplate = {
      id: newTemplateId(),
      group: selected?.group && !BUILTIN_IDS.has(selected.id) ? selected.group : "User",
      abbrev: "abbr",
      description: "",
      body: "$END$",
      contexts: selected?.contexts ?? ["any"],
    };
    saveTemplate(t);
    // The new row must be rendered for the selection scroll to reach it.
    setFilter("");
    unfold(t.group);
    setSelectedId(t.id);
  };

  const duplicate = () => {
    if (!selected) return;
    const copy = duplicateTemplate(selected);
    saveTemplate(copy);
    setFilter("");
    unfold(copy.group);
    setSelectedId(copy.id);
  };

  return (
    <div className={styles.page}>
      <div className={styles.options}>
        <Checkbox
          checked={options.expandWithTab}
          onChange={(v) => updateLiveTemplateOptions({ expandWithTab: v })}
          label="Expand abbreviations with Tab"
        />
        <Checkbox
          checked={options.showInCompletion}
          onChange={(v) => updateLiveTemplateOptions({ showInCompletion: v })}
          label="Show live templates in code completion"
        />
      </div>
      <SplitGroup
        className={styles.liveSplit}
        orientation="vertical"
        storageKey="openidea.settings.liveTemplates.panes.v1"
      >
        <SplitPanel id="templates" defaultSize="40%" minSize="88px">
          <div className={styles.liveList}>
            <div className={styles.toolbar}>
              <IconButton icon="plus" size="small" title="Add Template" onClick={add} />
              <IconButton
                icon="copy"
                size="small"
                title="Duplicate Template"
                disabled={!selected}
                onClick={duplicate}
              />
              <IconButton
                icon="minus"
                size="small"
                title="Remove Template"
                disabled={!selected || !!selected.pluginOrigin}
                onClick={() => {
                  if (!selected) return;
                  removeTemplate(selected.id);
                  setSelectedId(null);
                }}
              />
              <Input
                variant="bare"
                placeholder="Filter"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                aria-label="Filter templates"
              />
            </div>
            <div ref={listRef} className={styles.items} role="group" aria-label={tx("Live templates")}>
              {groups.map(([group, list]) => {
                const expanded = isExpanded(group);
                const groupLabel = list.some((t) => BUILTIN_IDS.has(t.id)) ? tx(group) : group;
                return (
                  <div key={group} role="group" aria-label={groupLabel}>
                    <button
                      type="button"
                      className={styles.groupHeader}
                      aria-expanded={expanded}
                      aria-label={expanded ? tx`Collapse ${groupLabel}` : tx`Expand ${groupLabel}`}
                      disabled={isFiltering}
                      onClick={() => toggleGroup(group)}
                    >
                      <Icon
                        name={expanded ? "chevron-down" : "chevron-right"}
                        size={14}
                        className={styles.groupChevron}
                      />
                      <Icon name={expanded ? "folder-open" : "folder"} size={14} className={styles.groupIcon} />
                      <span className={styles.groupName}>{groupLabel}</span>
                      <span className={styles.groupCount}>{list.length}</span>
                    </button>
                    {expanded &&
                      list.map((t) => (
                        <div
                          key={t.id}
                          className={clsx(
                            styles.item,
                            t.id === selectedId && styles.itemSelected,
                            t.enabled === false && styles.disabledItem,
                          )}
                        >
                          <Checkbox
                            disabled={!!t.pluginOrigin}
                            checked={t.enabled !== false}
                            onChange={(v) => {
                              saveTemplate({ ...t, enabled: v });
                              setSelectedId(t.id);
                            }}
                            aria-label={tx`Enable ${t.abbrev}`}
                          />
                          <button
                            type="button"
                            className={styles.templateButton}
                            aria-pressed={t.id === selectedId}
                            onClick={() => setSelectedId(t.id)}
                          >
                            <span
                              className={clsx(styles.itemLabel, isModifiedBuiltin(t.id) && styles.modified)}
                              title={t.abbrev}
                            >
                              {t.abbrev}
                            </span>
                            <span className={styles.itemDetail} title={descriptionOf(t)}>
                              {descriptionOf(t)}
                            </span>
                          </button>
                        </div>
                      ))}
                  </div>
                );
              })}
            </div>
          </div>
        </SplitPanel>
        <SplitHandle aria-label={tx("Resize template panes")} />
        <SplitPanel id="template-details" minSize="144px">
          <div className={clsx(styles.editor, styles.liveEditor)}>
            {selected ? (
              <fieldset disabled={!!selected.pluginOrigin} className={styles.readonly}>
                <TemplateEditor key={selected.id} template={selected} onGroupChange={unfold} />
              </fieldset>
            ) : (
              <div className={styles.empty}>
                <T>Select a template to edit it</T>
              </div>
            )}
          </div>
        </SplitPanel>
      </SplitGroup>
    </div>
  );
}

function TemplateEditor({
  template: t,
  onGroupChange,
}: {
  template: LiveTemplate;
  onGroupChange: (group: string) => void;
}) {
  const bodyId = useId();
  const update = (patch: Partial<LiveTemplate>) => saveTemplate({ ...t, ...patch });
  const names = bodyVariables(t.body);
  const vars = names.map((n) => t.variables?.find((v) => v.name === n) ?? { name: n });
  const setVar = (name: string, patch: Partial<TemplateVariable>) =>
    update({ variables: vars.map((v) => (v.name === name ? { ...v, ...patch } : v)) });

  return (
    <>
      <div className={styles.liveMetadata}>
        <label className={styles.row}>
          <span className={styles.label}>
            <T>Abbreviation</T>
          </span>
          <Input
            className={styles.grow}
            mono
            value={t.abbrev}
            onChange={(e) => update({ abbrev: e.target.value.trim() })}
          />
        </label>
        <label className={styles.row}>
          <span className={styles.label}>
            <T>Description</T>
          </span>
          <Input
            className={styles.grow}
            value={t.description}
            onChange={(e) => update({ description: e.target.value })}
          />
        </label>
      </div>
      <div className={styles.row}>
        <span className={styles.label}>
          <T>Group</T>
        </span>
        <Input
          className={styles.grow}
          value={t.group}
          onChange={(e) => {
            const group = e.target.value || "User";
            onGroupChange(group);
            update({ group });
          }}
          aria-label="Group"
        />
      </div>
      <label htmlFor={bodyId}>
        <T>Template text</T>
      </label>
      <textarea
        id={bodyId}
        className={styles.body}
        value={t.body}
        spellCheck={false}
        onChange={(e) => update({ body: e.target.value })}
        onKeyDown={(e) => {
          if (e.key !== "Tab") return;
          e.preventDefault();
          const el = e.currentTarget;
          const { selectionStart: s, selectionEnd: end } = el;
          const body = `${t.body.slice(0, s)}\t${t.body.slice(end)}`;
          update({ body });
          requestAnimationFrame(() => el.setSelectionRange(s + 1, s + 1));
        }}
      />
      <div className={styles.hint}>
        <code>$NAME$</code> <T>variables (repeated ones are linked),</T> <code>$END$</code> <T>caret,</T>{" "}
        <code>$SELECTION$</code> <T>surrounded text,</T> <code>$$</code>{" "}
        <T>a dollar sign. Leading tabs are indent units.</T>
      </div>
      <div className={styles.row}>
        <span className={styles.label}>
          <T>Contexts</T>
        </span>
        <ContextPicker
          contexts={t.contexts}
          onChange={(contexts) => update({ contexts })}
          disabled={!!t.pluginOrigin}
        />
      </div>
      <div className={styles.row}>
        <Checkbox
          checked={(t.scope ?? "code") === "any"}
          onChange={(v) => update({ scope: v ? "any" : "code" })}
          label="Also expand in comments and strings"
        />
      </div>
      <TemplateVariablesTable variables={vars} onChange={setVar} />
      <TemplateFunctionsHint />
      {BUILTIN_IDS.has(t.id) && isModifiedBuiltin(t.id) && (
        <div className={styles.buttons}>
          <Button size="small" onClick={() => resetTemplate(t.id)}>
            <T>Restore Default</T>
          </Button>
        </div>
      )}
    </>
  );
}
