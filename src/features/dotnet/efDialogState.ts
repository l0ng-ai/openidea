/**
 * State for the EF Core migration dialog: opens instantly with project info
 * and the last-used DbContext. DbContexts are only discovered on demand via
 * a Refresh button, since `dotnet ef dbcontext list` requires a full build.
 */
import { create } from "zustand";
import { dotnet, type DotnetProject } from "@/platform/dotnet";
import { dirname, useProject } from "@/platform/project";
import { startupProjects, efData, efToolProblem, type EfCommand } from "./ef";
import { contextTarget, ensureDotnetModel, useDotnet } from "./store";
import { isDotnetProjectPath } from "./target";
import { notifications } from "@/workbench/contributions";
import { tx } from "@/platform/i18n";
import { pickItems } from "@/workbench/inputDialogs";

export interface EfDialogRequest {
  command: EfCommand;
  project: string;
  projects: DotnetProject[];
  startupProjects: string[];
  contexts: Array<{ fullName: string; safeName: string }>;
  frameworks: string[];
  configurations: string[];
  loadingContexts: boolean;
}

export interface EfSettings {
  migrationName: string;
  startup: string;
  context: string;
  framework: string;
  outputDir: string;
  configuration: string;
  noBuild: boolean;
  additionalArgs: string;
}

const STORAGE_KEY = "openidea.ef.settings";

function loadSaved(projectRoot: string): Partial<EfSettings> {
  try {
    const raw = localStorage.getItem(`${STORAGE_KEY}:${projectRoot}`);
    return raw ? (JSON.parse(raw) as Partial<EfSettings>) : {};
  } catch {
    return {};
  }
}

function savePersisted(projectRoot: string, s: EfSettings) {
  try {
    const { startup, context, framework, outputDir, configuration, noBuild, additionalArgs } = s;
    localStorage.setItem(
      `${STORAGE_KEY}:${projectRoot}`,
      JSON.stringify({ startup, context, framework, outputDir, configuration, noBuild, additionalArgs }),
    );
  } catch {
    /* storage unavailable */
  }
}

export const useEfDialog = create<{ request: EfDialogRequest | null; settings: EfSettings | null }>(() => ({
  request: null,
  settings: null,
}));

export function closeEfDialog() {
  useEfDialog.setState({ request: null, settings: null });
}

export function updateEfSettings(patch: Partial<EfSettings>) {
  useEfDialog.setState((s) => ({ settings: s.settings ? { ...s.settings, ...patch } : null }));
}

/** Persists the current settings and closes the dialog. Returns the settings for execution. */
export function confirmEfDialog(): { request: EfDialogRequest; settings: EfSettings } | null {
  const { request, settings } = useEfDialog.getState();
  if (!request || !settings) return null;
  const root = useProject.getState().project?.root;
  if (root) savePersisted(root, settings);
  closeEfDialog();
  return { request, settings };
}

const fail = (title: string, error: unknown) =>
  notifications().notify({ level: "error", title, body: String(error).trim(), group: "tools" });

/** Opens the dialog instantly with project info and last-used settings. */
export async function openEfDialog(command: EfCommand, arg?: unknown): Promise<void> {
  const root = useProject.getState().project?.root;
  const target = await contextTarget(arg);
  let project: string | null = null;
  if (target && isDotnetProjectPath(target)) {
    project = target;
  } else {
    await ensureDotnetModel();
    const paths = useDotnet.getState().model.projects.map((p) => p.path);
    if (paths.length === 1) {
      project = paths[0]!;
    } else if (paths.length > 1) {
      const items = paths.map((p) => ({ key: p, label: p.split("/").pop()! }));
      const picked = await pickItems({ title: tx("Select Project"), items, multiple: false, verbatim: true });
      project = picked?.[0] ?? null;
    }
  }
  if (!project) return;

  const cwd = dirname(project);

  // Check tool availability (fast — just runs `dotnet ef --version`).
  try {
    await dotnet(["ef", "--version"], cwd);
  } catch (e) {
    const problem = efToolProblem(String(e));
    if (problem) {
      const cmd = problem === "restore" ? "dotnet tool restore" : "dotnet tool install --global dotnet-ef";
      notifications().notify({
        level: "warning",
        title: problem === "restore" ? tx("dotnet-ef is not restored") : tx("dotnet-ef is not installed"),
        body: tx`Run ${cmd} to use EF Core migrations.`,
        group: "tools",
      });
    } else {
      fail(tx("Could not run dotnet ef"), e);
    }
    return;
  }

  await ensureDotnetModel();
  const { projects } = useDotnet.getState().model;
  const candidates = startupProjects(project, projects);
  const frameworksOf = (path: string) => projects.find((p) => p.path === path)?.frameworks ?? [];
  const defaultStartup = candidates[0] ?? project;
  const saved = root ? loadSaved(root) : {};
  // Use the saved startup if it's still a valid candidate; derive frameworks from it.
  const resolvedStartup = saved.startup && candidates.includes(saved.startup) ? saved.startup : defaultStartup;
  const frameworks = frameworksOf(resolvedStartup);
  const projectData = projects.find((p) => p.path === project);

  const request: EfDialogRequest = {
    command,
    project,
    projects,
    startupProjects: candidates.length > 0 ? candidates : [project],
    contexts: [],
    frameworks,
    configurations: projectData?.configurations ?? ["Debug", "Release"],
    loadingContexts: false,
  };

  const settings: EfSettings = {
    migrationName: "",
    startup: resolvedStartup,
    context: saved.context ?? "",
    framework: saved.framework && frameworks.includes(saved.framework) ? saved.framework : (frameworks[0] ?? ""),
    outputDir: saved.outputDir ?? "",
    configuration: saved.configuration ?? "",
    noBuild: saved.noBuild ?? false,
    additionalArgs: saved.additionalArgs ?? "",
  };

  useEfDialog.setState({ request, settings });
}

/** Updates frameworks when the startup project changes. */
export function changeStartup(startup: string) {
  const { request, settings } = useEfDialog.getState();
  if (!request || !settings) return;
  const frameworks = request.projects.find((p) => p.path === startup)?.frameworks ?? [];
  const framework =
    settings.framework && frameworks.includes(settings.framework) ? settings.framework : (frameworks[0] ?? "");
  useEfDialog.setState({
    request: { ...request, frameworks, contexts: [], loadingContexts: false },
    settings: { ...settings, startup, framework, context: "" },
  });
}

/** Discovers DbContexts by building the project. Called on demand from the dialog's Refresh button. */
export async function refreshDbContexts(): Promise<void> {
  const { request, settings } = useEfDialog.getState();
  if (!request || !settings) return;

  const { project } = request;
  const cwd = dirname(project);
  const { startup, framework } = settings;

  useEfDialog.setState({ request: { ...request, loadingContexts: true } });

  try {
    await dotnet(["restore", startup], cwd);
    const output = await dotnet(
      [
        "ef",
        "dbcontext",
        "list",
        "--project",
        project,
        "--startup-project",
        startup,
        ...(framework ? ["--framework", framework] : []),
        "--json",
        "--prefix-output",
      ],
      cwd,
    );
    const contexts: Array<{ fullName: string; safeName: string }> = efData(output);
    const current = useEfDialog.getState();
    if (current.request?.project === project) {
      const autoSelect =
        !current.settings?.context && contexts[0] ? contexts[0].fullName : (current.settings?.context ?? "");
      useEfDialog.setState({
        request: { ...current.request, contexts, loadingContexts: false },
        settings: current.settings ? { ...current.settings, context: autoSelect } : null,
      });
    }
  } catch (e) {
    const current = useEfDialog.getState();
    if (current.request?.project === project) {
      useEfDialog.setState({ request: { ...current.request, loadingContexts: false } });
    }
    fail(tx("Could not discover DbContexts"), e);
  }
}
