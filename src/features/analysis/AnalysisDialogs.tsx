/** Inspect Code, Locate Duplicates and Search / Replace Structurally dialogs. */
import { useEffect, useId, useMemo, useState } from "react";
import clsx from "clsx";
import {
  call,
  commands,
  isTauri,
  type DuplicateOptions,
  type StructuralFile,
  type StructuralLanguage,
  type WorkspaceEdit,
} from "@/platform/ipc";
import { executeAction } from "@/platform/actions";
import { editorPrefs } from "@/platform/editorSettings";
import { monoFontFamily } from "@/platform/fonts";
import {
  activeProfileId,
  BUILTIN_INSPECTIONS,
  listProfiles,
  seenDiagnosticCodes,
  validateInspections,
  type ProfileId,
} from "@/platform/inspections";
import { basename, relativePath, useProject } from "@/platform/project";
import { Button, Checkbox, Dialog, Input, List, listNavigate, Select, Spinner, T } from "@/ui";
import { openDialog } from "./dialogStack";
import { ScopeFields } from "./dialogs";
import { locateDuplicates, loadDuplicateOptions } from "./duplicates";
import { runInspection, type InspectionTarget } from "./inspect";
import { runCodeCleanup, runReformat, type CleanupOptions, type ReformatOptions, type ReformatTarget } from "./cleanup";
import { currentFile, defaultScope, type ScopeChoice } from "./scope";
import {
  applyStructuralReplace,
  buildReplaceEdit,
  loadStructuralForm,
  matchKey,
  saveStructuralForm,
  searchStructurally,
  showStructuralResults,
  type StructuralForm,
} from "./structural";
import styles from "./Analysis.module.css";
import fieldsetStyles from "@/ui/DialogFieldset.module.css";
import { tx } from "@/platform/i18n";
import { notifications } from "@/workbench/contributions";
import { reformatChangedTextOnly, setReformatChangedTextOnly } from "@/editor/lsp/reformatScope";

function ProfileField({ value, onChange }: { value: ProfileId; onChange: (id: ProfileId) => void }) {
  const hasProject = useProject((s) => !!s.project);
  const settings = useProject((s) => s.settings);
  const profiles = useMemo(
    () =>
      listProfiles(validateInspections(settings?.inspections), hasProject).map((p) => ({
        value: p.id,
        label: p.label,
        detail: p.level === "project" ? "Project" : "IDE",
      })),
    [hasProject, settings],
  );
  return (
    <div className={styles.fieldRow}>
      <span>
        <T>Inspection profile:</T>
      </span>
      <Select
        className={styles.grow}
        aria-label="Inspection profile"
        value={value}
        options={profiles}
        onChange={onChange}
      />
      <Button
        aria-label="Configure inspections"
        onClick={() => void executeAction("file.settings", "editor.inspections")}
      >
        …
      </Button>
    </div>
  );
}

function InspectCodeDialog({ onClose }: { onClose: () => void }) {
  const [scope, setScope] = useState<ScopeChoice>(() => defaultScope());
  const [profile, setProfile] = useState<ProfileId>(activeProfileId);
  const ok = () => {
    onClose();
    void runInspection(scope, profile);
  };
  return (
    <Dialog
      open
      title="Specify Inspection Scope"
      onClose={onClose}
      width={440}
      buttons={[
        { label: "Analyze", role: "default", onClick: ok },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <ScopeFields name="inspect-scope" value={scope} onChange={setScope} />
        <ProfileField value={profile} onChange={setProfile} />
        <div className={styles.hint}>
          <T>Files are checked by their language servers; files without one are skipped.</T>
        </div>
      </div>
    </Dialog>
  );
}

interface InspectionChoice {
  target: InspectionTarget;
  label: string;
  detail: string;
}

/** The language servers that have reported something, each followed by its codes: Inspect Code runs no other inspections. */
export function inspectionChoices(): InspectionChoice[] {
  const own = new Set(BUILTIN_INSPECTIONS.flatMap((b) => [b.producer, b.id]));
  const codes = seenDiagnosticCodes().filter(
    ({ producer, code }) => !own.has(producer) && !own.has(code) && !producer.startsWith("plugin:"),
  );
  return [...new Set(codes.map((c) => c.producer))]
    .sort((a, b) => a.localeCompare(b))
    .flatMap((producer) => [
      { target: { producer }, label: producer, detail: tx("All problems") },
      ...codes
        .filter((c) => c.producer === producer)
        .sort((a, b) => a.code.localeCompare(b.code))
        .map(({ code }) => ({ target: { producer, code }, label: code, detail: producer })),
    ]);
}

function RunInspectionByNameDialog({ onClose }: { onClose: () => void }) {
  const [scope, setScope] = useState<ScopeChoice>(() => defaultScope());
  const [profile, setProfile] = useState<ProfileId>(activeProfileId);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [useMask, setUseMask] = useState(false);
  const [mask, setMask] = useState("");
  const listId = useId();
  const choices = useMemo(() => inspectionChoices(), []);
  const q = query.trim().toLowerCase();
  const shown = choices.filter((c) => `${c.label} ${c.detail}`.toLowerCase().includes(q));
  const run = (choice: InspectionChoice | undefined) => {
    if (!choice) return;
    onClose();
    void runInspection(scope, profile, choice.target, useMask ? mask : "");
  };
  return (
    <Dialog
      open
      title="Run Inspection by Name"
      onClose={onClose}
      width={460}
      buttons={[
        { label: "Run", role: "default", disabled: !shown[active], onClick: () => run(shown[active]) },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <Input
          autoFocus
          value={query}
          placeholder="Inspection"
          aria-label="Inspection"
          aria-controls={listId}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            const next = listNavigate(e.key === "ArrowUp" || e.key === "ArrowDown" ? e.key : "", {
              items: shown,
              active,
            });
            if (next === null) return;
            e.preventDefault();
            setActive(next);
          }}
        />
        <List
          id={listId}
          className={styles.inspectionList}
          aria-label="Inspections"
          items={shown}
          getKey={({ target }) => `${target.producer}\u0000${target.code ?? ""}`}
          activeIndex={active}
          onActiveChange={setActive}
          onActivate={run}
          renderItem={({ label, detail }) => (
            <span className={styles.inspectionRow}>
              <span>{label}</span>
              <span className={styles.inspectionDetail}>{detail}</span>
            </span>
          )}
          empty={
            <div className={styles.hint}>
              {choices.length ? (
                <T>No matching inspections</T>
              ) : (
                <T>Inspections are listed once a language server has reported a problem.</T>
              )}
            </div>
          }
        />
        <ScopeFields name="inspection-by-name-scope" value={scope} onChange={setScope} />
        <ProfileField value={profile} onChange={setProfile} />
        <div className={styles.reformatMask}>
          <Checkbox checked={useMask} onChange={setUseMask} label="File mask:" />
          <Input
            className={styles.reformatMaskInput}
            value={mask}
            disabled={!useMask}
            placeholder="*.py, *.ts"
            onChange={(e) => setMask(e.target.value)}
            aria-label="File mask"
          />
        </div>
        <div className={styles.hint}>
          <T>An inspection that the profile turns off runs too. The profile sets its severity.</T>
        </div>
      </div>
    </Dialog>
  );
}

const CLEANUP_SCOPES = ["project", "directory", "file", "changed"] as const;

function CodeCleanupDialog({ onClose }: { onClose: () => void }) {
  const [scope, setScope] = useState<ScopeChoice>(() => defaultScope(currentFile() ? "file" : "project"));
  const [options, setOptions] = useState<CleanupOptions>({ fixAll: true, optimizeImports: true, reformat: true });
  const any = options.fixAll || options.optimizeImports || options.reformat;
  const ok = () => {
    if (!any) return;
    onClose();
    void runCodeCleanup(scope, options);
  };
  return (
    <Dialog
      open
      title="Run Code Cleanup"
      onClose={onClose}
      width={440}
      buttons={[
        { label: "OK", role: "default", disabled: !any, onClick: ok },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <ScopeFields name="cleanup-scope" value={scope} onChange={setScope} kinds={CLEANUP_SCOPES} />
        <Checkbox
          checked={options.fixAll}
          onChange={(fixAll) => setOptions({ ...options, fixAll })}
          label="Apply the language servers' automatic fixes"
        />
        <Checkbox
          checked={options.optimizeImports}
          onChange={(optimizeImports) => setOptions({ ...options, optimizeImports })}
          label="Optimize imports"
        />
        <Checkbox
          checked={options.reformat}
          onChange={(reformat) => setOptions({ ...options, reformat })}
          label="Reformat code"
        />
        <div className={styles.hint}>
          <T>Files are cleaned up by their language servers and saved; files without one are skipped.</T>
        </div>
      </div>
    </Dialog>
  );
}

/** The Reformat Code dialog's last choices, remembered as IDEA does. */
let lastReformat: ReformatOptions & { useMask: boolean } = {
  recursive: true,
  optimizeImports: false,
  mask: "",
  useMask: false,
  changedTextOnly: false,
};

/** IDEA's Reformat Code dialog for a directory or several files of the project view. */
function ReformatCodeDialog({ targets, onClose }: { targets: readonly ReformatTarget[]; onClose: () => void }) {
  const [options, setOptions] = useState(() => ({ ...lastReformat, changedTextOnly: reformatChangedTextOnly() }));
  const root = useProject((s) => s.project?.root ?? "");
  const only = targets.length === 1 ? targets[0]! : null;
  const subject = only ? relativePath(root, only.path) || basename(only.path) : tx`${targets.length} selected items`;
  const ok = () => {
    lastReformat = options;
    setReformatChangedTextOnly(options.changedTextOnly);
    onClose();
    const { useMask, ...run } = options;
    void runReformat(targets, { ...run, mask: useMask ? run.mask : "" });
  };
  return (
    <Dialog
      open
      title="Reformat Code"
      onClose={onClose}
      width={440}
      buttons={[
        { label: "Run", role: "default", onClick: ok },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={fieldsetStyles.body}>
        <div className={styles.reformatSubject}>{subject}</div>
        <fieldset className={fieldsetStyles.group}>
          <legend className={fieldsetStyles.legend}>
            <T>Options</T>
          </legend>
          <Checkbox
            checked={options.optimizeImports}
            onChange={(optimizeImports) => setOptions({ ...options, optimizeImports })}
            label="Optimize imports"
          />
          <Checkbox
            checked={options.changedTextOnly}
            onChange={(changedTextOnly) => setOptions({ ...options, changedTextOnly })}
            label="Only VCS changed text"
          />
          {targets.some((t) => t.dir) && (
            <Checkbox
              checked={options.recursive}
              onChange={(recursive) => setOptions({ ...options, recursive })}
              label="Include subdirectories"
            />
          )}
        </fieldset>
        <fieldset className={fieldsetStyles.group}>
          <legend className={fieldsetStyles.legend}>
            <T>Filters</T>
          </legend>
          <div className={styles.reformatMask}>
            <Checkbox
              checked={options.useMask}
              onChange={(useMask) => setOptions({ ...options, useMask })}
              label="File mask:"
            />
            <Input
              className={styles.reformatMaskInput}
              value={options.mask}
              disabled={!options.useMask}
              placeholder="*.sh, *.py"
              onChange={(e) => setOptions({ ...options, mask: e.target.value })}
              aria-label="File mask"
            />
          </div>
        </fieldset>
        <div className={styles.hint}>
          <T>Files are reformatted by their language's formatter and saved; files without one are skipped.</T>
        </div>
      </div>
    </Dialog>
  );
}

function DuplicatesDialog({ onClose }: { onClose: () => void }) {
  const [scope, setScope] = useState<ScopeChoice>(() => defaultScope());
  const [options, setOptions] = useState<DuplicateOptions>(loadDuplicateOptions);
  const [minText, setMinText] = useState(String(options.minTokens));
  const min = Number(minText);
  const valid = Number.isInteger(min) && min >= 10 && min <= 10_000;
  const ok = () => {
    if (!valid) return;
    onClose();
    void locateDuplicates(scope, { ...options, minTokens: min });
  };
  return (
    <Dialog
      open
      title="Locate Duplicates"
      onClose={onClose}
      width={440}
      buttons={[
        { label: "OK", role: "default", disabled: !valid, onClick: ok },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <ScopeFields name="duplicates-scope" value={scope} onChange={setScope} />
        <label className={styles.fieldRow}>
          <span>
            <T>Minimum size</T>
          </span>
          <Input
            className={styles.number}
            type="number"
            min={10}
            value={minText}
            invalid={!valid}
            onChange={(e) => setMinText(e.target.value)}
            aria-label="Minimum duplicate size in tokens"
          />
          <span className={styles.hint}>
            <T>tokens</T>
          </span>
        </label>
        <Checkbox
          checked={options.anonymizeIdentifiers}
          onChange={(v) => setOptions({ ...options, anonymizeIdentifiers: v })}
          label="Anonymize variables, fields, methods and types"
        />
        <Checkbox
          checked={options.anonymizeLiterals}
          onChange={(v) => setOptions({ ...options, anonymizeLiterals: v })}
          label="Anonymize literals"
        />
      </div>
    </Dialog>
  );
}

function useStructuralLanguages(): StructuralLanguage[] | null {
  const [langs, setLangs] = useState<StructuralLanguage[] | null>(() => (isTauri() ? null : []));
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    void call(commands.structuralLanguages()).then(
      (l) => alive && setLangs(l),
      () => alive && setLangs([]),
    );
    return () => {
      alive = false;
    };
  }, []);
  return langs;
}

/** Template validation while typing (debounced). */
function useTemplateError(pattern: string, language: string): string | null {
  const key = `${language}\u0000${pattern}`;
  const [result, setResult] = useState<{ key: string; error: string | null }>({ key: "", error: null });
  const applicable = isTauri() && !!pattern.trim() && !!language;
  useEffect(() => {
    if (!applicable) return;
    let alive = true;
    const t = setTimeout(() => {
      void call(commands.structuralValidate({ pattern, language, replacement: null, maxMatches: 0 })).then(
        () => alive && setResult({ key, error: null }),
        (e) => alive && setResult({ key, error: e instanceof Error ? e.message : String(e) }),
      );
    }, 250);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [applicable, key, pattern, language]);
  return applicable && result.key === key ? result.error : null;
}

function StructuralDialog({ replace, onClose }: { replace: boolean; onClose: () => void }) {
  const [form, setForm] = useState<StructuralForm>(loadStructuralForm);
  const [scope, setScope] = useState<ScopeChoice>(() => defaultScope());
  const [busy, setBusy] = useState(false);
  const settings = useProject((s) => s.settings);
  const font = settings?.editor;
  const fallback = editorPrefs(settings).fallbackFont;
  const templateFont = {
    fontFamily:
      font?.fontFamily || fallback ? monoFontFamily(font?.fontFamily, fallback, "var(--font-mono)") : undefined,
    fontSize: font?.fontSize ?? undefined,
    lineHeight: font?.lineHeight != null ? `${font.lineHeight}px` : undefined,
  };
  const languages = useStructuralLanguages();
  // The editor's language when it has a grammar, else the first supported one.
  const language =
    languages && languages.length && !languages.some((l) => l.id === form.language) ? languages[0]!.id : form.language;
  const error = useTemplateError(form.pattern, language);
  const options = useMemo(() => (languages ?? []).map((l) => ({ value: l.id, label: l.name })), [languages]);
  const ready = !!form.pattern.trim() && !!language && !error && !busy;

  const run = async () => {
    if (!ready) return;
    saveStructuralForm({ ...form, language });
    setBusy(true);
    const query = { pattern: form.pattern, language, replacement: replace ? form.replacement : null, maxMatches: 0 };
    const result = await searchStructurally(query, scope);
    setBusy(false);
    if (!result) return;
    onClose();
    if (!replace) {
      await showStructuralResults(form.pattern, result.files, result.summary);
    } else if (!result.files.length) {
      await showStructuralResults(form.pattern, result.files, result.summary);
    } else {
      await showReplacePreview(result.files);
    }
  };

  return (
    <Dialog
      open
      title={replace ? "Structural Replace" : "Structural Search"}
      onClose={onClose}
      width={620}
      footerStart={busy ? <Spinner size={14} label="Searching" /> : undefined}
      buttons={[
        { label: replace ? "Find…" : "Find", role: "default", disabled: !ready, onClick: () => void run() },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={clsx(styles.form, replace && styles.replaceForm)}>
        <div className={styles.templateSection}>
          <div className={styles.templateHeader}>
            <label htmlFor="ssr-template">
              <T>Search template</T>
            </label>
            <Select
              value={language || null}
              options={options}
              onChange={(language) => setForm({ ...form, language })}
              placeholder={languages ? "No languages" : "Loading…"}
              className={styles.languageSelect}
              variant="ghost"
              aria-label="Language"
            />
          </div>
          <textarea
            id="ssr-template"
            className={styles.template}
            style={templateFont}
            spellCheck={false}
            value={form.pattern}
            placeholder="$a$.equals($b$)"
            onChange={(e) => setForm({ ...form, pattern: e.target.value })}
            data-autofocus=""
          />
          {error && <div className={styles.error}>{error}</div>}
        </div>
        {replace && (
          <div className={styles.templateSection}>
            <label htmlFor="ssr-replacement">
              <T>Replace template</T>
            </label>
            <textarea
              id="ssr-replacement"
              className={styles.template}
              style={templateFont}
              spellCheck={false}
              value={form.replacement}
              placeholder="Objects.equals($a$, $b$)"
              onChange={(e) => setForm({ ...form, replacement: e.target.value })}
            />
          </div>
        )}
        <div className={styles.hint}>
          <T>Placeholders:</T> <code>$name$</code> or <code>$NAME</code> <T>match one node,</T> <code>$$$NAME</code>{" "}
          <T>any number of nodes (arguments, statements). A placeholder used twice must match equal code.</T>
        </div>
        <ScopeFields name="ssr-scope" value={scope} onChange={setScope} />
      </div>
    </Dialog>
  );
}

function ReplacePreviewDialog({
  files,
  preconditions,
  onClose,
}: {
  files: StructuralFile[];
  preconditions: WorkspaceEdit["preconditions"];
  onClose: () => void;
}) {
  const [excluded, setExcluded] = useState<Set<string>>(() => new Set());
  const edit = useMemo(() => buildReplaceEdit(files, excluded), [files, excluded]);
  const count = edit.files.reduce((n, f) => n + (f.kind === "edit" ? f.edits.length : 0), 0);
  const toggle = (key: string, on: boolean) =>
    setExcluded((s) => {
      const next = new Set(s);
      if (on) next.delete(key);
      else next.add(key);
      return next;
    });
  return (
    <Dialog
      open
      title="Replace Structurally: Preview"
      onClose={onClose}
      width={720}
      footerStart={
        <span
          className={styles.hint}
        >{`${count} replacement${count === 1 ? "" : "s"} in ${edit.files.length} file${edit.files.length === 1 ? "" : "s"}`}</span>
      }
      buttons={[
        {
          label: "Replace",
          role: "default",
          disabled: count === 0,
          onClick: () => {
            onClose();
            void applyStructuralReplace({ ...edit, preconditions });
          },
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <ul className={styles.previewList} aria-label={tx("Replacements")}>
        {files.flatMap((f) =>
          f.matches.map((m, i) => {
            const key = matchKey(f.path, i);
            return (
              <li key={key} className={styles.previewItem}>
                <Checkbox
                  checked={!excluded.has(key)}
                  onChange={(on) => toggle(key, on)}
                  aria-label={tx`Replace in ${f.relPath}:${m.range.start.line + 1}`}
                />
                <div className={styles.previewBody}>
                  <span className={styles.previewWhere}>
                    {basename(f.path)}:{m.range.start.line + 1} · {f.relPath}
                  </span>
                  <pre className={styles.previewOld}>{m.text}</pre>
                  <pre className={styles.previewNew}>{m.replacement ?? ""}</pre>
                </div>
              </li>
            );
          }),
        )}
      </ul>
    </Dialog>
  );
}

export const showInspectCodeDialog = () => openDialog((close) => <InspectCodeDialog onClose={close} />);
export const showRunInspectionByNameDialog = () => openDialog((close) => <RunInspectionByNameDialog onClose={close} />);
export const showDuplicatesDialog = () => openDialog((close) => <DuplicatesDialog onClose={close} />);
export const showCodeCleanupDialog = () => openDialog((close) => <CodeCleanupDialog onClose={close} />);
export const showReformatCodeDialog = (targets: readonly ReformatTarget[]) =>
  openDialog((close) => <ReformatCodeDialog targets={targets} onClose={close} />);
export const showStructuralDialog = (replace: boolean) =>
  openDialog((close) => <StructuralDialog replace={replace} onClose={close} />);
export const showReplacePreview = async (files: StructuralFile[]) => {
  try {
    const edit = buildReplaceEdit(files, new Set());
    const prepared = isTauri() ? await call(commands.prepareWorkspaceEdit(edit)) : edit;
    openDialog((close) => (
      <ReplacePreviewDialog files={files} preconditions={prepared.preconditions} onClose={close} />
    ));
  } catch (error) {
    notifications().notify({
      level: "error",
      title: "Cannot preview replacements",
      body: error instanceof Error ? error.message : String(error),
    });
  }
};
