import { create } from "zustand";
import clsx from "clsx";
import { useTx } from "@/platform/i18n";
import { IconButton } from "@/ui";
import type { Usage } from "./usages";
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

/** A usage on a line that begins an import statement (`import a.b.C;`, `from a import C`). */
const IMPORT_LINE = /^\s*(?:import(?![\w$])|from\b.*\bimport\b)/;
export const isImportStatement = (u: Usage) => IMPORT_LINE.test(u.text);

export function filterUsageAccess(items: readonly Usage[], options: UsageAccessOptions): Usage[] {
  return items.filter((u) => {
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
  const access = supportsUsageAccess(items);
  const imports = hasImportStatements(items);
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
