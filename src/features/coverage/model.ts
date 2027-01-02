/** Coverage data as the views need it: which configurations can run with coverage, the directory tree, percentages. */
import type { CoverageSuite, FileCoverage, RunConfig } from "@/platform/ipc";
import { isJvmApplication } from "@/platform/javaLaunch";

/** File name of a command without a Windows executable extension. */
export function programName(command: string): string {
  const name = command.split(/[/\\]/).pop() ?? command;
  return name.replace(/\.(exe|cmd|bat)$/i, "");
}

const runsJvmTests = (args: readonly string[]) =>
  args.some((a) => {
    const task = a.split(":").pop() ?? a;
    return ["test", "verify", "check", "integrationTest"].includes(task) || a.startsWith("-Dtest=") || a === "--tests";
  });

/** An Application, Spring Boot or JAR Application configuration: its coverage is planned once it is built. */
export function coversJavaApplication(config: Pick<RunConfig, "kind" | "isTest" | "args">): boolean {
  return (isJvmApplication(config) || config.kind === "jar-application") && !config.isTest;
}

/**
 * Whether a coverage runner is known for `config` (cheap; the backend decides for real):
 * cargo test / run / nextest, go test / run, Go Build that runs the program, Maven / Gradle tests, package.json test scripts,
 * Node.js programs, Deno tests, programs and tasks, PHPUnit and Pest, Python and Ruby (scripts, rspec, test rake tasks).
 */
export function coverageSupports(config: Pick<RunConfig, "command" | "args" | "kind" | "isTest" | "params">): boolean {
  if (coversJavaApplication(config)) return true;
  if (config.kind === "xcode-test") return true;
  const program = programName(config.command);
  const args = config.args;
  if (config.kind === "phpunit") {
    const runner = /(^|[/\\])php(\.exe)?$/.test(config.command) ? args[0] : config.command;
    if (runner && /(^|[/\\])(phpunit|pest)(\.phar|\.bat)?$/.test(runner)) return true;
  }
  switch (program) {
    case "cargo": {
      const sub = args.find((a) => !a.startsWith("+"));
      return sub === "test" || sub === "run" || sub === "nextest";
    }
    case "go":
      return (
        args[0] === "test" ||
        args[0] === "run" ||
        (args[0] === "build" && config.params?.goKind === "build" && config.params.runAfterBuild === "true")
      );
    case "dotnet":
      return config.kind === "dotnet-test" || args[0] === "test";
    case "mvn":
    case "mvnw":
    case "gradle":
    case "gradlew":
      return runsJvmTests(args);
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun":
      return config.isTest;
    case "node":
    case "npx":
    case "tsx":
    case "ts-node":
      return true;
    case "deno":
      return ["test", "run", "task"].includes(args[0] ?? "");
    case "ruby":
    case "rspec":
      return true;
    case "bundle":
    case "rake":
    case "rails":
      return config.isTest;
  }
  return (
    config.kind === "python" ||
    config.kind === "django" ||
    config.kind === "pytest" ||
    /^(python[\d.]*|py|pytest|py\.test)$/.test(program) ||
    ((program === "uv" || program === "poetry") && args[0] === "run")
  );
}

/** Percentage (0–100), or null when there is nothing to cover. */
export function percent(covered: number, total: number): number | null {
  // Multiply first: (29 / 100) * 100 is 28.999999999999996, which floors to 28.
  return total > 0 ? (covered * 100) / total : null;
}

/** IDEA style: `85% (17/20)`, whole percent unless below 1. */
export function formatPercent(covered: number, total: number): string {
  const p = percent(covered, total);
  if (p === null) return "n/a";
  const shown = p > 0 && p < 1 ? "<1" : String(Math.floor(p));
  return `${shown}% (${covered}/${total})`;
}

export interface CoverageNode {
  /** Absolute path (directories too). */
  path: string;
  name: string;
  dir: boolean;
  children: CoverageNode[];
  linesTotal: number;
  linesCovered: number;
  branchesTotal: number;
  branchesCovered: number;
}

const join = (a: string, b: string) => (a ? `${a.replace(/\/$/, "")}/${b}` : b);

/**
 * The files of `suite` as a directory tree relative to `root` (files elsewhere
 * under their absolute directories); single-child directory chains are compacted
 * (`src/main/java/com/x`) and every directory sums its files. `hideFullyCovered` (IDEA's Hide Fully Covered
 * Classes) leaves out files whose lines and branches are all covered or that have nothing to cover, `onlyFiles`
 * (IDEA's Show Only Modified) the files not in it, and both the directories left empty; directories still sum
 * all their files.
 */
export function coverageTree(
  suite: CoverageSuite,
  root: string,
  compactDirs = true,
  hideFullyCovered = false,
  onlyFiles: ReadonlySet<string> | null = null,
): CoverageNode[] {
  const top: CoverageNode = {
    path: root,
    name: "",
    dir: true,
    children: [],
    linesTotal: 0,
    linesCovered: 0,
    branchesTotal: 0,
    branchesCovered: 0,
  };
  const prefix = root.replace(/\/$/, "") + "/";
  for (const f of suite.files) {
    const inside = f.path.startsWith(prefix);
    const rel = inside ? f.path.slice(prefix.length) : f.path.replace(/^\//, "");
    const parts = rel.split("/");
    let node = top;
    let base = inside ? root : "";
    for (const part of parts.slice(0, -1)) {
      base = inside || base ? join(base, part) : `/${part}`;
      let child = node.children.find((c) => c.dir && c.name === part);
      if (!child) {
        child = {
          path: base,
          name: part,
          dir: true,
          children: [],
          linesTotal: 0,
          linesCovered: 0,
          branchesTotal: 0,
          branchesCovered: 0,
        };
        node.children.push(child);
      }
      node = child;
    }
    node.children.push({
      path: f.path,
      name: parts[parts.length - 1]!,
      dir: false,
      children: [],
      linesTotal: f.linesTotal,
      linesCovered: f.linesCovered,
      branchesTotal: f.branchesTotal,
      branchesCovered: f.branchesCovered,
    });
  }
  const sum = (n: CoverageNode) => {
    if (!n.dir) return;
    n.children.forEach(sum);
    n.linesTotal = n.children.reduce((a, c) => a + c.linesTotal, 0);
    n.linesCovered = n.children.reduce((a, c) => a + c.linesCovered, 0);
    n.branchesTotal = n.children.reduce((a, c) => a + c.branchesTotal, 0);
    n.branchesCovered = n.children.reduce((a, c) => a + c.branchesCovered, 0);
  };
  const compact = (n: CoverageNode): CoverageNode => {
    let cur = n;
    while (cur.dir && cur.children.length === 1 && cur.children[0]!.dir) {
      const only = cur.children[0]!;
      cur = { ...only, name: `${cur.name}/${only.name}` };
    }
    return { ...cur, children: cur.children.map(compact) };
  };
  const keep = (n: CoverageNode) =>
    (!hideFullyCovered || n.linesCovered < n.linesTotal || n.branchesCovered < n.branchesTotal) &&
    (!onlyFiles || onlyFiles.has(n.path));
  const filter = (nodes: CoverageNode[]): CoverageNode[] =>
    nodes.flatMap((n) => {
      if (!n.dir) return keep(n) ? [n] : [];
      const children = filter(n.children);
      return children.length ? [{ ...n, children }] : [];
    });
  sum(top);
  const shown = hideFullyCovered || onlyFiles ? filter(top.children) : top.children;
  return compactDirs ? shown.map(compact) : shown;
}

/**
 * Lines of the same file in two suites: hits add up, a line only one of them has is kept. With `blocks`
 * (neither suite has branches) counts are of a line's blocks, left out when all of them ran.
 */
function mergeFile(a: FileCoverage, b: FileCoverage, blocks: boolean): FileCoverage {
  const complete = (l: FileCoverage["lines"][number]) => blocks && l.hits > 0 && l.branchesTotal === 0;
  const byLine = new Map(a.lines.map((l) => [l.line, l]));
  for (const l of b.lines) {
    const other = byLine.get(l.line);
    if (!other) {
      byLine.set(l.line, l);
      continue;
    }
    const all = complete(other) || complete(l);
    byLine.set(l.line, {
      line: l.line,
      // The backend counts hits in 32 bits.
      hits: Math.min(other.hits + l.hits, 0xffffffff),
      branchesTotal: all ? 0 : Math.max(other.branchesTotal, l.branchesTotal),
      // Suites only count branches, so which ones each run took is unknown: at least the larger count.
      branchesCovered: all ? 0 : Math.max(other.branchesCovered, l.branchesCovered),
    });
  }
  const lines = [...byLine.values()].sort((x, y) => x.line - y.line);
  return {
    path: a.path,
    lines,
    linesTotal: lines.length,
    linesCovered: lines.filter((l) => l.hits > 0).length,
    branchesTotal: lines.reduce((n, l) => n + l.branchesTotal, 0),
    branchesCovered: lines.reduce((n, l) => n + l.branchesCovered, 0),
  };
}

/** Several suites as one (IDEA's merged results): a line is covered if any of them executed it. */
export function mergeSuites(suites: readonly CoverageSuite[]): CoverageSuite {
  const files = new Map<string, { file: FileCoverage; hasBranches: boolean }>();
  // Suites that count blocks first, among themselves, so the order of the suites doesn't matter.
  const ordered = [...suites].sort((a, b) => Number(a.hasBranches) - Number(b.hasBranches));
  for (const { files: own, hasBranches } of ordered) {
    for (const file of own) {
      const other = files.get(file.path);
      const branches = hasBranches || !!other?.hasBranches;
      files.set(file.path, { file: other ? mergeFile(other.file, file, !branches) : file, hasBranches: branches });
    }
  }
  return {
    runner: [...new Set(suites.map((s) => s.runner))].join(", "),
    hasBranches: suites.some((s) => s.hasBranches),
    files: [...files.values()].map((f) => f.file),
  };
}

export type SortKey = "name" | "lines" | "branches";

/** Sorted copy: by name (directories first) or by a percentage (files without data last). */
export function sortTree(nodes: readonly CoverageNode[], key: SortKey, ascending: boolean): CoverageNode[] {
  const dir = ascending ? 1 : -1;
  const value = (n: CoverageNode) =>
    key === "lines" ? percent(n.linesCovered, n.linesTotal) : percent(n.branchesCovered, n.branchesTotal);
  const cmp = (a: CoverageNode, b: CoverageNode) => {
    if (key === "name") {
      if (a.dir !== b.dir) return a.dir ? -1 : 1;
      return dir * a.name.localeCompare(b.name);
    }
    const va = value(a);
    const vb = value(b);
    if (va === null || vb === null) return va === vb ? a.name.localeCompare(b.name) : va === null ? 1 : -1;
    return dir * (va - vb) || a.name.localeCompare(b.name);
  };
  return [...nodes].sort(cmp).map((n) => (n.dir ? { ...n, children: sortTree(n.children, key, ascending) } : n));
}

/** Per path (files and directories): the line coverage badge of the project tree, e.g. `85% lines`. */
export function coverageBadges(nodes: readonly CoverageNode[]): Map<string, string> {
  const out = new Map<string, string>();
  const visit = (n: CoverageNode) => {
    const p = percent(n.linesCovered, n.linesTotal);
    if (p !== null) out.set(n.path, `${p > 0 && p < 1 ? "<1" : Math.floor(p)}% lines`);
    n.children.forEach(visit);
  };
  nodes.forEach(visit);
  return out;
}

export type LineState = "covered" | "partial" | "uncovered";

export function lineState(l: FileCoverage["lines"][number]): LineState {
  if (l.hits === 0) return "uncovered";
  return l.branchesCovered < l.branchesTotal ? "partial" : "covered";
}
