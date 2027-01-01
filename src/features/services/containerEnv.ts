/** Environment editing helpers shared by the container dashboard, confirm dialog, and run configurations. */

export interface EnvEntry {
  key: string;
  value: string;
}

export type EnvChangeKind = "added" | "changed" | "removed";

export interface EnvChange {
  key: string;
  kind: EnvChangeKind;
  oldValue?: string;
  newValue?: string;
}

/** Values are hidden by default; the key heuristic covers common credentials without naming every vendor. */
const SENSITIVE_KEY =
  /(?:^|[_-])(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth|authorization|cookie|session[_-]?key|database[_-]?url|dsn|connection[_-]?string)(?:$|[_-])/i;

export const SECRET_MASK = "••••••••";

export function isSensitiveEnvKey(key: string): boolean {
  return SENSITIVE_KEY.test(key.trim());
}

export function displayEnvValue(key: string, value: string): string {
  if (isSensitiveEnvKey(key)) return value ? SECRET_MASK : "—";
  return value || "—";
}

export function entriesFromPairs(rows: ReadonlyArray<readonly [string, string]>): EnvEntry[] {
  return rows.map(([key, value]) => ({ key, value }));
}

/** Parses the run configuration's `KEY=value; OTHER=value` format. */
export function entriesFromRunParam(raw: string | undefined): EnvEntry[] {
  const out: EnvEntry[] = [];
  const seen = new Set<string>();
  for (const part of (raw ?? "").split(/[;\n]+/)) {
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf("=");
    const key = (eq >= 0 ? item.slice(0, eq) : item).trim();
    const value = eq >= 0 ? item.slice(eq + 1) : "";
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, value });
  }
  return out;
}

/** Applies a run configuration's environment overrides to the container's current environment. */
export function mergeRunConfigEnvironment(existing: readonly EnvEntry[], raw: string | undefined): EnvEntry[] {
  const out = existing.map((entry) => ({ ...entry }));
  const byKey = new Map(out.map((entry, index) => [entry.key, index]));
  for (const override of entriesFromRunParam(raw)) {
    const index = byKey.get(override.key);
    if (index === undefined) {
      byKey.set(override.key, out.length);
      out.push(override);
    } else if (override.value || raw?.includes(`${override.key}=`)) {
      out[index] = override;
    }
  }
  return out;
}

export function validateEnvironment(entries: readonly EnvEntry[]): string | null {
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = entry.key.trim();
    if (!key) return "Environment variable names cannot be empty.";
    if (key.includes("=") || /[\r\n\0]/.test(key)) {
      return "Environment variable names cannot contain '=', new lines, or NUL characters.";
    }
    if (entry.value.includes("\0")) return `Environment variable ${key} contains an unsupported NUL character.`;
    if (seen.has(key)) return `Duplicate environment variable: ${key}`;
    seen.add(key);
  }
  return null;
}

export function environmentChanges(oldEntries: readonly EnvEntry[], newEntries: readonly EnvEntry[]): EnvChange[] {
  const oldMap = new Map(oldEntries.map((entry) => [entry.key, entry.value]));
  const newMap = new Map(newEntries.map((entry) => [entry.key, entry.value]));
  const keys = new Set([...oldMap.keys(), ...newMap.keys()]);
  const changes: EnvChange[] = [];
  for (const key of keys) {
    const oldValue = oldMap.get(key);
    const newValue = newMap.get(key);
    if (oldValue === undefined && newValue !== undefined) {
      changes.push({ key, kind: "added", newValue });
    } else if (oldValue !== undefined && newValue === undefined) {
      changes.push({ key, kind: "removed", oldValue });
    } else if (oldValue !== newValue) {
      changes.push({ key, kind: "changed", oldValue, newValue });
    }
  }
  return changes.sort((a, b) => a.key.localeCompare(b.key));
}

export function wireEnvironment(entries: readonly EnvEntry[]): EnvEntry[] {
  return entries.map((entry) => ({ key: entry.key.trim(), value: entry.value }));
}
