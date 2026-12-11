import { useProject } from "@/platform/project";
import type { SqlFileDialect } from "@/platform/ipc";
import { sqlFileDialectOf } from "@/platform/sqlDialectSettings";

/** The language id of SQL files and consoles. */
export const SQL_LANGUAGE = "sql";

/** Database Consoles live under this directory even when they are backed by a saved file. */
export const MANAGED_CONSOLE_PATH = /(?:^|[\\/])consoles[\\/]db[\\/]([^\\/]+)[\\/](console(?:_\d+)?)\.sql$/i;

export function configuredSqlFileDialect(path: string): SqlFileDialect | null {
  if (MANAGED_CONSOLE_PATH.test(path)) return null;
  const { project, settings } = useProject.getState();
  return sqlFileDialectOf(path, project?.root ?? null, settings?.database);
}
