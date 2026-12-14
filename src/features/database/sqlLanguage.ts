import { dirname, useProject } from "@/platform/project";
import type { SqlFileDialect } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { sqlFileDialectOf } from "@/platform/sqlDialectSettings";
import { useProjectViewRoots } from "@/workbench/contributions";

/** The language id of SQL files and consoles. */
export const SQL_LANGUAGE = "sql";
export const DB_CONSOLES_ROOT = "db-consoles";

/** Database Consoles live under this directory even when they are backed by a saved file. */
export const MANAGED_CONSOLE_PATH = /(?:^|[\\/])consoles[\\/]db[\\/]([^\\/]+)[\\/](console(?:_\d+)?)\.sql$/i;

export function configuredSqlFileDialect(path: string): SqlFileDialect | null {
  const root = useProjectViewRoots.getState().roots.get(DB_CONSOLES_ROOT)?.path;
  if (root && MANAGED_CONSOLE_PATH.test(path) && dirname(dirname(ipcPath(path))) === ipcPath(root)) return null;
  const { project, settings } = useProject.getState();
  return sqlFileDialectOf(path, project?.root ?? null, settings?.database);
}
