/** Folds parser events into a results tree with aggregated statuses and counts. */
import { tx } from "@/platform/i18n";
import type { Comparison } from "./comparison";
import type { TestEvent, TestLocation, TestStatus } from "./types";

export interface TestNode {
  id: string;
  name: string;
  path: string[];
  children: TestNode[];
  /** Own status (leaf result, or a suite-level hint such as jest's `FAIL file`). */
  own: TestStatus | null;
  durationMs?: number;
  reportName?: string;
  /** Titles the test may have in the source instead of `name`, likeliest first. */
  titles?: string[];
  /** Expected and actual values the runner reported with the failure. */
  comparison?: Comparison;
  location?: TestLocation;
  /** Output captured for this node: what it printed, then its failure details. */
  output: string[];
  /** Clear All hides the link but leaves the runner's values available to Show Diff. */
  outputCleared?: boolean;
  /** How many lines at the end of `output` are failure details, kept whatever the test printed before. */
  failureLines?: number;
  /** Printed lines left out after the first `HEAD` lines of `output`; a line there counts them. */
  omittedLines?: number;
}

/** A node's output followed by its descendants' in tree order: a group shows the output of its tests. */
export function nodeOutput(node: TestNode): string[] {
  return [...node.output, ...node.children.flatMap(nodeOutput)];
}

/** A test's duration, or the sum of its children's for a group. */
export function nodeDuration(node: TestNode): number | undefined {
  if (node.durationMs !== undefined) return node.durationMs;
  let sum = 0;
  let any = false;
  for (const c of node.children) {
    const d = nodeDuration(c);
    if (d !== undefined) {
      sum += d;
      any = true;
    }
  }
  return any ? sum : undefined;
}

export interface TestCounts {
  passed: number;
  failed: number;
  skipped: number;
  running: number;
  total: number;
}

const SEP = "\u0000";
/** What a test printed is kept to its first `HEAD` lines and its last `TAIL` to `2 × TAIL` lines. */
const HEAD = 100;
const TAIL = 300;

const omittedLine = (count: number) => tx`… ${count.toLocaleString()} lines not shown …`;

/**
 * Leaves out the middle of what `n` printed once it is longer than `HEAD + 2 × TAIL` lines. Cutting
 * `TAIL` lines at a time keeps adding a line cheap, and the count in the marker exact.
 */
function cut(n: TestNode) {
  const omitted = n.omittedLines ?? 0;
  const end = n.output.length - (n.failureLines ?? 0) - HEAD - (omitted ? 1 : 0);
  if (end <= 2 * TAIL) return;
  n.omittedLines = omitted + end - TAIL;
  n.output.splice(HEAD, end - TAIL + (omitted ? 1 : 0), omittedLine(n.omittedLines));
}

/** Aggregated status; `memo` shares results within one call (a cached `null` is a hit). */
export function nodeStatus(node: TestNode, memo?: Map<TestNode, TestStatus | null>): TestStatus | null {
  if (memo) {
    const hit = memo.get(node);
    if (hit !== undefined) return hit;
  }
  let result: TestStatus | null;
  if (node.children.length === 0) {
    result = node.own;
  } else {
    let any = false;
    let running = false;
    let failed = false;
    let passed = false;
    for (const c of node.children) {
      const s = nodeStatus(c, memo);
      if (!s) continue;
      any = true;
      if (s === "failed") failed = true;
      else if (s === "running") running = true;
      else if (s === "passed") passed = true;
    }
    if (failed || node.own === "failed") result = "failed";
    else if (running) result = "running";
    else if (!any) result = node.own;
    else result = passed ? "passed" : "skipped";
  }
  memo?.set(node, result);
  return result;
}

export class TestResults {
  readonly roots: TestNode[] = [];
  private readonly byId = new Map<string, TestNode>();
  /** Each node's last change, from a sequence shared by the whole tree (see `revision`). */
  private readonly revisions = new WeakMap<TestNode, number>();
  private revisionSeq = 0;
  summary: { passed?: number; failed?: number; skipped?: number; durationMs?: number } = {};
  /** Bumped on every change (for memoised views). */
  version = 0;
  finished = false;

  node(path: string[]): TestNode {
    const id = path.join(SEP);
    let node = this.byId.get(id);
    if (node) return node;
    node = { id, name: path[path.length - 1] ?? "", path, children: [], own: null, output: [] };
    this.byId.set(id, node);
    if (path.length === 1) this.roots.push(node);
    else this.node(path.slice(0, -1)).children.push(node);
    this.touch(node);
    this.version++;
    return node;
  }

  get(id: string): TestNode | undefined {
    return this.byId.get(id);
  }

  /** A number that changes when the test at `id` or one of its descendants changes; 0 when absent. */
  revision(id: string): number {
    const node = this.byId.get(id);
    return node ? (this.revisions.get(node) ?? 0) : 0;
  }

  private bumpNode(node: TestNode) {
    this.revisions.set(node, ++this.revisionSeq);
  }

  /** Bumps `node` and its ancestors: a change on a test changes what its groups show. */
  private touch(node: TestNode) {
    this.bumpNode(node);
    let path = node.path;
    while (path.length > 1) {
      path = path.slice(0, -1);
      const parent = this.byId.get(path.join(SEP));
      if (parent) this.bumpNode(parent);
    }
  }

  /** The test at `path` has finished with a result. */
  hasResult(path: readonly string[]): boolean {
    const own = this.byId.get(path.join(SEP))?.own;
    return !!own && own !== "running";
  }

  /** Puts lines before a test's output (what it printed, read after the run, goes before its failure). */
  prependOutput(path: string[], lines: readonly string[]) {
    const n = this.node(path);
    if (n.omittedLines) {
      // The start grows; what no longer fits in it is left out with the rest.
      const start = [...lines, ...n.output.slice(0, HEAD)];
      n.omittedLines += start.length - HEAD;
      n.output.splice(0, HEAD + 1, ...start.slice(0, HEAD), omittedLine(n.omittedLines));
    } else {
      n.output = [...lines, ...n.output];
      cut(n);
    }
    this.touch(n);
    this.version++;
  }

  /** Console Clear All: drops every node's captured output; statuses, durations and the tree stay. */
  clearOutput() {
    for (const n of this.byId.values()) {
      n.output = [];
      if (n.comparison) n.outputCleared = true;
      n.failureLines = undefined;
      n.omittedLines = undefined;
      this.bumpNode(n);
    }
    this.version++;
  }

  /** Finds a test by a suffix of its path (pytest failure headers name `Class.test`). */
  findBySuffix(suffix: string[]): TestNode | undefined {
    let best: TestNode | undefined;
    for (const n of this.byId.values()) {
      if (n.path.length < suffix.length) continue;
      const tail = n.path.slice(n.path.length - suffix.length);
      if (tail.every((p, i) => p === suffix[i])) {
        if (!best || n.children.length < best.children.length) best = n;
      }
    }
    return best;
  }

  /** Moves the subtree at `from` to `into`, merging it with what is already there. */
  move(from: string[], into: string[]) {
    const source = this.byId.get(from.join(SEP));
    if (!source || from.join(SEP) === into.join(SEP)) return;
    this.version++;
    const parentNode = from.length > 1 ? this.byId.get(from.slice(0, -1).join(SEP)) : undefined;
    const parent = from.length > 1 ? parentNode?.children : this.roots;
    parent?.splice(parent.indexOf(source), 1);
    if (parentNode) this.touch(parentNode);
    this.mergeInto(source, into);
  }

  private mergeInto(source: TestNode, into: string[]) {
    this.byId.delete(source.id);
    const target = this.node(into);
    if (source.own && (!target.own || source.own === "failed")) target.own = source.own;
    target.durationMs ??= source.durationMs;
    if (source.reportName !== undefined) target.reportName ??= source.reportName;
    if (source.titles) target.titles ??= source.titles;
    if (source.comparison) target.comparison ??= source.comparison;
    target.location ??= source.location;
    if (target.output.length === 0) {
      target.output = source.output;
      target.failureLines = source.failureLines;
      target.omittedLines = source.omittedLines;
    }
    this.touch(target);
    for (const child of source.children) this.mergeInto(child, [...into, child.name]);
  }

  apply(events: readonly TestEvent[]) {
    if (events.length === 0) return;
    this.version++;
    const changed = new Set<TestNode>();
    for (const e of events) {
      switch (e.type) {
        case "start": {
          if (e.path.length === 0) break;
          const n = this.node(e.path);
          if (!n.own) n.own = "running";
          changed.add(n);
          break;
        }
        case "result": {
          if (e.path.length === 0) break;
          const n = this.node(e.path);
          // A failure is sticky (jest reports `FAIL file` before its passing tests).
          if (n.own !== "failed" || e.status === "failed") n.own = e.status;
          if (e.durationMs !== undefined) n.durationMs = e.durationMs;
          if (e.reportName !== undefined) n.reportName = e.reportName;
          if (e.titles) n.titles = e.titles;
          if (e.comparison) {
            n.comparison = e.comparison;
            n.outputCleared = undefined;
          }
          changed.add(n);
          break;
        }
        case "location": {
          const n = this.node(e.path);
          // A guessed declaration (Ruby, Django or pytest test) gives way to the real failure site.
          if (
            !n.location ||
            (n.location.resolve === "rubyTest" && e.location.resolve !== "rubyTest") ||
            (n.location.resolve === "pythonModule" && e.location.resolve === "path") ||
            (n.location.test && n.location.line === undefined && e.location.line !== undefined)
          )
            n.location = e.location;
          changed.add(n);
          break;
        }
        case "output": {
          const n = this.node(e.path);
          const failureLines = n.failureLines ?? 0;
          if (e.failure) {
            n.output.push(e.line);
            n.failureLines = failureLines + 1;
          } else {
            // Printed lines go before the failure details, which stay whole at the end.
            if (failureLines) n.output.splice(n.output.length - failureLines, 0, e.line);
            else n.output.push(e.line);
            cut(n);
          }
          changed.add(n);
          break;
        }
        case "move":
          this.move(e.from, e.into);
          break;
        case "summary":
          this.summary = { ...this.summary, ...stripUndefined(e) };
          break;
        case "reset":
          this.roots.length = 0;
          this.byId.clear();
          this.summary = {};
          this.finished = false;
          break;
        case "end":
          this.finished = true;
          break;
      }
    }
    for (const n of changed) this.touch(n);
  }

  /** Marks still-running tests as finished (skipped) when the process ends. */
  finish(exitCode: number | null) {
    this.finished = true;
    this.version++;
    for (const n of this.byId.values()) {
      if (n.own === "running") n.own = n.children.length > 0 ? null : exitCode === 0 ? "passed" : "skipped";
      this.bumpNode(n);
    }
  }

  /** The run's total time: the runner's own summary, else the sum of the tests' times. */
  totalDurationMs(): number | undefined {
    if (this.summary.durationMs !== undefined) return this.summary.durationMs;
    let sum: number | undefined;
    for (const r of this.roots) {
      const d = nodeDuration(r);
      if (d !== undefined) sum = (sum ?? 0) + d;
    }
    return sum;
  }

  counts(): TestCounts {
    const c: TestCounts = { passed: 0, failed: 0, skipped: 0, running: 0, total: 0 };
    const visit = (n: TestNode) => {
      if (n.children.length > 0) {
        n.children.forEach(visit);
        return;
      }
      const s = n.own;
      if (!s) return;
      c.total++;
      c[s]++;
    };
    this.roots.forEach(visit);
    // Summary lines are authoritative when the per-test output was terse.
    const { passed, failed, skipped } = this.summary;
    if (passed !== undefined && passed > c.passed) c.passed = passed;
    if (failed !== undefined && failed > c.failed) c.failed = failed;
    if (skipped !== undefined && skipped > c.skipped) c.skipped = skipped;
    c.total = Math.max(c.total, c.passed + c.failed + c.skipped + c.running);
    return c;
  }

  /** First failed leaf in tree order. */
  firstFailure(): TestNode | undefined {
    const visit = (nodes: TestNode[]): TestNode | undefined => {
      for (const n of nodes) {
        if (nodeStatus(n) !== "failed") continue;
        if (n.children.length === 0) return n;
        const hit = visit(n.children);
        if (hit) return hit;
        return n;
      }
      return undefined;
    };
    return visit(this.roots);
  }

  get isEmpty() {
    return this.roots.length === 0;
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v !== undefined && k !== "type") (out as Record<string, unknown>)[k] = v;
  }
  return out;
}
