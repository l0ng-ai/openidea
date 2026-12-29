import { dirname, useProject } from "@/platform/project";
import { registerSolutionScopeProvider, type ActiveSolutionScope } from "@/platform/scopedFix";
import { maybeEditorService, projectViewSelection } from "@/workbench/contributions";
import { useDotnet } from "./store";
import { contextDotnetTarget, isDotnetProjectPath, isDotnetSolutionPath } from "./target";

/**
 * The active .NET solution for the Solution fix scope: a selected `.sln`/`.slnx`,
 * the solution containing the active editor's project, or the only solution in
 * the workspace. Several possible solutions without a selection yield `null`.
 */
export function activeDotnetSolutionScope(): ActiveSolutionScope | null {
  const { model } = useDotnet.getState();
  const projects = model.projects.map((project) => ({ path: project.path }));
  const solutions = model.solutions.map((solution) => ({
    path: solution.path,
    projects: solution.projects,
  }));
  const selected = projectViewSelection();
  const editorFile = maybeEditorService()?.activePath() ?? null;
  const target = contextDotnetTarget({ selected, editorFile, model: { projects, solutions } });

  let solution = target && isDotnetSolutionPath(target) ? solutions.find((s) => s.path === target) : undefined;
  if (!solution && target && isDotnetProjectPath(target)) {
    const containing = solutions.filter((s) => s.projects.some((project) => project === target));
    if (containing.length === 1) solution = containing[0];
  } else if (!solution && !target && solutions.length === 1) {
    solution = solutions[0];
  }
  if (solution) {
    const roots = [...new Set(solution.projects.map((project) => dirname(project)))];
    if (roots.length) return { path: solution.path, roots };
  }

  const unity = useProject.getState().project?.unity;
  if (unity) {
    const picked = selected.find((path) => isDotnetSolutionPath(path));
    const only = unity.solutions.length === 1 ? unity.solutions[0]! : null;
    const solutionPath = picked ?? (only ? `${useProject.getState().project!.root}/${only}` : null);
    const roots = [
      ...new Set(unity.projects.map((project) => dirname(`${useProject.getState().project!.root}/${project}`))),
    ];
    if (solutionPath && roots.length) return { path: solutionPath, roots };
  }
  return null;
}

export function registerDotnetSolutionScope(): () => void {
  return registerSolutionScopeProvider(activeDotnetSolutionScope);
}
