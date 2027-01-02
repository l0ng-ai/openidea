/** Where a workflow or an action file itself declares what a name in one of its expressions stands for. */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { expressionStart, referenceBefore, same, writesTo } from "./completion";
import { CONDITION, contextsAt } from "./contexts";
import { findKey, items, pairs, rootOf, scalarBefore, scalarRange, scalarText, valueAt } from "./yaml";

const PARSE_MS = 100;

type Matches = (name: string) => boolean;

/** GitHub does not tell upper and lower case apart, except in variables on Linux and macOS. */
const named =
  (name: string): Matches =>
  (other) =>
    same(other, name);

interface Range {
  from: number;
  to: number;
}

/** The name around `pos`. */
function wordAt(doc: Text, pos: number): Range | null {
  const line = doc.lineAt(pos);
  const before = /[\w-]*$/.exec(line.text.slice(0, pos - line.from))![0].length;
  const after = /^[\w-]*/.exec(line.text.slice(pos - line.from))![0].length;
  return before + after ? { from: pos - before, to: pos + after } : null;
}

class Scope {
  private job: string[];
  private steps: string[];

  constructor(
    private doc: Text,
    private root: SyntaxNode | null,
    private path: readonly string[],
    private action: boolean,
  ) {
    this.job = path[0] === "jobs" ? path.slice(0, 2) : [];
    this.steps = action ? ["runs", "steps"] : [...this.job, "steps"];
  }

  private at = (...path: string[]) => valueAt(this.doc, this.root, path);
  private key(name: string | Matches, ...path: string[]): Range | null {
    const key = findKey(this.doc, this.at(...path), typeof name === "string" ? named(name) : name);
    return key && scalarRange(key);
  }
  private inside = (path: readonly string[]) => path.every((key, i) => this.path[i] === key);

  /** The last place where the script of `step` writes the name: a later write replaces the earlier ones. */
  private written(step: SyntaxNode | null, matches: Matches, variable: "GITHUB_OUTPUT" | "GITHUB_ENV"): Range | null {
    const run = pairs(this.doc, step).get("run");
    if (!run) return null;
    const write = writesTo(scalarText(this.doc, run), variable).findLast(({ name }) => matches(name));
    if (!write) return null;
    const from = scalarRange(run).from + write.from;
    return { from, to: from + write.name.length };
  }

  /** The declaration that applies: the step's own, what the steps before it set, the job's, the workflow's. */
  private env(matches: Matches): Range | null {
    const inStep = this.inside(this.steps) && this.path.length > this.steps.length;
    const own = inStep ? this.path.slice(0, this.steps.length + 1) : null;
    const declared = (scope: readonly string[]) =>
      this.inside([...scope, "env"]) ? null : this.key(matches, ...scope, "env");
    const found = own && declared(own);
    if (found) return found;
    // Outside a step they have run only where the `steps` context is there.
    const ran = own ? Number(own.at(-1)) : contextsAt(this.path, this.action).includes("steps") ? undefined : 0;
    const steps = items(this.at(...this.steps)).slice(0, ran);
    for (const step of steps.reverse()) {
      const set = this.written(step, matches, "GITHUB_ENV");
      if (set) return set;
    }
    return (this.job.length ? declared(this.job) : null) ?? declared([]);
  }

  private step(id: string): { step: SyntaxNode | null; id: SyntaxNode } | null {
    for (const step of items(this.at(...this.steps))) {
      const node = pairs(this.doc, step).get("id");
      if (node && same(scalarText(this.doc, node), id)) return { step, id: node };
    }
    return null;
  }

  private jobOutput(job: string, name: string): Range | null {
    const key = findKey(this.doc, this.at("jobs"), named(job));
    return key && this.key(name, "jobs", scalarText(this.doc, key), "outputs");
  }

  private matrix(name: string): Range | null {
    const matrix = [...this.job, "strategy", "matrix"];
    const own = /^(?:include|exclude)$/i.test(name) ? null : this.key(name, ...matrix);
    if (own) return own;
    for (const item of items(this.at(...matrix, "include"))) {
      const key = findKey(this.doc, item, named(name));
      if (key) return scalarRange(key);
    }
    return null;
  }

  private input(name: string): Range | null {
    if (this.action) return this.key(name, "inputs");
    return this.key(name, "on", "workflow_dispatch", "inputs") ?? this.key(name, "on", "workflow_call", "inputs");
  }

  find(reference: readonly string[]): Range | null {
    const [context, name = "", part = "", last = ""] = reference;
    switch (reference.length) {
      case 2:
        switch (context) {
          case "env":
            return this.env((other) => other === name) ?? this.env(named(name));
          case "inputs":
            return this.input(name);
          case "jobs":
          case "needs":
            return this.key(name, "jobs");
          case "matrix":
            return this.matrix(name);
          case "secrets":
            return this.key(name, "on", "workflow_call", "secrets");
          case "steps": {
            const found = this.step(name);
            return found && scalarRange(found.id);
          }
        }
        break;
      case 3:
        if (context === "job" && same(name, "services")) return this.key(part, ...this.job, "services");
        break;
      case 4:
        if (context === "github" && same(name, "event") && same(part, "inputs"))
          return this.key(last, "on", "workflow_dispatch", "inputs");
        if (!same(part, "outputs")) break;
        if (context === "needs" || context === "jobs") return this.jobOutput(name, last);
        if (context === "steps") return this.written(this.step(name)?.step ?? null, named(last), "GITHUB_OUTPUT");
    }
    return null;
  }
}

/** The name at `pos` in an expression, and where the file declares it; null when it does not. */
export function declarationAt(
  state: EditorState,
  pos: number,
  action: boolean,
): { reference: Range; target: Range } | null {
  const { doc } = state;
  const word = wordAt(doc, pos);
  if (!word) return null;
  const tree = ensureSyntaxTree(state, doc.length, PARSE_MS) ?? syntaxTree(state);
  const scalar = scalarBefore(doc, tree, word.to);
  if (!scalar) return null;
  const { path, text } = scalar;
  const start = expressionStart(text, CONDITION.test(path.join("/")));
  const found = start < 0 ? null : referenceBefore(text.slice(start));
  if (!found?.object.length) return null;
  const [context, ...names] = found.object;
  const target = new Scope(doc, rootOf(tree), path, action).find([context!.toLowerCase(), ...names, found.typed]);
  return target && { reference: word, target };
}
