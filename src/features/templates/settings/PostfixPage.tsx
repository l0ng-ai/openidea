/** Settings › Editor › Postfix Completion. */
import { useCallback, useId, useMemo, useState } from "react";
import clsx from "clsx";
import { Checkbox, IconButton, Input, T } from "@/ui";
import { listNavigate } from "@/ui/List";
import { bodyVariables, expandTemplate, type TemplateVariable } from "../live/model";
import {
  POSTFIX_GROUPS,
  POSTFIX_TEMPLATES,
  customPostfixTemplate,
  isPostfixKey,
  type CustomPostfixTemplate,
  type PostfixTemplate,
} from "../postfix/model";
import {
  removeCustomPostfixTemplate,
  saveCustomPostfixTemplate,
  setPostfixTemplateEnabled,
  updatePostfixSettings,
  usePostfixSettings,
} from "../postfix/store";
import { TemplateFunctionsHint, TemplateVariablesTable } from "./TemplateVariables";
import styles from "./Settings.module.css";
import { tx } from "@/platform/i18n";

/** Variables a postfix template gets without declaring them. */
const PREDEFINED = new Set(["EXPR"]);

const EXAMPLE_EXPRESSION = "expr";

function CustomPostfixEditor({ template: t }: { template: CustomPostfixTemplate }) {
  const bodyId = useId();
  const update = (patch: Partial<CustomPostfixTemplate>) => saveCustomPostfixTemplate({ ...t, ...patch });
  const vars = bodyVariables(t.body)
    .filter((name) => !PREDEFINED.has(name))
    .map((name) => t.variables?.find((v) => v.name === name) ?? { name });
  const setVar = (name: string, patch: Partial<TemplateVariable>) =>
    update({ variables: vars.map((v) => (v.name === name ? { ...v, ...patch } : v)) });
  return (
    <section className={styles.postfixEditor} aria-label={tx("Edit postfix template")}>
      <label className={styles.row}>
        <span className={styles.label}>
          <T>Key</T>
        </span>
        <Input
          className={styles.grow}
          mono
          value={t.key}
          invalid={!isPostfixKey(t.key)}
          onChange={(e) => update({ key: e.target.value.trim() })}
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
      <label htmlFor={bodyId}>
        <T>Template text</T>
      </label>
      <textarea
        id={bodyId}
        className={styles.body}
        value={t.body}
        spellCheck={false}
        onChange={(e) => update({ body: e.target.value })}
      />
      <div className={styles.hint}>
        <code>$EXPR$</code> <T>the expression before the dot,</T> <code>$END$</code> <T>caret,</T> <code>$NAME$</code>{" "}
        <T>other variables (repeated ones are linked).</T>
      </div>
      <Checkbox
        checked={!!t.statement}
        onChange={(statement) => update({ statement })}
        label="Only for an expression at the start of a statement"
      />
      <TemplateVariablesTable variables={vars} onChange={setVar} />
      {vars.length > 0 && <TemplateFunctionsHint />}
    </section>
  );
}

function PostfixPreview({ template }: { template: PostfixTemplate }) {
  const preview = expandTemplate(template, {
    predefined: { EXPR: EXAMPLE_EXPRESSION, TYPE: "Type", PAT: "pattern", ...template.values?.(EXAMPLE_EXPRESSION) },
    fns: { expressionText: () => EXAMPLE_EXPRESSION },
  }).preview;
  return (
    <section className={styles.postfixPreview} aria-label={tx("Template preview")}>
      <div className={styles.postfixDescription}>
        <code>.{template.key}</code>
        <span>{template.description}</span>
      </div>
      <div>
        <span>
          <T>Before</T>
        </span>
        <pre>
          <code>
            {EXAMPLE_EXPRESSION}.{template.key}
          </code>
        </pre>
      </div>
      <div>
        <span>
          <T>{template.action ? "Fallback expansion" : "After"}</T>
        </span>
        <pre>
          <code>{preview}</code>
        </pre>
      </div>
    </section>
  );
}

export function PostfixPage() {
  const settings = usePostfixSettings();
  const disabled = useMemo(() => new Set(settings.disabled), [settings.disabled]);
  const [group, setGroup] = useState(POSTFIX_GROUPS[0]!.id);
  const [selections, setSelections] = useState<Record<string, string>>({});
  const customOfGroup = settings.custom.filter((t) => t.group === group);
  const list = [
    ...POSTFIX_TEMPLATES.filter((t) => t.id.startsWith(`${group}.`)),
    ...customOfGroup.map(customPostfixTemplate),
  ];
  const selectedIndex = Math.max(
    0,
    list.findIndex((t) => t.id === selections[group]),
  );
  const selected = list[selectedIndex];
  const selectedCustom = customOfGroup.find((t) => t.id === selected?.id);
  const select = (id: string) => setSelections((current) => ({ ...current, [group]: id }));
  const add = () => {
    const id = `custom.${group}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    saveCustomPostfixTemplate({ id, group, key: "key", description: "", body: "$EXPR$$END$" });
    select(id);
  };
  const remove = () => {
    if (!selectedCustom) return;
    const next = list[selectedIndex + 1] ?? list[selectedIndex - 1];
    removeCustomPostfixTemplate(selectedCustom.id);
    if (next) select(next.id);
  };
  const revealSelected = useCallback((button: HTMLButtonElement | null) => {
    button?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, []);

  return (
    <div className={styles.page}>
      <div className={styles.postfixOptions}>
        <Checkbox
          checked={settings.enabled}
          onChange={(v) => updatePostfixSettings({ enabled: v })}
          label="Enable postfix completion"
        />
        <div className={styles.postfixDependentOptions}>
          <Checkbox
            checked={settings.showInCompletion}
            disabled={!settings.enabled}
            onChange={(v) => updatePostfixSettings({ showInCompletion: v })}
            label="Show postfix templates in code completion"
          />
          <Checkbox
            checked={settings.expandWithTab}
            disabled={!settings.enabled}
            onChange={(v) => updatePostfixSettings({ expandWithTab: v })}
            label="Expand templates with Tab"
          />
        </div>
      </div>
      {settings.enabled && settings.expandWithTab && (
        <div className={styles.hint}>
          <T>Type an expression followed by</T> <code>.key</code>, e.g. <code>user.name.nn</code> or{" "}
          <code>items.for</code>
          <T>, then press Tab.</T>
        </div>
      )}
      <div className={styles.postfixWorkspace}>
        <div className={styles.postfixBrowser}>
          <div className={styles.tabs} role="tablist" aria-label={tx("Languages")}>
            {POSTFIX_GROUPS.map((g) => (
              <button
                key={g.id}
                type="button"
                role="tab"
                aria-selected={g.id === group}
                className={clsx(styles.tab, g.id === group && styles.tabActive)}
                onClick={() => setGroup(g.id)}
              >
                {g.title}
              </button>
            ))}
          </div>
          <div className={styles.toolbar}>
            <IconButton icon="plus" size="small" title="Add Template" onClick={add} />
            <IconButton icon="minus" size="small" title="Remove Template" disabled={!selectedCustom} onClick={remove} />
          </div>
          <div
            className={styles.list}
            role="list"
            aria-label={tx("Postfix templates")}
            onKeyDown={(event) => {
              const next = listNavigate(event.key, { items: list, active: selectedIndex });
              if (next === null) return;
              event.preventDefault();
              const template = list[next];
              if (!template) return;
              select(template.id);
              event.currentTarget.querySelectorAll("button")[next]?.focus();
            }}
          >
            {list.map((t) => {
              const active = t.id === selected?.id;
              return (
                <div key={t.id} className={clsx(styles.listRow, active && styles.itemSelected)} role="listitem">
                  <Checkbox
                    checked={!disabled.has(t.id)}
                    disabled={!settings.enabled}
                    tabIndex={active ? undefined : -1}
                    onChange={(v) => {
                      select(t.id);
                      setPostfixTemplateEnabled(t.id, v);
                    }}
                    aria-label={tx`Enable .${t.key}`}
                  />
                  <button
                    type="button"
                    ref={active ? revealSelected : undefined}
                    className={styles.postfixChoice}
                    tabIndex={active ? 0 : -1}
                    aria-label={`.${t.key}`}
                    aria-pressed={active}
                    title={t.description}
                    onClick={() => select(t.id)}
                  >
                    <span className={styles.mono}>.{t.key}</span>
                    <span className={styles.itemDetail}>{t.description}</span>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
        {selected && (
          <div className={styles.postfixDetails}>
            {selectedCustom && <CustomPostfixEditor template={selectedCustom} />}
            <PostfixPreview template={selected} />
          </div>
        )}
      </div>
    </div>
  );
}
