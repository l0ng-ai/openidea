import type { DataSource } from "@/bindings";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { isRemoteWindow } from "@/platform/remote";
import { notifications } from "@/workbench/contributions";
import { parseJetbrainsDataSources } from "./jetbrainsDataSources";
import { projectRequest } from "./requests";
import { loadSources } from "./store";

const IGNORED_KEY = "openidea.database.ideaDataSources.ignored";

function ignoredByRoot(): Record<string, string[]> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(IGNORED_KEY) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, string[]>) : {};
  } catch {
    return {};
  }
}

function ignore(root: string, ids: string[]): void {
  const all = ignoredByRoot();
  all[root] = [...new Set([...(all[root] ?? []), ...ids])];
  localStorage.setItem(IGNORED_KEY, JSON.stringify(all));
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await call(commands.fsReadText(path));
  } catch {
    return undefined;
  }
}

/**
 * The data sources of the project's `.idea/dataSources.xml` (user names from `dataSources.local.xml`)
 * that the project doesn't list yet and that weren't ignored for it, as project data sources.
 */
export async function newIdeaDataSources(root: string, home?: string): Promise<DataSource[]> {
  const dir = `${root.replace(/[/\\]+$/, "")}/.idea`;
  const xml = await readText(`${dir}/dataSources.xml`);
  if (!xml) return [];
  const [localXml, existing] = await Promise.all([
    readText(`${dir}/dataSources.local.xml`),
    call(commands.dbSources()),
  ]);
  const known = new Set([...existing.map((s) => s.id ?? ""), ...(ignoredByRoot()[root] ?? [])]);
  return parseJetbrainsDataSources(xml, localXml, home, root).sources.filter((s) => s.id && !known.has(s.id));
}

async function importSources(sources: DataSource[]): Promise<void> {
  const current = projectRequest();
  const existing = await call(commands.dbSources());
  if (!current()) return;
  const ids = new Set(existing.map((s) => s.id ?? ""));
  await call(commands.dbSaveSources([...existing, ...sources.filter((s) => !ids.has(s.id ?? ""))]));
  if (current()) await loadSources();
}

async function offer(root: string): Promise<void> {
  const current = projectRequest();
  const home = isRemoteWindow()
    ? undefined
    : await import("@tauri-apps/api/path").then((paths) => paths.homeDir()).catch(() => undefined);
  const sources = await newIdeaDataSources(root, home);
  if (!sources.length || !current()) return;
  const names = sources.map((s) => s.name).join(", ");
  const key = `db-idea-sources-${root}`;
  notifications().notify({
    level: "info",
    icon: "database",
    title: tx("Project data sources found"),
    body: tx`.idea/dataSources.xml lists data sources this project doesn't have: ${names}`,
    key,
    sticky: true,
    system: false,
    suppressGroupAction: false,
    actions: [
      {
        label: tx("Import"),
        run: () =>
          void importSources(sources).catch((e: unknown) =>
            notifications().notify({
              level: "error",
              title: tx("Cannot import data sources"),
              body: e instanceof Error ? e.message : String(e),
              key,
            }),
          ),
      },
      {
        label: tx("Ignore"),
        run: () =>
          ignore(
            root,
            sources.map((s) => s.id!),
          ),
      },
    ],
  });
}

/** Offers to import a project's JetBrains data sources once each time a trusted project opens. */
export function offerProjectDataSources(): () => void {
  let offered: string | undefined;
  const check = () => {
    const { project, lightEdit } = useProject.getState();
    const root = project?.trusted && !lightEdit ? project.root : undefined;
    if (root === offered || !root) {
      if (project?.root !== offered) offered = undefined;
      return;
    }
    offered = root;
    void offer(root).catch((e: unknown) => console.warn("database: reading .idea/dataSources.xml failed", e));
  };
  check();
  return useProject.subscribe((state, previous) => {
    if (state.project?.root !== previous.project?.root || state.project?.trusted !== previous.project?.trusted) check();
  });
}
