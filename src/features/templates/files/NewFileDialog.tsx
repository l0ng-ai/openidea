/** "New ▸ <template>" dialog: template chooser, then name + kind (IDEA's New Class dialog). */
import { useEffect, useEffectEvent, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { create } from "zustand";
import clsx from "clsx";
import { relativePath, useProject } from "@/platform/project";
import { isImeKey } from "@/platform/ime";
import { notifications } from "@/workbench/contributions";
import { Dialog, Icon, Input, List, listNavigate } from "@/ui";
import { createFromTemplate, packageFor, packageStyleFor } from "./create";
import { planFile, withKind, type FileTemplate } from "./model";
import { availableFileTemplates, useFileTemplates } from "./store";
import { templateIcon } from "./icon";
import styles from "./NewFileDialog.module.css";
import { tx, txPart, VerbatimTextContext } from "@/platform/i18n";

interface Request {
  directory: string;
  templateId?: string;
  /** Prefilled name (e.g. Go to Test › Create New Test…). */
  name?: string;
  /** Preselected kind id. */
  kindId?: string;
  /** An ad-hoc template contributed by another feature (New › HTTP Request). */
  template?: FileTemplate;
}

const useNewFile = create<{ request: Request | null; seq: number }>(() => ({ request: null, seq: 0 }));

export function openNewFileDialog(r: Request) {
  useNewFile.setState((s) => ({ request: r, seq: s.seq + 1 }));
}

const close = () => useNewFile.setState({ request: null });

/** Both layouts use the same module template, including any user edits. */
function withModuleLayout(template: FileTemplate): FileTemplate {
  if (template.id !== "rust") return template;
  const kinds = template.kinds.flatMap((kind) =>
    kind.id === "module" && (kind.extension ?? template.extension) === "rs"
      ? [kind, { ...kind, id: "module-dir", label: "Module (mod.rs)" }]
      : kind,
  );
  return { ...template, kinds };
}

export function NewFileDialogHost() {
  const { request, seq } = useNewFile();
  const templates = useFileTemplates((s) => s.templates);
  const unity = useProject((s) => !!s.project?.unity);
  const enabled = useMemo(() => availableFileTemplates(templates, unity), [templates, unity]);
  const [picked, setPicked] = useState<{ seq: number; id: string } | null>(null);
  if (!request) return null;
  const id = request.templateId ?? (picked?.seq === seq ? picked.id : undefined);
  const template = request.template ?? (id ? enabled.find((t) => t.id === id) : undefined);
  if (template)
    return (
      <NameStep
        key={`${seq}:${template.id}`}
        template={withModuleLayout(template)}
        directory={request.directory}
        initialName={request.name ?? template.defaultName}
        initialKind={request.kindId}
      />
    );
  return (
    <TemplateStep
      key={seq}
      templates={enabled}
      directory={request.directory}
      onPick={(t) => setPicked({ seq, id: t.id })}
    />
  );
}

function TemplateStep({
  templates,
  directory,
  onPick,
}: {
  templates: FileTemplate[];
  directory: string;
  onPick: (t: FileTemplate) => void;
}) {
  const [active, setActive] = useState(0);
  const root = useProject((s) => s.project?.root ?? "");
  const onKeyDown = (e: KeyboardEvent) => {
    if (isImeKey(e.nativeEvent)) return;
    const next = listNavigate(e.key, { items: templates, active, wrap: true });
    if (next !== null) {
      e.preventDefault();
      setActive(next);
    } else if (e.key === "Enter" && templates[active]) {
      e.preventDefault();
      onPick(templates[active]);
    }
  };
  return (
    <Dialog open onClose={close} title="New" width={320} position="top" aria-label="New file from template">
      <div className={styles.chooser} tabIndex={0} data-autofocus onKeyDown={onKeyDown}>
        <div className={styles.target}>{relativePath(root, directory) || "/"}</div>
        <List
          items={templates}
          getKey={(t) => t.id}
          activeIndex={active}
          onActiveChange={setActive}
          onActivate={(t) => onPick(t)}
          focusable={false}
          hoverSelects
          className={styles.templateList}
          aria-label="File templates"
          renderItem={(t) => (
            <span className={styles.templateRow}>
              <Icon name={templateIcon(t)} size={16} className={styles.icon} />
              {tx(t.name)}
            </span>
          )}
        />
      </div>
    </Dialog>
  );
}

function NameStep({
  template,
  directory,
  initialName,
  initialKind,
}: {
  template: FileTemplate;
  directory: string;
  initialName?: string;
  initialKind?: string;
}) {
  const [name, setName] = useState(template.fileName ?? initialName ?? "");
  const variables = template.variables ?? [];
  const hasVariables = variables.length > 0;
  const hintId = useId();
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(variables.map((v) => [v.name, ""])),
  );
  const active = useRef(true);
  const submitting = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const [kind, setKind] = useState(() =>
    Math.max(
      0,
      template.kinds.findIndex((k) => k.id === initialKind),
    ),
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pkg, setPkg] = useState("");
  const root = useProject((s) => s.project?.root ?? "");
  const effective = withKind(template, template.kinds[kind]);
  const plan = planFile(effective, directory, name, template.kinds[kind]?.id);
  const packageStyle = packageStyleFor(effective);

  useEffect(() => {
    if (!packageStyle) return;
    let live = true;
    void packageFor(withKind(template, template.kinds[kind]), plan?.directory ?? directory).then(
      (p) => live && setPkg(p),
    );
    return () => {
      live = false;
    };
  }, [template, kind, directory, plan?.directory, packageStyle]);

  const submit = async () => {
    if (submitting.current) return;
    if (!plan) {
      setError(tx(name.trim() ? "Invalid name" : "Enter a name"));
      return;
    }
    if (variables.some((v) => !values[v.name]?.trim())) {
      setError(tx("Enter a value for each variable"));
      return;
    }
    submitting.current = true;
    setBusy(true);
    let created = false;
    try {
      await createFromTemplate(
        template,
        template.kinds[kind] ?? template.kinds[0]!,
        directory,
        name,
        () => {
          created = true;
          if (active.current) close();
        },
        values,
        () => !active.current,
      );
      if (!created && active.current) close();
    } catch (e) {
      if (created) {
        notifications().notify({
          level: "error",
          title: "Could not fill the new file",
          body: e instanceof Error ? e.message : String(e),
        });
        return;
      }
      setError(e instanceof Error ? e.message : String(e));
      submitting.current = false;
      setBusy(false);
    }
  };

  const autoCreate = useEffectEvent(submit);
  useEffect(() => {
    if (template.fileName === undefined || variables.length) return;
    const timer = setTimeout(() => void autoCreate(), 0);
    return () => clearTimeout(timer);
  }, [template.fileName, variables.length]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(e.nativeEvent)) return;
    if (template.kinds.length > 1) {
      const next = listNavigate(e.key === "ArrowUp" || e.key === "ArrowDown" ? e.key : "", {
        items: template.kinds,
        active: kind,
        wrap: true,
      });
      if (next !== null) {
        e.preventDefault();
        setKind(next);
        return;
      }
    }
    if (e.key === "Enter") {
      e.preventDefault();
      void submit();
    }
  };

  const where = plan ? relativePath(root, plan.path) : relativePath(root, directory) || "/";
  return (
    <Dialog
      open
      onClose={close}
      title={tx`New ${txPart(template.name)}`}
      width={hasVariables ? 380 : 320}
      position={hasVariables ? "top" : "center"}
      popup
      aria-label={tx`New ${txPart(template.name)}`}
      className={hasVariables ? styles.variableDialog : styles.nameDialog}
      buttons={
        hasVariables
          ? [
              { label: "Cancel", role: "cancel" },
              { label: "Create", role: "default", onClick: () => void submit(), disabled: busy },
            ]
          : undefined
      }
    >
      <div className={styles.form}>
        {template.fileName === undefined && (
          <div className={hasVariables ? undefined : styles.nameField}>
            {!hasVariables && <Icon name={templateIcon(template)} size={16} className={styles.icon} />}
            <Input
              className={styles.nameInput}
              variant={hasVariables ? "framed" : "bare"}
              disabled={busy}
              data-autofocus
              value={name}
              invalid={!!error}
              placeholder={effective.extension ? tx`Name (.${effective.extension})` : "File name with extension"}
              aria-label="Name"
              aria-describedby={hintId}
              onChange={(e) => {
                setName(e.target.value);
                setError(null);
              }}
              onKeyDown={onKeyDown}
            />
          </div>
        )}
        {variables.map((v, i) => (
          <VerbatimTextContext.Provider key={v.name} value={true}>
            <label className={styles.field}>
              {v.prompt}
              <Input
                data-autofocus={template.fileName !== undefined && i === 0 ? true : undefined}
                aria-label={v.prompt}
                value={values[v.name] ?? ""}
                disabled={busy}
                onChange={(e) => {
                  setValues((s) => ({ ...s, [v.name]: e.target.value }));
                  setError(null);
                }}
                onKeyDown={onKeyDown}
              />
            </label>
          </VerbatimTextContext.Provider>
        ))}
        {template.kinds.length > 1 && (
          <div className={styles.kinds}>
            <List
              className={styles.kindList}
              aria-label={tx("Kind")}
              items={template.kinds}
              getKey={(k) => k.id}
              activeIndex={kind}
              onActiveChange={setKind}
              focusable={false}
              onActivate={(_, _index, event) => {
                if ("detail" in event && event.detail === 2) void submit();
              }}
              renderItem={(k) => (
                <>
                  <Icon name={k.icon ?? templateIcon(template)} size={16} className={styles.icon} />
                  <span className={styles.kindLabel}>{tx(k.label)}</span>
                </>
              )}
            />
          </div>
        )}
        <div
          id={hintId}
          className={clsx(styles.hint, error && styles.error)}
          title={error ? undefined : where}
          role={error ? "alert" : undefined}
        >
          {error ?? (
            <>
              {where}
              {packageStyle && pkg
                ? packageStyle === "php" || packageStyle === "csharp"
                  ? ` · namespace ${pkg}`
                  : ` · package ${pkg}`
                : ""}
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}
