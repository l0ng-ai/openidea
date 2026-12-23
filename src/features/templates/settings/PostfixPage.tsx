/** Settings › Editor › Postfix Completion. */
import { useCallback, useId, useMemo, useState } from "react";
import clsx from "clsx";
import { Button, Checkbox, CheckboxGroup, IconButton, Input, T } from "@/ui";
import { listNavigate } from "@/ui/List";
import { bodyVariables, expandTemplate, type TemplateVariable } from "../live/model";
import {
  POSTFIX_EXPRESSION_TYPES,
  POSTFIX_GROUPS,
  POSTFIX_TEMPLATES,
  applyPostfixOverride,
  customPostfixTemplate,
  isPostfixKey,
  type PostfixExpressionType,
  type PostfixTemplate,
  type PostfixTemplateFields,
} from "../postfix/model";
import {
  isModifiedPostfixTemplate,
  removeCustomPostfixTemplate,
  resetPostfixOverride,
  saveCustomPostfixTemplate,
  savePostfixOverride,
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

const EXPRESSION_TYPE_LABELS: Record<PostfixExpressionType, string> = {
  string: "String literal",
  number: "Number literal",
  boolean: "Boolean value",
  null: "Null / nil",
  array: "Array / list",
  object: "Object / map",
  function: "Function / lambda",
  call: "Call result",
  member: "Member access",
  identifier: "Identifier",
};

const EXPRESSION_TYPE_OPTIONS = POSTFIX_EXPRESSION_TYPES.map((value) => ({
  value,
  label: EXPRESSION_TYPE_LABELS[value],
}));

/** The fields a postfix template editor can change. */
function editableFields(t: PostfixTemplateFields): PostfixTemplateFields {
  return {
    key: t.key,
    description: t.description,
    body: t.body,
    variables: t.variables,
    statement: t.statement,
    expressionTypes: t.expressionTypes,
  };
}

function PostfixTemplateEditor({
  template: t,
  onChange,
  onReset,
}: {
  template: PostfixTemplate;
  onChange: (patch: Partial<PostfixTemplateFields>) => void;
  onReset?: () => void;
}) {
  const bodyId = useId();
  // Variables filled by `values` (Go's `.rr` error and return) can't be edited here.
  const generated = new Set(t.values ? Object.keys(t.values(EXAMPLE_EXPRESSION)) : []);
  const vars = bodyVariables(t.body)
    .filter((name) => !PREDEFINED.has(name) && !generated.has(name))
    .map((name) => t.variables?.find((v) => v.name === name) ?? { name });
  const setVar = (name: string, patch: Partial<TemplateVariable>) =>
    onChange({ variables: vars.map((v) => (v.name === name ? { ...v, ...patch } : v)) });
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
          onChange={(e) => onChange({ key: e.target.value.trim() })}
        />
      </label>
      <label className={styles.row}>
        <span className={styles.label}>
          <T>Description</T>
        </span>
        <Input
          className={styles.grow}
          value={t.description}
          onChange={(e) => onChange({ description: e.target.value })}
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
        onChange={(e) => onChange({ body: e.target.value })}
      />
      <div className={styles.hint}>
        <code>$EXPR$</code> <T>the expression before the dot,</T> <code>$END$</code> <T>caret,</T> <code>$NAME$</code>{" "}
        <T>other variables (repeated ones are linked).</T>
      </div>
      <Checkbox
        checked={!!t.statement}
        onChange={(statement) => onChange({ statement })}
        label="Only for an expression at the start of a statement"
      />
      <div className={styles.row}>
        <span className={styles.label}>
          <T>Expression types</T>
        </span>
        <CheckboxGroup
          inline
          className={styles.grow}
          aria-label="Expression types"
          values={t.expressionTypes ?? []}
          options={EXPRESSION_TYPE_OPTIONS}
          onChange={(types) => onChange({ expressionTypes: types.length ? types : undefined })}
        />
      </div>
      <TemplateVariablesTable variables={vars} onChange={setVar} />
      {vars.length > 0 && <TemplateFunctionsHint />}
      {onReset && (
        <div className={styles.buttons}>
          <Button size="small" onClick={onReset}>
            <T>Restore Default</T>
          </Button>
        </div>
      )}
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
    ...POSTFIX_TEMPLATES.filter((t) => t.id.startsWith(`${group}.`)).map((t) =>
      applyPostfixOverride(t, settings.overrides[t.id]),
    ),
    ...customOfGroup.map(customPostfixTemplate),
  ];
  const selectedIndex = Math.max(
    0,
    list.findIndex((t) => t.id === selections[group]),
  );
  const selected = list[selectedIndex];
  const selectedCustom = customOfGroup.find((t) => t.id === selected?.id);
  const selectedBuiltin = POSTFIX_TEMPLATES.find((t) => t.id === selected?.id);
  const modifiedBuiltin = !!selectedBuiltin && isModifiedPostfixTemplate(selectedBuiltin.id);
  const select = (id: string) => setSelections((current) => ({ ...current, [group]: id }));
  const newId = () => `custom.${group}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const add = () => {
    const id = newId();
    saveCustomPostfixTemplate({ id, group, key: "key", description: "", body: "$EXPR$$END$" });
    select(id);
  };
  const duplicate = () => {
    if (!selected) return;
    const id = newId();
    const fields = editableFields(selected);
    const sourceId = selectedBuiltin?.values ? selectedBuiltin.id : selectedCustom?.sourceId;
    saveCustomPostfixTemplate({
      id,
      group,
      ...fields,
      ...(selected.wrapCompound ? { wrapCompound: true } : {}),
      ...(selected.action ? { action: selected.action } : {}),
      ...(sourceId ? { sourceId } : {}),
      variables: fields.variables?.map((v) => ({ ...v })),
      expressionTypes: fields.expressionTypes ? [...fields.expressionTypes] : undefined,
    });
    select(id);
  };
  const remove = () => {
    if (!selectedCustom) return;
    const next = list[selectedIndex + 1] ?? list[selectedIndex - 1];
    removeCustomPostfixTemplate(selectedCustom.id);
    setSelections((current) => {
      const rest = { ...current };
      if (next) rest[group] = next.id;
      else delete rest[group];
      return rest;
    });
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
            <IconButton
              icon="copy"
              size="small"
              title="Duplicate Template"
              disabled={!selected}
              onClick={duplicate}
            />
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
                    <span className={clsx(styles.mono, t.id in settings.overrides && styles.modified)}>
                      .{t.key}
                    </span>
                    <span className={styles.itemDetail}>{t.description}</span>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
        {selected && (
          <div className={styles.postfixDetails}>
            {selectedCustom ? (
              <PostfixTemplateEditor
                key={selectedCustom.id}
                template={selected}
                onChange={(patch) => saveCustomPostfixTemplate({ ...selectedCustom, ...patch })}
              />
            ) : (
              selectedBuiltin && (
                <PostfixTemplateEditor
                  key={selectedBuiltin.id}
                  template={selected}
                  onChange={(patch) =>
                    savePostfixOverride(selectedBuiltin.id, { ...editableFields(selected), ...patch })
                  }
                  onReset={modifiedBuiltin ? () => resetPostfixOverride(selectedBuiltin.id) : undefined}
                />
              )
            )}
            <PostfixPreview template={selected} />
          </div>
        )}
      </div>
    </div>
  );
}
