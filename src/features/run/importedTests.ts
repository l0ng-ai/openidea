/**
 * Run › Import Tests from File…: a saved test report (an export, or a CI job's JUnit XML)
 * opened as a tab of the Run tool window. Nothing ran, so it isn't a run session.
 */
import { registerActions } from "@/platform/actions";
import { choosePath } from "@/platform/choosePath";
import { call, commands } from "@/platform/ipc";
import { basename, useProject } from "@/platform/project";
import { notifications, toolWindowService } from "@/workbench/contributions";
import { openRunTab, type ImportedTestsTab } from "./stackTrace";
import type { ImportedTests } from "./testImport";

/** Imports the report at `path`, or the one the user picks; false when cancelled or unreadable. */
export async function importTests(path?: string): Promise<boolean> {
  const root = useProject.getState().project?.root;
  if (!root) return false;
  const file =
    path ??
    (await choosePath({
      directory: false,
      title: "Import Tests from File",
      defaultPath: root,
      filters: [{ name: "XML", extensions: ["xml"] }],
    }));
  if (!file) return false;
  const fail = (body: string) => {
    notifications().notify({
      group: "run",
      level: "error",
      title: "Cannot import test results",
      body,
      key: "run-test-import",
    });
    return false;
  };
  let imported: ImportedTests | null;
  try {
    const [text, { parseTestReport }] = await Promise.all([call(commands.fsReadText(file)), import("./testImport")]);
    imported = parseTestReport(text);
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
  // The project was closed or switched meanwhile.
  if (useProject.getState().project?.root !== root) return false;
  if (!imported) return fail("The file is not a JUnit XML report or exported test results.");
  if (imported.results.isEmpty) return fail("The report has no tests.");
  const { results, name, output } = imported;
  openRunTab((id): ImportedTestsTab => ({ kind: "tests", id, title: name || basename(file), results, output }));
  toolWindowService().show("run", true);
  return true;
}

export function activateTestImport(): () => void {
  return registerActions([
    {
      id: "run.importTestResults",
      title: "Import Tests from File…",
      description: "Show saved test results: exported XML or a JUnit XML report; argument: the file path",
      category: "Run",
      icon: "folder-open",
      when: "projectOpen",
      keywords: ["test", "results", "report", "junit", "xml", "ci"],
      run: ({ arg }) => importTests(typeof arg === "string" ? arg : undefined).then(() => undefined),
    },
  ]);
}
