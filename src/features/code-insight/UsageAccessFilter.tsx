import { useMemo } from "react";
import { create } from "zustand";
import clsx from "clsx";
import { useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { normalizeFolder, type RootFolder } from "@/platform/languageSettings";
import { currentRoots, inFileSet, projectRelative, type ProjectFileSet } from "@/platform/projectRoots";
import { isModuleFile } from "@/editor/api";
import { IconButton, Select } from "@/ui";
import type { Usage, UsageScope } from "./usages";
import { useFindUsagesOptions } from "./findUsagesOptions";
import styles from "./UsageAccessFilter.module.css";

export interface UsageAccessOptions {
  read: boolean;
  write: boolean;
  imports: boolean;
}
const STORAGE_KEY = "openidea.usages.accessFilter.v1";
const ALL: UsageAccessOptions = { read: true, write: true, imports: true };

export function loadAccessOptions(): UsageAccessOptions {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<UsageAccessOptions> | null;
    if (saved && typeof saved.read === "boolean" && typeof saved.write === "boolean" && (saved.read || saved.write))
      return { read: saved.read, write: saved.write, imports: saved.imports !== false };
  } catch {
    /* unavailable or invalid storage: show everything */
  }
  return ALL;
}

export const useUsageAccessOptions = create<UsageAccessOptions>(() => loadAccessOptions());

export function toggleUsageAccess(which: keyof UsageAccessOptions) {
  const next = { ...useUsageAccessOptions.getState() };
  next[which] = !next[which];
  if (!next.read && !next.write) next[which === "read" ? "write" : "read"] = true;
  useUsageAccessOptions.setState(next);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* session-only */
  }
}

const FILE_SET_KEY = "openidea.usages.fileSet.v1";
const FILE_SETS: readonly ProjectFileSet[] = ["all", "production", "test"];
const isFileSet = (v: unknown): v is ProjectFileSet => FILE_SETS.some((s) => s === v);

export function loadFileSets(): Record<string, ProjectFileSet> {
  try {
    const saved = JSON.parse(localStorage.getItem(FILE_SET_KEY) ?? "null") as Record<string, unknown> | null;
    if (saved && typeof saved === "object") {
      const sets: Record<string, ProjectFileSet> = {};
      for (const [root, v] of Object.entries(saved)) if (isFileSet(v)) sets[root] = v;
      return sets;
    }
  } catch {
    /* unavailable or invalid storage: show everything */
  }
  return {};
}

/** The file set the usages are limited to, per project root. */
export const useUsageFileSets = create<Record<string, ProjectFileSet>>(() => loadFileSets());

export function setUsageFileSet(root: string, set: ProjectFileSet) {
  const next = { ...useUsageFileSets.getState(), [root]: set };
  useUsageFileSets.setState(next, true);
  try {
    localStorage.setItem(FILE_SET_KEY, JSON.stringify(next));
  } catch {
    /* session-only */
  }
}

/** The open project's file set right now (non-reactive); a search in Project and Libraries is not limited. */
export function currentUsageFileSet(scope?: UsageScope | null): ProjectFileSet {
  if (scope === "libraries") return "all";
  const root = useProject.getState().project?.root ?? "";
  const saved = useUsageFileSets.getState()[root];
  if (saved) return saved;
  const preferred = useFindUsagesOptions.getState().scope;
  return preferred === "libraries" ? "all" : preferred;
}

/** The open project's file set; a search in Project and Libraries is not limited. */
export function useUsageFileSet(scope?: UsageScope | null): ProjectFileSet {
  const root = useProject((s) => s.project?.root ?? "");
  const saved = useUsageFileSets((s) => s[root]);
  const preferred = useFindUsagesOptions((s) => s.scope);
  if (scope === "libraries") return "all";
  return saved ?? (preferred === "libraries" ? "all" : preferred);
}

/** A usage on a line that begins an import statement (`import a.b.C;`, `from a import C`). */
const IMPORT_LINE = /^\s*(?:import(?![\w$])|from\b.*\bimport\b)/;
export const isImportStatement = (u: Usage) => IMPORT_LINE.test(u.text);

export function filterUsageAccess(
  items: readonly Usage[],
  options: UsageAccessOptions,
  fileSet: ProjectFileSet = "all",
  roots: readonly RootFolder[] = fileSet === "all" ? [] : currentRoots(),
): Usage[] {
  // A library below a linked module's folder is no part of the project.
  const relative = (path: string) => projectRelative(path) ?? (isModuleFile(path) ? normalizeFolder(path) : null);
  return items.filter((u) => {
    if (fileSet !== "all" && !inFileSet(fileSet, u.path, roots, relative(u.path))) return false;
    if (isImportStatement(u) && !options.imports) return false;
    // Old categories and ordinary LSP locations are unclassified. Never infer
    // access from an accessor name/category or silently hide unknown entries.
    if (!u.access || u.access === "unknown" || u.access === "readWrite") return true;
    return u.access === "read" ? options.read : options.write;
  });
}

export const supportsUsageAccess = (items: readonly Usage[]) => items.some((u) => u.access && u.access !== "unknown");
export const hasImportStatements = (items: readonly Usage[]) => items.some(isImportStatement);

export function UsageAccessFilter({ items, vertical }: { items: readonly Usage[]; vertical?: boolean }) {
  const tx = useTx();
  const options = useUsageAccessOptions();
  const access = useMemo(() => supportsUsageAccess(items), [items]);
  const imports = useMemo(() => hasImportStatements(items), [items]);
  if (!access && !imports) return null;
  return (
    <div
      className={clsx(styles.toolbar, vertical && styles.vertical)}
      role={vertical ? "group" : "toolbar"}
      aria-label={tx("Usage access filters")}
    >
      {access && (
        <>
          <IconButton
            icon="show-read-access"
            size="small"
            iconSize={16}
            title="Show read accesses"
            pressed={options.read}
            onClick={() => toggleUsageAccess("read")}
          />
          <IconButton
            icon="show-write-access"
            size="small"
            iconSize={16}
            title="Show write accesses"
            pressed={options.write}
            onClick={() => toggleUsageAccess("write")}
          />
        </>
      )}
      {imports && (
        <IconButton
          icon="show-import-statements"
          size="small"
          iconSize={16}
          title="Show import statements"
          pressed={options.imports}
          onClick={() => toggleUsageAccess("imports")}
        />
      )}
    </div>
  );
}

/** IDEA's scope chooser of the usages views: the file set, and Project and Libraries when the search has that choice. */
export function UsageScopeSelect({
  scope,
  onScope,
  className,
  id,
}: {
  scope: UsageScope | null | undefined;
  onScope: (scope: UsageScope) => void;
  className?: string;
  id?: string;
}) {
  const tx = useTx();
  const root = useProject((s) => s.project?.root ?? "");
  const set = useUsageFileSet(scope);
  const options: { value: ProjectFileSet | "libraries"; label: string }[] = [
    { value: "all", label: tx("Project Files") },
    { value: "production", label: tx("Project Production Files") },
    { value: "test", label: tx("Project Test Files") },
  ];
  if (scope) options.push({ value: "libraries", label: tx("Project and Libraries") });
  return (
    <Select<ProjectFileSet | "libraries">
      id={id}
      variant="ghost"
      aria-label={tx("Scope")}
      className={className}
      value={scope === "libraries" ? "libraries" : set}
      options={options}
      onChange={(v) => {
        setUsageFileSet(root, v === "libraries" ? "all" : v);
        if (scope && (v === "libraries") !== (scope === "libraries"))
          onScope(v === "libraries" ? "libraries" : "project");
      }}
    />
  );
}
