import { wildcardMatch } from "./fileTypes";
import type { SqlDialectRule, SqlDialectRuleKind, SqlFileDialect } from "./ipc";

const SQL_FILE_DIALECTS: readonly SqlFileDialect[] = ["generic", "oracle", "postgres"];
const SQL_DIALECT_RULE_KINDS: readonly SqlDialectRuleKind[] = ["file", "directory", "pattern"];

interface SqlDialectSettings {
  globalSqlDialect: SqlFileDialect | null;
  projectSqlDialect: SqlFileDialect | null;
  sqlDialectRules: SqlDialectRule[];
}

export function validateSqlFileDialect(value: unknown): SqlFileDialect | null {
  return SQL_FILE_DIALECTS.find((dialect) => dialect === value) ?? null;
}

export function validateSqlDialectSettings(raw: unknown): SqlDialectSettings {
  const settings = raw as Partial<Record<keyof SqlDialectSettings, unknown>> | null | undefined;
  return {
    globalSqlDialect: validateSqlFileDialect(settings?.globalSqlDialect),
    projectSqlDialect: validateSqlFileDialect(settings?.projectSqlDialect),
    sqlDialectRules: Array.isArray(settings?.sqlDialectRules)
      ? settings.sqlDialectRules.flatMap((raw) => {
          const kind = SQL_DIALECT_RULE_KINDS.find((key) => key === raw?.kind);
          return kind && typeof raw.match === "string"
            ? [{ kind, match: raw.match, dialect: validateSqlFileDialect(raw.dialect) }]
            : [];
        })
      : [],
  };
}

const slashPath = (path: string) => path.replaceAll("\\", "/");

/** Project paths use folder boundaries. A name pattern only sees the final path segment. */
export function sqlFileDialectOf(path: string, root: string | null, raw: unknown): SqlFileDialect | null {
  const { sqlDialectRules, projectSqlDialect, globalSqlDialect } = validateSqlDialectSettings(raw);
  if (!root) return globalSqlDialect;
  const base = slashPath(root).replace(/\/+$/, "");
  const normalized = slashPath(path);
  if (!normalized.startsWith(`${base}/`)) return globalSqlDialect;

  const relative = normalized.slice(base.length + 1);
  const filename = relative.slice(relative.lastIndexOf("/") + 1);
  let pattern: SqlFileDialect | null = null;
  let directory: SqlDialectRule | null = null;
  for (const rule of sqlDialectRules) {
    const { kind, dialect } = rule;
    const match = slashPath(rule.match.trim()).replace(/^(?:\.\/)+|\/+$/g, "");
    if (!match || !dialect) continue;
    if (kind === "file" && relative === match) return dialect;
    if (kind === "pattern" && !pattern && wildcardMatch(match, filename)) pattern = dialect;
    if (kind === "directory" && relative.startsWith(`${match}/`) && match.length > (directory?.match.length ?? 0))
      directory = { ...rule, match };
  }
  return pattern ?? directory?.dialect ?? projectSqlDialect ?? globalSqlDialect;
}
