/**
 * Run › Import Tests from File…: saved test reports (an export, or a CI job's JUnit XML files)
 * opened as a tab of the Run tool window. Nothing ran, so it isn't a run session.
 */
import { registerActions } from "@/platform/actions";
import { choosePaths } from "@/platform/choosePath";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { basename, dirname, useProject } from "@/platform/project";
import { notifications, toolWindowService } from "@/workbench/contributions";
import { openRunTab, type ImportedTestsTab } from "./stackTrace";

const MAX_NAMED_FILES = 6;

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Imports the report at `path`, or those the user picks; false when cancelled or none is readable.
 * `title` names the tab of an exported run instead of the run's name.
 */
export async function importTests(path?: string, title?: string): Promise<boolean> {
  const root = useProject.getState().project?.root;
  if (!root) return false;
  const files = path
    ? [path]
    : await choosePaths({
        directory: false,
        title: "Import Tests from File",
        defaultPath: root,
        filters: [{ name: "XML", extensions: ["xml"] }],
      });
  if (!files.length) return false;
  files.sort();
  const notify = (level: "warning" | "error", title: string, body: string) =>
    notifications().notify({ group: "run", level, title, body, key: "run-test-import" });
  let parser: typeof import("./testImport");
  try {
    parser = await import("./testImport");
  } catch (e) {
    notify("error", "Cannot import test results", messageOf(e));
    return false;
  }
  const texts = await Promise.allSettled(files.map((file) => call(commands.fsReadText(file))));
  // The project was closed or switched meanwhile.
  if (useProject.getState().project?.root !== root) return false;
  const junit = parser.junitTree();
  const junitFiles: string[] = [];
  const tabs: Omit<ImportedTestsTab, "kind" | "id">[] = [];
  const failures: { file: string; reason: string }[] = [];
  files.forEach((file, i) => {
    try {
      const text = texts[i]!;
      if (text.status === "rejected") throw text.reason;
      const imported = parser.parseTestReport(text.value, junit);
      if (!imported) throw new Error(tx("The file is not a JUnit XML report or exported test results."));
      if (imported === junit) junitFiles.push(file);
      else if (imported.results.isEmpty) throw new Error(tx("The report has no tests."));
      else
        tabs.push({
          title: title || imported.name || basename(file),
          results: imported.results,
          output: imported.output,
        });
    } catch (e) {
      failures.push({ file, reason: messageOf(e) });
    }
  });
  const [first] = junitFiles;
  if (first !== undefined && !junit.results.isEmpty) {
    // Reports of a build are named after its classes, their folder after the build's task.
    const title = (junitFiles.length > 1 && basename(dirname(first))) || basename(first);
    tabs.push({ title, results: junit.results, output: junit.output });
  } else if (!tabs.length) {
    for (const file of junitFiles) failures.push({ file, reason: tx("The report has no tests.") });
  }
  if (failures.length) {
    const lines = failures.slice(0, MAX_NAMED_FILES).map(({ file, reason }) => `${basename(file)}: ${reason}`);
    if (failures.length > lines.length) lines.push("…");
    const body = files.length === 1 ? failures[0]!.reason : lines.join("\n");
    if (tabs.length) notify("warning", "Some files were not imported", body);
    else notify("error", "Cannot import test results", body);
  }
  if (!tabs.length) return false;
  for (const tab of tabs) openRunTab((id): ImportedTestsTab => ({ kind: "tests", id, ...tab }));
  toolWindowService().show("run", true);
  return true;
}

export function activateTestImport(): () => void {
  return registerActions([
    {
      id: "run.importTestResults",
      title: "Import Tests from File…",
      description: "Show saved test results: exported XML or JUnit XML reports; argument: the path of one file",
      category: "Run",
      icon: "folder-open",
      when: "projectOpen",
      keywords: ["test", "results", "report", "junit", "xml", "ci"],
      run: ({ arg }) => importTests(typeof arg === "string" ? arg : undefined).then(() => undefined),
    },
    {
      id: "run.testHistory",
      title: "Test History",
      description: "Open the results of one of the last test runs",
      category: "Run",
      icon: "history",
      when: "projectOpen",
      keywords: ["test", "results", "previous", "recent", "runs"],
      run: () => import("./testHistory").then((m) => m.showTestHistory()),
    },
  ]);
}
