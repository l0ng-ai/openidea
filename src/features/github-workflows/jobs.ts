/** The jobs of a GitHub workflow and the ones each waits for (`needs:`), read from the text alone. */

export interface JobReference {
  name: string;
  from: number;
  to: number;
}

export interface WorkflowJob extends JobReference {
  /** The jobs `needs:` names. */
  needs: JobReference[];
  /** The text after `needs:` up to the job's next key; null when the job has none. */
  value: { from: number; to: number } | null;
}

interface Line {
  /** The line without its comment and trailing space. */
  code: string;
  from: number;
  /** The end of the line in the text, comment included. */
  to: number;
  indent: number;
}

/** A mapping key: what is before it (an anchor or tag included), its quote, its text. */
const KEY = /^(\s*(?:[&!]\S*\s+)*)(["']?)([^\s"':#][^"':]*?)\2\s*:(?=\s|$)/;
const EXPLICIT_KEY = /^(\s*\?\s+(?:[&!]\S*\s+)*)(["']?)([^\s"':#][^"':]*?)\2$/;
/** What can stand before a value: an anchor, a tag, the header of a block scalar. */
const BEFORE_VALUE = /^\s*(?:[&!]\S*(?:\s+|$))*(?:[|>][-+\d]*$)?/;
const FLOW_LIST = /^\s*(?:[&!]\S*\s+)*\[/;
const LIST_ITEM = /^\s*-(?=\s|$)/;
const FLOW_SCALARS = /"[^"]*"|'[^']*'|[^\s,[\]"'](?:[^,[\]]*[^\s,[\]])?/g;
/** Outside a flow list a comma belongs to the name: GitHub reads `needs: a, b` as one job. */
const SCALAR = /"[^"]*"|'[^']*'|\S(?:.*\S)?/g;

/** `line` without its `# comment`; a `#` in quotes or inside a word starts none. */
function withoutComment(line: string): string {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    const opens = i === 0 || /[\s[,]/.test(line[i - 1]!);
    if (quote) quote = char === quote ? "" : quote;
    else if (opens && (char === '"' || char === "'")) quote = char;
    else if (opens && char === "#") return line.slice(0, i).trimEnd();
  }
  return line.trimEnd();
}

function linesOf(text: string): Line[] {
  let from = 0;
  return text.split("\n").map((raw) => {
    const code = withoutComment(raw);
    const line = { code, from, to: from + raw.length, indent: code.search(/\S/) };
    from = line.to + 1;
    return line;
  });
}

/** The job names in `code`, a scalar or a part of a flow list that starts at `offset`. */
function references(code: string, offset: number, flow: boolean): JobReference[] {
  return [...code.matchAll(flow ? FLOW_SCALARS : SCALAR)].flatMap((match) => {
    const before = BEFORE_VALUE.exec(match[0])![0].length;
    const value = match[0].slice(before);
    const quoted = /^(["'])(.*)\1$/.exec(value);
    const name = quoted ? quoted[2]! : value;
    // What an alias stands for is not read.
    if (!name || (!quoted && /^[*~]/.test(name)) || name.includes("${{")) return [];
    const from = offset + match.index + before + (quoted ? 1 : 0);
    return [{ name, from, to: from + name.length }];
  });
}

/** Reads the value of the `needs:` on `lines[at]`, whose text starts at `column`. */
function readNeeds(lines: Line[], at: number, column: number): Pick<WorkflowJob, "needs" | "value"> {
  const first = lines[at]!;
  const needs: JobReference[] = [];
  let { to } = first;
  let started = false;
  let open = false;
  for (const line of lines.slice(at)) {
    const skipped = line === first ? column : 0;
    const code = line.code.slice(skipped);
    const item = LIST_ITEM.exec(code);
    if (line !== first && code) {
      const ends = open
        ? KEY.test(code) || (line.indent < first.indent && !code.trim().startsWith("]"))
        : line.indent < first.indent || (line.indent === first.indent && !item);
      if (ends) break;
    }
    to = line.to;
    const starts: boolean = !started && BEFORE_VALUE.exec(code)![0].length < code.length;
    if (starts) open = FLOW_LIST.test(code);
    if (open) {
      needs.push(...references(code.split("]")[0]!, line.from + skipped, true));
      open = !code.includes("]");
    } else if (item) needs.push(...references(code.slice(item[0].length), line.from + skipped + item[0].length, false));
    else if (starts) needs.push(...references(code, line.from + skipped, false));
    started ||= starts;
  }
  return { needs, value: { from: first.from + column, to } };
}

export function workflowJobs(text: string): WorkflowJob[] {
  const lines = linesOf(text);
  const start = lines.findIndex((line) => /^(["']?)jobs\1\s*:$/.test(line.code)) + 1;
  if (!start) return [];
  const jobs: WorkflowJob[] = [];
  let jobIndent = 0;
  let keyIndent = 0;
  for (let i = start; i < lines.length; i++) {
    const { code, from, indent } = lines[i]!;
    if (!code) continue;
    if (!indent) break;
    jobIndent ||= indent;
    const key = KEY.exec(code) ?? EXPLICIT_KEY.exec(code);
    const job = jobs.at(-1);
    if (indent === jobIndent) {
      if (!key) continue;
      const at = from + key[1]!.length + key[2]!.length;
      jobs.push({ name: key[3]!, from: at, to: at + key[3]!.length, needs: [], value: null });
      // The keys of a job written as `{ … }` are not read.
      keyIndent = /^\s*\{/.test(code.slice(key[0].length)) ? -1 : 0;
    } else if (job) {
      keyIndent ||= indent;
      if (indent === keyIndent && key?.[3] === "needs") Object.assign(job, readNeeds(lines, i, key[0].length));
    }
  }
  return jobs;
}

/** GitHub compares job ids without regard to case. */
const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export const findJob = (jobs: readonly WorkflowJob[], name: string) => jobs.find((job) => sameId(job.name, name));

/** The reference of a `needs:` at `offset`. */
export function referenceAt(jobs: readonly WorkflowJob[], offset: number): JobReference | undefined {
  return jobs.flatMap((job) => job.needs).find((need) => need.from <= offset && offset <= need.to);
}

/** The jobs each job waits for. */
type Dependencies = ReadonlyMap<WorkflowJob, readonly WorkflowJob[]>;

/** The jobs that never get to run: in a cycle, or waiting for one. */
function stuckJobs(dependencies: Dependencies): Set<WorkflowJob> {
  const stuck = new Set(dependencies.keys());
  for (let before = -1; before !== stuck.size;) {
    before = stuck.size;
    for (const job of stuck) if (!dependencies.get(job)!.some((other) => stuck.has(other))) stuck.delete(job);
  }
  return stuck;
}

/** The shortest way from `from` to `to` along `needs:`, both included; null when there is none. */
function dependencyPath(dependencies: Dependencies, from: WorkflowJob, to: WorkflowJob): WorkflowJob[] | null {
  const queue = [[from]];
  const seen = new Set([from]);
  for (const path of queue) {
    const last = path.at(-1)!;
    if (last === to) return path;
    for (const next of dependencies.get(last)!) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push([...path, next]);
    }
  }
  return null;
}

export interface NeedsProblems {
  /** References to jobs the workflow does not have. */
  undefined: JobReference[];
  /** References that make a job wait for itself, with the way round (`a → b → a`). */
  cyclic: Array<JobReference & { cycle: string }>;
}

export function needsProblems(jobs: readonly WorkflowJob[]): NeedsProblems {
  const problems: NeedsProblems = { undefined: [], cyclic: [] };
  const byId = new Map(jobs.map((job) => [job.name.toLowerCase(), job]));
  const targetOf = (need: JobReference) => byId.get(need.name.toLowerCase());
  const dependencies = new Map(jobs.map((job) => [job, job.needs.flatMap((need) => targetOf(need) ?? [])]));
  const stuck = stuckJobs(dependencies);
  for (const job of jobs) {
    for (const need of job.needs) {
      const target = targetOf(need);
      const back = target && stuck.has(target) && dependencyPath(dependencies, target, job);
      if (!target) problems.undefined.push(need);
      else if (back) problems.cyclic.push({ ...need, cycle: [job, ...back].map((j) => j.name).join(" → ") });
    }
  }
  return problems;
}

export interface NeedsCompletion {
  from: number;
  to: number;
  names: string[];
}

/** The jobs that can be named at `offset`: the others that this `needs:` does not list yet. */
export function needsCompletion(text: string, jobs: readonly WorkflowJob[], offset: number): NeedsCompletion | null {
  const job = jobs.find(({ value }) => value && value.from <= offset && offset <= value.to);
  if (!job?.value) return null;
  const before = text.slice(job.value.from, offset);
  const line = before.slice(before.lastIndexOf("\n") + 1);
  if (withoutComment(line) !== line.trimEnd()) return null;
  const code = before.split("\n").map(withoutComment).join("\n");
  const flow = FLOW_LIST.test(code);
  const place = flow
    ? !code.includes("]") && /[[,]\s*["']?[\w-]*$/.test(code + /\s*$/.exec(line)![0])
    : (before === line ? /^\s+["']?[\w-]*$/ : /^\s*-\s+["']?[\w-]*$/).test(line);
  if (!place) return null;
  const from = offset - /[\w-]*$/.exec(line)![0].length;
  const to = offset + /^[\w-]*/.exec(text.slice(offset, job.value.to))![0].length;
  const listed = job.needs.filter((need) => need.to < from || to < need.from);
  const names = jobs
    .filter((other) => !sameId(other.name, job.name) && !listed.some((need) => sameId(need.name, other.name)))
    .map((other) => other.name);
  return { from, to, names };
}
