/** Completion of contexts, their properties and functions in the expressions of a workflow or an action file. */
import {
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
  pickedCompletion,
} from "@codemirror/autocomplete";
import { ensureSyntaxTree, language, syntaxTree } from "@codemirror/language";
import { EditorSelection, type Text } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { editorPrefs } from "@/platform/editorSettings";
import { CONDITION, contextsAt, type ExpressionFunction, functionsAt, PROPERTIES } from "./contexts";
import { usedOutputs } from "./uses";
import { items, pairs, rootOf, scalarBefore, scalarText, valueAt } from "./yaml";

const PARSE_MS = 100;
/** A name that can follow a `.`. */
const NAME = /^[A-Za-z_][\w-]*$/;
const REFERENCE =
  /(?:^|[^\w.\])'-])((?:[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*|\[\s*'[^']*'\s*\])*\.)?)([A-Za-z_][\w-]*)?$/;

/** Where the expression that `text` ends in starts, or -1: after an open `${{`, or at the start of an `if:`. */
export function expressionStart(text: string, condition: boolean): number {
  let start = -1;
  let quoted = false;
  let marked = false;
  for (let i = 0; i < text.length; i++) {
    if (start < 0) {
      if (!text.startsWith("${{", i)) continue;
      marked = true;
      i += 2;
      start = i + 1;
    } else if (text[i] === "'") quoted = !quoted;
    else if (!quoted && text.startsWith("}}", i)) start = -1;
  }
  return condition && !marked ? 0 : start;
}

/** The path before the last `.` and the name typed after it, at the end of an expression. */
export function referenceBefore(expression: string): { object: string[]; typed: string } | null {
  // An odd number of quotes: in a string.
  if ((expression.match(/'/g)?.length ?? 0) % 2) return null;
  const match = REFERENCE.exec(expression);
  if (!match) return null;
  const object = [...match[1]!.matchAll(/\[\s*'([^']*)'\s*\]|[\w-]+/g)].map((part) => part[1] ?? part[0]);
  return { object, typed: match[2] ?? "" };
}

export const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const GROUP_START = /^\s*\{(?=\s|$)/;
/** The `}` of a group on its own line, and of one that started on this line. */
const GROUP_END = /^\s*\}/;
const GROUP_ON_LINE = /^\s*\{\s.*[\s;]\}\s*(?:[>|;&]|$)/;
const WRITTEN = /(?:\b(?:echo|printf|Write-Output)\s+(?:-\w+\s+)*["']?|^\s*["'])([A-Za-z_][\w-]*)(?==|<<)/g;

type Variable = "GITHUB_OUTPUT" | "GITHUB_ENV";
interface Write {
  name: string;
  from: number;
}

/** What a script writes to the file in `$variable`: on the line itself or in a `{ … } >> "$variable"`. */
export function writesTo(script: string, variable: Variable): Write[] {
  const found: Write[] = [];
  const file = new RegExp(`\\b${variable}\\b`);
  let group: Write[] | null = null;
  let next = 0;
  for (const line of script.split("\n")) {
    const start = next;
    next += line.length + 1;
    if (/^\s*#/.test(line)) continue;
    const written = [...line.matchAll(WRITTEN)].map((match) => {
      const name = match[1]!;
      return { name, from: start + match.index + match[0].length - name.length };
    });
    const writes = file.test(line);
    if (GROUP_START.test(line)) group = [];
    if (group && (GROUP_END.test(line) || GROUP_ON_LINE.test(line))) {
      if (writes) found.push(...group, ...written);
      group = null;
    } else if (writes) found.push(...written);
    else group?.push(...written);
  }
  return found;
}

export const writtenNames = (script: string, variable: Variable) => writesTo(script, variable).map(({ name }) => name);

/** What the file itself says about the contexts at one place in it. */
class Declarations {
  constructor(
    private doc: Text,
    private root: SyntaxNode | null,
    private path: readonly string[],
    private action: boolean,
  ) {}

  private at = (...path: string[]) => valueAt(this.doc, this.root, path);
  private keys = (...path: string[]) => [...pairs(this.doc, this.at(...path)).keys()];
  private text = (node: SyntaxNode | null | undefined) => scalarText(this.doc, node ?? null);

  /** The job the expression is in, as a path. */
  private get job(): string[] {
    return this.path[0] === "jobs" ? this.path.slice(0, 2) : [];
  }

  /**
   * The variables of the workflow, the job and the step, but not of the `env:` the expression is in,
   * and the ones earlier steps set.
   */
  private env(): string[] {
    const step = this.path.indexOf("steps");
    const scopes = [[], this.job, step < 0 ? [] : this.path.slice(0, step + 2)];
    const declared = scopes.flatMap((scope) => {
      const env = [...scope, "env"];
      return env.every((key, i) => this.path[i] === key) ? [] : this.keys(...env);
    });
    if (!contextsAt(this.path, this.action).includes("steps")) return declared;
    return declared.concat(this.steps().flatMap((step) => writtenNames(this.text(step.get("run")), "GITHUB_ENV")));
  }

  /** The steps that ran before: those above in a step, all of them in what is read after the steps. */
  private steps(): Map<string, SyntaxNode | null>[] {
    const list = this.action ? ["runs", "steps"] : [...this.job, "steps"];
    const own = list.every((key, i) => this.path[i] === key) ? Number(this.path[list.length]) : Infinity;
    return items(this.at(...list))
      .slice(0, own)
      .map((step) => pairs(this.doc, step));
  }

  private needs(): string[] {
    const needs = this.at(...this.job, "needs");
    return needs?.name.endsWith("Sequence") ? items(needs).map(this.text) : [this.text(needs)];
  }

  /** The step or job that `steps.name`, `needs.name` or `jobs.name` stands for. */
  private producer(context: string | undefined, name: string): Map<string, SyntaxNode | null> | undefined {
    if (context === "steps") return this.steps().find((step) => same(this.text(step.get("id")), name));
    const job = this.keys("jobs").find((key) => same(key, name));
    return job === undefined ? undefined : pairs(this.doc, this.at("jobs", job));
  }

  /** The `uses:` that declares the properties of the object at `path`: `steps.name.outputs` and the like. */
  usesOf([context, name = "", part = "", ...rest]: readonly string[]): string {
    if (rest.length || !same(part, "outputs") || !/^(?:steps|needs|jobs)$/.test(context ?? "")) return "";
    return this.text(this.producer(context, name)?.get("uses"));
  }

  private inputs(): string[] {
    if (this.action) return this.keys("inputs");
    return ["workflow_dispatch", "workflow_call"].flatMap((event) => this.keys("on", event, "inputs"));
  }

  private matrix(): string[] {
    const matrix = pairs(this.doc, this.at(...this.job, "strategy", "matrix"));
    const added = items(matrix.get("include") ?? null).flatMap((item) => [...pairs(this.doc, item).keys()]);
    return [...matrix.keys()].filter((key) => key !== "include" && key !== "exclude").concat(added);
  }

  /** The properties of the object at `path`. */
  properties([context, ...path]: readonly string[]): readonly string[] {
    const [name = "", part = ""] = path;
    switch (path.length) {
      case 0:
        switch (context) {
          case "env":
            return this.env();
          case "inputs":
            return this.inputs();
          case "jobs":
            return this.keys("jobs");
          case "matrix":
            return this.matrix();
          case "needs":
            return this.needs();
          case "secrets":
            return ["GITHUB_TOKEN", ...this.keys("on", "workflow_call", "secrets")];
          case "steps":
            return this.steps().map((step) => this.text(step.get("id")));
        }
        break;
      case 1:
        if (context === "steps") return ["conclusion", "outcome", "outputs"];
        if (context === "needs" || context === "jobs") return ["outputs", "result"];
        if (context === "github" && same(name, "event"))
          return this.keys("on", "workflow_dispatch").includes("inputs") ? ["inputs"] : [];
        if (context === "job" && same(name, "services")) return this.keys(...this.job, "services");
        break;
      case 2:
        if (context === "job" && same(name, "services")) return ["id", "network", "ports"];
        if (context === "github" && same(name, "event") && same(part, "inputs"))
          return this.keys("on", "workflow_dispatch", "inputs");
        if (!same(part, "outputs")) return [];
        if (context === "needs" || context === "jobs")
          return [...pairs(this.doc, this.producer(context, name)?.get("outputs") ?? null).keys()];
        if (context === "steps")
          return writtenNames(this.text(this.producer(context, name)?.get("run")), "GITHUB_OUTPUT");
    }
    return PROPERTIES.get([context, ...path].join(".").toLowerCase()) ?? [];
  }
}

/** What follows a name that needs no parentheses: the rest of the name, or a call. */
const CALLED = /^(?:[\w-]|\s*\()/;

const functionOption = ({ name, parameters }: ExpressionFunction): Completion => ({
  label: name,
  detail: `(${parameters})`,
  type: "function",
  apply: (view, completion, from, to) => {
    const { state } = view;
    const typed = state.sliceDoc(from, to);
    const { insertParentheses } = editorPrefs().completion;
    const change = state.changeByRange((range) => {
      const start = range.from - typed.length;
      if (start < 0 || state.sliceDoc(start, range.from) !== typed) return { range };
      const parens = insertParentheses && !CALLED.test(state.sliceDoc(range.to, state.doc.lineAt(range.to).to));
      const insert = parens ? `${name}()` : name;
      const caret = start + insert.length - (parens && parameters ? 1 : 0);
      return { changes: { from: start, to: range.to, insert }, range: EditorSelection.cursor(caret) };
    });
    view.dispatch(change, {
      scrollIntoView: true,
      userEvent: "input.complete",
      annotations: pickedCompletion.of(completion),
    });
  },
});

export const expressionCompletion =
  (file: string, action: boolean): CompletionSource =>
  (ctx: CompletionContext): CompletionResult | null | Promise<CompletionResult | null> => {
    const { state, pos } = ctx;
    const tree = ensureSyntaxTree(state, state.doc.length, PARSE_MS) ?? syntaxTree(state);
    const scalar = scalarBefore(state.doc, tree, pos);
    if (!scalar) return null;
    const { path, text } = scalar;
    const contexts = contextsAt(path, action);
    const start = contexts.length ? expressionStart(text, CONDITION.test(path.join("/"))) : -1;
    const reference = start < 0 ? null : referenceBefore(text.slice(start));
    if (!reference) return null;
    const { object, typed } = reference;
    if (!typed && !object.length && !ctx.explicit) return null;
    const context = object[0]?.toLowerCase();
    if (context !== undefined && !contexts.includes(context)) return null;
    const result = (found: readonly string[]): CompletionResult | null => {
      const labels = [...new Set(found)].filter((name) => NAME.test(name));
      if (!labels.length) return null;
      const options = labels.map((label): Completion => ({ label, type: context ? "property" : "variable" }));
      if (!context) options.push(...functionsAt(path, action).map(functionOption));
      return { from: pos - typed.length, options, validFor: /^[\w-]*$/ };
    };
    if (!context) return result(contexts);
    const target = [context, ...object.slice(1)];
    const declarations = new Declarations(state.doc, rootOf(tree), path, action);
    const uses = declarations.usesOf(target);
    const parser = state.facet(language)?.parser;
    if (parser && uses.startsWith("./")) return usedOutputs(uses, file, parser).then(result);
    return result(declarations.properties(target));
  };
