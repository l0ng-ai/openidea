/**
 * "Create Library" dialog opened from Project view › Add as Library…:
 * mirrors IDEA's dialog for turning a `.jar` or JAR directory (such as `WEB-INF/lib`)
 * into a project library in `projectStructure.libraries`.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Dialog, Icon, Input, Select, T, type SelectOption } from "@/ui";
import {
  DEPENDENCY_SCOPES,
  normalizeFolder,
  validateProjectStructure,
  type DependencyScopeValid,
} from "@/platform/languageSettings";
import { relativePath, useProject } from "@/platform/project";
import { tx } from "@/platform/i18n";
import {
  addProjectLibrary,
  closeAddAsLibraryDialog,
  isJarPath,
  libraryClassPaths,
  suggestLibraryName,
  useAddLibraryRequest,
  type AddLibraryRequest,
} from "./addLibrary";
import styles from "./AddLibraryDialog.module.css";

const SCOPE_OPTIONS: SelectOption[] = DEPENDENCY_SCOPES.map((s) => ({
  value: s,
  label: s === "compile" ? "Compile" : s === "test" ? "Test" : s === "runtime" ? "Runtime" : "Provided",
}));

function AddLibraryDialog({ request }: { request: AddLibraryRequest }) {
  const root = useProject((s) => s.project?.root ?? null);
  const settings = useProject((s) => s.settings);
  const existing = useMemo(() => validateProjectStructure(settings?.projectStructure).libraries, [settings]);
  const classPaths = useMemo(() => {
    if (!root) return [];
    const filtered = libraryClassPaths(request.paths, root, existing);
    return filtered.length > 0
      ? filtered
      : [...new Set(request.paths.map((p) => normalizeFolder(relativePath(root, p))).filter(Boolean))];
  }, [request.paths, root, existing]);

  const [name, setName] = useState(() => suggestLibraryName(request.paths, root ?? "", existing));
  const [scope, setScope] = useState<DependencyScopeValid>("compile");
  const [saving, setSaving] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const nameId = useId();

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);

  const trimmed = name.trim();
  const duplicate = trimmed.length > 0 && existing.some((l) => l.name.trim() === trimmed);
  const validationError = !trimmed
    ? tx("Library name cannot be empty.")
    : duplicate
      ? tx("A library with this name already exists.")
      : null;

  const submit = async () => {
    if (saving || validationError) return;
    setSaving(true);
    setSubmitError(null);
    try {
      const saved = await addProjectLibrary({ name: trimmed, paths: request.paths, scope });
      if (saved) closeAddAsLibraryDialog();
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      title="Create Library"
      onClose={() => !saving && closeAddAsLibraryDialog()}
      width={460}
      buttons={[
        { label: "OK", role: "default", disabled: saving || !!validationError, onClick: () => void submit() },
        { label: "Cancel", role: "cancel", disabled: saving, onClick: closeAddAsLibraryDialog },
      ]}
    >
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className={styles.fields}>
          <label className={styles.label} htmlFor={nameId}>
            <T>Name</T>
          </label>
          <div className={styles.control}>
            <Input
              id={nameId}
              ref={inputRef}
              value={name}
              disabled={saving}
              invalid={!!validationError}
              aria-label="Library name"
              onChange={(e) => {
                setName(e.target.value);
                setSubmitError(null);
              }}
            />
            {validationError && (
              <div className={styles.error} role="alert">
                {validationError}
              </div>
            )}
          </div>

          <span className={styles.label}>
            <T>Scope</T>
          </span>
          <div className={styles.control}>
            <Select
              value={scope}
              disabled={saving}
              options={SCOPE_OPTIONS}
              onChange={(v) => setScope(v as DependencyScopeValid)}
              aria-label="Library scope"
            />
          </div>

          <span className={styles.label}>
            <T>Classes</T>
          </span>
          <div className={styles.control}>
            <div className={styles.pathList} role="list" aria-label={tx("Library Roots")}>
              {classPaths.map((p) => (
                <div key={p} className={styles.pathItem} role="listitem">
                  <Icon name={isJarPath(p) ? "file-archive" : "folder-library"} size={14} />
                  <span className={styles.pathText}>{p}</span>
                </div>
              ))}
            </div>
          </div>
        </div>

        {submitError && (
          <div className={styles.error} role="alert">
            {submitError}
          </div>
        )}
      </form>
    </Dialog>
  );
}

export function AddLibraryDialogHost() {
  const request = useAddLibraryRequest();
  if (!request) return null;
  return <AddLibraryDialog key={request.seq} request={request} />;
}
