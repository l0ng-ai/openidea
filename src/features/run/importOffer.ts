/**
 * Opening a project that has JetBrains run configurations (`.run`, `.idea`) offers to import
 * them: a notification with an Import button, never an import on its own.
 */
import { call, commands, type RunImportSource } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { openImport } from "./importConfigs";

const OFFERED_KEY = "openidea.run.jetbrainsImportOffered";

/** Projects the offer was shown for: once per project, like IDEA's import suggestions. */
function offered(): string[] {
  try {
    const list: unknown = JSON.parse(globalThis.localStorage?.getItem(OFFERED_KEY) ?? "[]");
    return Array.isArray(list) ? list.filter((r): r is string => typeof r === "string") : [];
  } catch {
    return [];
  }
}

function markOffered(root: string) {
  try {
    globalThis.localStorage?.setItem(
      OFFERED_KEY,
      JSON.stringify([...offered().filter((r) => r !== root), root].slice(-200)),
    );
  } catch {
    // Storage full or unavailable: the offer may show again next time.
  }
}

export async function offerJetbrainsImport(root: string): Promise<void> {
  if (offered().includes(root)) return;
  let sources: RunImportSource[];
  try {
    sources = await call(commands.runImportSources());
  } catch {
    return;
  }
  if (!sources.includes("jetbrains") || useProject.getState().project?.root !== root) return;
  markOffered(root);
  notifications().notify({
    group: "tools",
    level: "info",
    title: "JetBrains run configurations found",
    body: "This project has run configurations from IntelliJ IDEA (.run, .idea). Import them to run them here.",
    key: `run-import-offer:${root}`,
    sticky: true,
    actions: [{ label: "Import…", run: () => void openImport("jetbrains") }],
  });
}

/** Offers the import for the open project, and again for each project opened later. */
export function watchJetbrainsImportOffer(): () => void {
  const check = (project: ReturnType<typeof useProject.getState>["project"]) => {
    if (project?.trusted) void offerJetbrainsImport(project.root);
  };
  check(useProject.getState().project);
  return useProject.subscribe((s, prev) => {
    if (s.project?.root !== prev.project?.root || s.project?.trusted !== prev.project?.trusted) check(s.project);
  });
}
