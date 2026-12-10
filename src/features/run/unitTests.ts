/**
 * The Unit Tests tool window (.NET, as in Rider): the tests of the solution's test projects,
 * listed without running them and grouped project › namespace › class › test › case. Any node
 * runs, debugs or covers through the project's `dotnet-test` configuration, and the last result
 * of every .NET test run stays on its node.
 */
import { create } from "zustand";
import { executeAction } from "@/platform/actions";
import { call, commands, nextRequestId, type RequestId, type RunConfig } from "@/platform/ipc";
import { dirname, useProject } from "@/platform/project";
import { tx } from "@/platform/i18n";
import { TestResults, type TestNode, type TestStatus } from "./testing";
import { declarationLine } from "./navigate";
import { adoptTemporary, loadConfigs, runtime, useRun, type RunSession } from "./store";

export const UNIT_TESTS = "unitTests";

/** The window's selected node ids, which its actions (`unitTests.run`, …) act on. */
export const unitTestsSelection: { ids: string[] } = { ids: [] };

export interface UnitTestProject {
  name: string;
  /** The `project` parameter of its `dotnet-test` configuration (relative to the project root). */
  project: string;
  config: RunConfig;
  /** The test assembly; .NET test runs name their results by it. */
  targetPath: string;
  /** The build's errors when the project does not build. */
  error: string | null;
  discovering: boolean;
}

interface State {
  projects: UnitTestProject[];
  results: TestResults;
  version: number;
  discovering: boolean;
  /** Discovered once since the project opened: builds refresh the window from then on. */
  loaded: boolean;
  /** Why discovery could not start (no test projects is not an error). */
  error: string | null;
}

const initial = (): State => ({
  projects: [],
  results: new TestResults(),
  version: 0,
  discovering: false,
  loaded: false,
  error: null,
});
export const useUnitTests = create<State>(initial);

/** A test method node's project and `Class.Method` name (what a run's filter takes). */
const methods = new Map<string, { project: string; name: string }>();
/** Discovered tests per project, kept while other projects are discovered again. */
const discovered = new Map<
  string,
  { className: string; method: string; case: string | null; file: string | null; line: number | null }[]
>();
/** Statuses tests had before a run marked them running. */
const before = new Map<string, TestStatus | null>();
let requests: RequestId[] = [];
let generation = 0;

/** `Ns.Outer+Inner` → `["Ns", "Outer", "Inner"]`; no namespace level for the global namespace. */
export function classPath(className: string): string[] {
  const nested = className.indexOf("+");
  const outer = nested < 0 ? className : className.slice(0, nested);
  const dot = outer.lastIndexOf(".");
  const classes = className.slice(dot + 1).split("+");
  return dot < 0 ? classes : [outer.slice(0, dot), ...classes];
}

export function testPath(project: string, className: string, method: string, testCase?: string | null): string[] {
  return [project, ...classPath(className), method, ...(testCase && testCase !== method ? [testCase] : [])];
}

const SEP = "\u0000";
const methodId = (project: string, className: string, method: string) => testPath(project, className, method).join(SEP);

/**
 * Lists every test project's tests. A project whose test assembly is unchanged shows its last
 * listing (kept across restarts), and one a build rewrote is listed again without building;
 * `refresh` (Refresh Unit Tests) builds each project first.
 */
export async function discover(refresh = false): Promise<void> {
  stopDiscovery();
  const current = ++generation;
  if (!useRun.getState().loaded) await loadConfigs();
  if (current !== generation) return;
  const seen = new Set<string>();
  const configs = useRun
    .getState()
    .configs.filter((c) => {
      const project = c.params?.project ?? "";
      if (c.kind !== "dotnet-test" || !c.detected || !/\.(?:cs|fs|vb)proj$/i.test(project) || seen.has(project))
        return false;
      seen.add(project);
      return true;
    })
    .sort((a, b) => projectName(a).localeCompare(projectName(b)));
  const old = new Map(useUnitTests.getState().projects.map((p) => [p.project, p]));
  for (const key of discovered.keys()) if (!seen.has(key)) discovered.delete(key);
  useUnitTests.setState({
    loaded: true,
    discovering: configs.length > 0,
    error: null,
    projects: configs.map((config) => ({
      name: projectName(config),
      project: config.params!.project!,
      config,
      targetPath: old.get(config.params!.project!)?.targetPath ?? "",
      error: old.get(config.params!.project!)?.error ?? null,
      discovering: true,
    })),
  });
  rebuild();
  for (const config of configs) {
    const project = config.params!.project!;
    const request = nextRequestId();
    requests.push(request);
    let patch: Partial<UnitTestProject>;
    try {
      // oxlint-disable-next-line no-await-in-loop -- projects build one at a time: they share referenced projects' outputs
      const found = await call(
        commands.runDotnetDiscoverTests(project, config.params?.framework ?? "", refresh, request),
      );
      patch = { targetPath: found.targetPath, error: found.error ?? null };
      if (!found.error) discovered.set(project, found.tests);
    } catch (e) {
      if (current !== generation) return;
      patch = { error: String(e) };
    } finally {
      requests = requests.filter((r) => r !== request);
    }
    if (current !== generation) return;
    useUnitTests.setState((s) => ({
      projects: s.projects.map((p) => (p.project === project ? { ...p, ...patch, discovering: false } : p)),
    }));
    rebuild();
  }
  useUnitTests.setState({ discovering: false });
}

export function stopDiscovery() {
  generation++;
  for (const request of requests) void commands.cancelRequest(request).catch(() => {});
  requests = [];
  useUnitTests.setState((s) =>
    s.discovering ? { discovering: false, projects: s.projects.map((p) => ({ ...p, discovering: false })) } : {},
  );
}

export function resetUnitTests() {
  stopDiscovery();
  methods.clear();
  discovered.clear();
  before.clear();
  useUnitTests.setState(initial());
}

function projectName(config: RunConfig): string {
  const file = (config.params?.project ?? "").split(/[\\/]/).at(-1) ?? "";
  return file.replace(/\.(?:cs|fs|vb)proj$/i, "") || config.name;
}

/**
 * Builds the tree from the discovered tests and keeps what the previous tree knew about them:
 * results, output, and the parameterised cases runs reported.
 */
function rebuild() {
  const { projects, results: old } = useUnitTests.getState();
  const results = new TestResults();
  methods.clear();
  for (const p of projects) {
    results.node([p.name]);
    const tests = [...(discovered.get(p.project) ?? [])].sort(
      (a, b) =>
        a.className.localeCompare(b.className) ||
        a.method.localeCompare(b.method) ||
        (a.case ?? "").localeCompare(b.case ?? "", undefined, { numeric: true }),
    );
    for (const t of tests) {
      const node = results.node(testPath(p.name, t.className, t.method, t.case));
      if (t.file) node.location = { path: t.file, line: t.line ?? undefined, resolve: "path" };
      methods.set(methodId(p.name, t.className, t.method), { project: p.project, name: `${t.className}.${t.method}` });
    }
  }
  const carry = (n: TestNode) => {
    const parent = n.path.slice(0, -1).join(SEP);
    // A case a run reported stays under its test; anything else must have been discovered again.
    if (results.get(n.id) || (methods.has(parent) && results.get(parent))) {
      const next = results.node(n.path);
      next.own = n.own;
      next.durationMs = n.durationMs;
      next.output = n.output;
      next.failureLines = n.failureLines;
      next.omittedLines = n.omittedLines;
      next.location ??= n.location;
      n.children.forEach(carry);
    }
  };
  old.roots.forEach(carry);
  useUnitTests.setState((s) => ({ results, version: s.version + 1 }));
}

/** The tests under `ids`, per project: `null` runs the whole project. */
export function selection(ids: readonly string[]): Map<UnitTestProject, string[] | null> {
  const { projects, results } = useUnitTests.getState();
  const out = new Map<UnitTestProject, string[] | null>();
  for (const id of ids) {
    const node = results.get(id);
    const project = node && projects.find((p) => p.name === node.path[0]);
    if (!node || !project || out.get(project) === null) continue;
    if (node.path.length === 1) {
      out.set(project, null);
      continue;
    }
    const names = new Set(out.get(project) ?? []);
    const visit = (n: TestNode) => {
      const method = methods.get(n.id);
      if (method) names.add(method.name);
      else n.children.forEach(visit);
    };
    // A case reruns its test, as in the Run window.
    let at: TestNode | undefined = node;
    while (at && !methods.has(at.id) && at.path.length > 1 && !at.children.length)
      at = results.get(at.path.slice(0, -1).join(SEP));
    visit(at && methods.has(at.id) ? at : node);
    if (names.size) out.set(project, [...names]);
  }
  return out;
}

export type UnitTestMode = "run" | "debug" | "coverage";

/** Runs, debugs or covers the tests under `ids` (all tests without any): one run per project. */
export async function runUnitTests(ids: readonly string[], mode: UnitTestMode): Promise<void> {
  const { projects, results } = useUnitTests.getState();
  const chosen = ids.length ? selection(ids) : new Map(projects.map((p) => [p, null] as const));
  for (const [project, names] of chosen) {
    const count = names?.length ?? 0;
    const name = names === null ? project.name : count === 1 ? names[0]!.split(".").at(-1)! : tx`${count} tests`;
    const config = adoptTemporary({
      ...project.config,
      id: names === null ? project.config.id : `unitTests:${project.project}:${names.join("|")}`,
      name: names === null ? project.config.name : `${project.name}: ${name}`,
      params: { ...project.config.params, ...(names === null ? {} : { testMethods: JSON.stringify(names) }) },
    });
    markRunning(results, project, names);
    useUnitTests.setState((s) => ({ version: s.version + 1 }));
    // oxlint-disable-next-line no-await-in-loop -- projects launch in order, as derived test runs do
    if (mode === "debug") await executeAction("run.debugConfig", config);
    // oxlint-disable-next-line no-await-in-loop -- see above
    else if (mode === "coverage") await executeAction("run.withExecutor", { executor: "coverage", config });
    // oxlint-disable-next-line no-await-in-loop -- see above
    else await executeAction("run.runConfig", config);
  }
}

function markRunning(results: TestResults, project: UnitTestProject, names: string[] | null) {
  const wanted = names && new Set(names);
  for (const [id, method] of methods) {
    if (method.project !== project.project || (wanted && !wanted.has(method.name))) continue;
    const node = results.get(id);
    if (!node) continue;
    const leaves = node.children.length ? node.children : [node];
    for (const leaf of leaves) {
      if (!before.has(leaf.id)) before.set(leaf.id, leaf.own);
      leaf.own = "running";
    }
  }
}

/** Puts a finished .NET test run's results on the nodes of its tests. */
export function applyRun(session: Pick<RunSession, "config">, tests: TestResults) {
  const { projects, results } = useUnitTests.getState();
  if (!projects.length) return;
  const norm = (path: string) => path.replace(/\\/g, "/");
  const ofSession = projects.find((p) => p.project === session.config.params?.project);
  const leaves: TestNode[] = [];
  const visit = (n: TestNode) => (n.children.length ? n.children.forEach(visit) : leaves.push(n));
  tests.roots.forEach(visit);
  for (const leaf of leaves) {
    const [assembly, className, method, testCase] = leaf.path;
    if (!assembly || !className || !method || !leaf.own) continue;
    const project =
      projects.find((p) => p.targetPath && norm(p.targetPath) === norm(assembly)) ??
      projects.find((p) => p.targetPath && norm(p.targetPath).split("/").at(-1) === norm(assembly).split("/").at(-1)) ??
      ofSession;
    if (!project) continue;
    const node = results.node(testPath(project.name, className, method, testCase));
    const methodNode = results.get(methodId(project.name, className, method));
    if (methodNode && !methods.has(methodNode.id))
      methods.set(methodNode.id, { project: project.project, name: `${className}.${method}` });
    // A test that now reports cases was a single node before.
    if (methodNode && methodNode !== node && methodNode.own === "running")
      methodNode.own = before.get(methodNode.id) ?? null;
    node.own = leaf.own === "running" ? (before.get(node.id) ?? null) : leaf.own;
    node.durationMs = leaf.durationMs;
    node.output = [...leaf.output];
    node.failureLines = leaf.failureLines;
    node.omittedLines = leaf.omittedLines;
    if (leaf.location) node.location = leaf.location;
    before.delete(node.id);
  }
  // Tests the run left out (it failed to build, or was stopped) get their earlier status back.
  for (const p of ofSession ? [ofSession] : projects) {
    for (const [id, status] of before) {
      const node = results.get(id);
      if (node?.path[0] === p.name && node.own === "running") {
        node.own = status;
        before.delete(id);
      }
    }
  }
  useUnitTests.setState((s) => ({ version: s.version + 1 }));
}

/** Watches the Run window's sessions: each finished .NET test run updates the tree. */
export function watchTestRuns(): () => void {
  const done = new Set<string>();
  return useRun.subscribe((s) => {
    for (const session of s.sessions) {
      if (session.config.kind !== "dotnet-test" || session.status !== "finished" || done.has(session.id)) continue;
      done.add(session.id);
      // A run without a test report (an MTP project without its TRX extension) reports nothing.
      applyRun(session, runtime(session.id)?.tests ?? new TestResults());
    }
  });
}

/** The file and line of a test or class; VSTest discovery reports none, so its sources are searched. */
export async function locate(node: TestNode): Promise<{ path: string; line?: number } | null> {
  if (node.location) return { path: node.location.path, line: node.location.line };
  const { projects } = useUnitTests.getState();
  const project = projects.find((p) => p.name === node.path[0]);
  const root = useProject.getState().project?.root;
  if (!project || !root || node.path.length < 3) return null;
  const method = methods.get(node.id) ?? methods.get(node.path.slice(0, -1).join(SEP));
  // A class: its path below the project is `[namespace?, ...classes]`.
  const className = method ? method.name.slice(0, method.name.lastIndexOf(".")) : classNameOf(node);
  if (!className) return null;
  const target = method ? [className, method.name.slice(className.length + 1)] : [className];
  const dirs = [dirname(`${root}/${project.project}`)];
  while (dirs.length) {
    const dir = dirs.shift()!;
    // oxlint-disable-next-line no-await-in-loop -- the search stops at the first file declaring the test
    for (const entry of await call(commands.fsReadDir(dir)).catch(() => [])) {
      if (entry.kind === "dir") {
        if (!entry.excluded && !/^(?:\.|bin$|obj$)/.test(entry.name)) dirs.push(entry.path);
      } else if (/\.cs$/i.test(entry.name)) {
        // oxlint-disable-next-line no-await-in-loop -- see above
        const line = await declarationLine(entry.path, target);
        if (line !== undefined) return { path: entry.path, line };
      }
    }
  }
  return null;
}

/** A class node's fully qualified name, from the namespace and class nodes above it. */
function classNameOf(node: TestNode): string | null {
  const { results } = useUnitTests.getState();
  // The class's tests know their class name: take one and cut it at this node's depth.
  const first = (n: TestNode): string | null => {
    const method = methods.get(n.id);
    if (method) return method.name.slice(0, method.name.lastIndexOf("."));
    for (const c of n.children) {
      const found = first(c);
      if (found) return found;
    }
    return null;
  };
  const inner = first(node);
  if (!inner) return null;
  const parts = classPath(inner);
  const depth = node.path.length - 1;
  if (depth > parts.length) return null;
  const hasNamespace = parts.length > inner.split("+").length;
  const classes = parts.slice(hasNamespace ? 1 : 0, depth);
  if (!classes.length || !results.get(node.id)) return null;
  return `${hasNamespace ? `${parts[0]}.` : ""}${classes.join("+")}`;
}
