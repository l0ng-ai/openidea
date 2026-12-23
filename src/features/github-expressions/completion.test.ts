import { CompletionContext, type CompletionSource } from "@codemirror/autocomplete";
import { languages } from "@codemirror/language-data";
import type { LanguageSupport } from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { beforeAll, describe, expect, it, onTestFinished } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { useProject } from "@/platform/project";
import { writtenNames } from "./completion";
import { expressionsExtension } from "./index";

const WORKFLOW = "/dev/acme-api/.github/workflows/release.yml";
const ACTION = "/dev/acme-api/.github/actions/setup/action.yml";

let yaml: LanguageSupport;
beforeAll(async () => {
  yaml = await languages.find((language) => language.name === "YAML")!.load();
});

function complete(marked: string, { path = WORKFLOW, explicit = false } = {}) {
  const pos = marked.indexOf("|>");
  const doc = marked.replace("|>", "");
  const context = { path, virtual: false } as EditorDocContext;
  const state = EditorState.create({ doc, extensions: [yaml, expressionsExtension(context)] });
  const [source] = state.languageDataAt<CompletionSource>("openideaCompletion", pos);
  const result = source?.(new CompletionContext(state, pos, explicit));
  if (!result || result instanceof Promise) return null;
  return {
    options: result.options,
    labels: result.options.map((option) => option.label),
    typed: doc.slice(result.from, pos),
    to: result.to,
  };
}

const offered = (marked: string, options?: { path?: string; explicit?: boolean }) =>
  complete(marked, options)?.labels ?? null;

/** The contexts offered, without the functions. */
const contexts = (marked: string) =>
  complete(marked)?.options.flatMap((option) => (option.type === "function" ? [] : option.label)) ?? null;

const functions = (marked: string, path?: string) =>
  complete(marked, { path })?.options.flatMap((option) => (option.type === "function" ? option.label : [])) ?? null;

/** The text after the function `name` is chosen at the last `|>`, with every caret as `|>`. */
function accept(marked: string, name: string) {
  const parts = marked.split("|>");
  const doc = parts.join("");
  const carets = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("").length);
  const pos = carets.at(-1)!;
  const { options, typed } = complete(`${doc.slice(0, pos)}|>${doc.slice(pos)}`)!;
  const selection = EditorSelection.create(
    carets.map((caret) => EditorSelection.cursor(caret)),
    carets.length - 1,
  );
  const extensions = EditorState.allowMultipleSelections.of(true);
  const view = new EditorView({ state: EditorState.create({ doc, selection, extensions }) });
  const option = options.find(({ label }) => label === name)!;
  if (typeof option.apply === "function") option.apply(view, option, pos - typed.length, pos);
  const { state } = view;
  view.destroy();
  return state.selection.ranges.reduceRight(
    (text, { head }) => `${text.slice(0, head)}|>${text.slice(head)}`,
    state.doc.toString(),
  );
}

const release = (expression: string) => `
on:
  workflow_dispatch:
    inputs:
      channel: { type: string }
  workflow_call:
    inputs:
      dry-run:
        type: boolean
    secrets:
      SIGNING_KEY:
        required: true
env:
  REGISTRY: ghcr.io
jobs:
  build:
    runs-on: ubuntu-latest
    outputs:
      version: \${{ steps.meta.outputs.version }}
      "digest": \${{ steps.push.outputs.digest }}
    steps:
      - run: make
  lint:
    runs-on: ubuntu-latest
    steps: []
  publish:
    needs: [build]
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
        node: [22, 24]
        include:
          - os: windows-latest
            experimental: true
    services:
      postgres:
        image: postgres
    env:
      JOB_VAR: 1
    steps:
      - uses: actions/checkout@v4
      - id: meta
        run: |
          echo "version=1.2.3" >> "$GITHUB_OUTPUT"
          echo "SEEN=1" >> "$GITHUB_ENV"
      - name: Publish
        id: publish
        env:
          STEP_VAR: 1
        run: |
          echo start
          ${expression}
      - id: notify
        run: echo done
`;

describe("properties", () => {
  const cases: Array<[string, string, string[]]> = [
    [
      "variables of the workflow, the job, the step and the steps above",
      "env.",
      ["REGISTRY", "JOB_VAR", "STEP_VAR", "SEEN"],
    ],
    ["inputs of both events", "inputs.", ["channel", "dry-run"]],
    ["secrets the workflow is called with", "secrets.", ["GITHUB_TOKEN", "SIGNING_KEY"]],
    ["the steps above", "steps.", ["meta"]],
    ["what a step has", "steps.meta.", ["conclusion", "outcome", "outputs"]],
    ["outputs a script writes", "steps.meta.outputs.", ["version"]],
    ["the jobs this one needs", "needs.", ["build"]],
    ["what a needed job has", "needs.build.", ["outputs", "result"]],
    ["the outputs of a needed job", "needs.build.outputs.", ["version", "digest"]],
    ["matrix keys, with the ones include adds", "matrix.", ["os", "node", "experimental"]],
    ["service containers", "job.services.", ["postgres"]],
    ["what a service container has", "job.services.postgres.", ["id", "network", "ports"]],
    ["the event of a manual run", "github.event.", ["inputs"]],
    ["its inputs", "github.event.inputs.", ["channel"]],
    ["strategy", "strategy.", ["fail-fast", "job-index", "job-total", "max-parallel"]],
    ["names in brackets", "needs['build'].outputs.", ["version", "digest"]],
    ["names in any case", "Needs.BUILD.Outputs.", ["version", "digest"]],
  ];
  it.each(cases)("%s: %s", (_, reference, names) => {
    expect(offered(release(`echo \${{ ${reference}|> }}`))).toEqual(names);
  });

  it("completes in the middle of an expression by what is before the caret", () => {
    const result = complete(
      release("echo ${{ format('{0}}}', github.sha) && env.REG|>ISTRY == 'x' }} ${{ github.ref }}"),
    )!;
    expect(result.typed).toBe("REG");
    expect(result.labels).toContain("REGISTRY");
    expect(result.to).toBeUndefined();
  });

  it("completes before the closing braces are typed", () => {
    expect(offered(release("echo ${{ steps.|>"))).toEqual(["meta"]);
  });

  it("offers nothing for what the file does not say", () => {
    for (const reference of ["steps.gone.outputs.", "needs.lint.outputs.", "vars.", "needs.*.", "github.sha.", "foo."])
      expect(offered(release(`echo \${{ ${reference}|> }}`)), reference).toBeNull();
  });

  it("reads one needed job, a list of them, and an anchor before them", () => {
    const text = (needs: string) =>
      `jobs:\n  a: {}\n  b: {}\n  c:\n    needs: ${needs}\n    if: needs.|>\n    runs-on: x\n`;
    expect(offered(text("a"))).toEqual(["a"]);
    expect(offered(text("'a'"))).toEqual(["a"]);
    expect(offered(text("\n      - a\n      - b"))).toEqual(["a", "b"]);
    expect(offered(text("&deps [a, b]"))).toEqual(["a", "b"]);
    expect(offered("jobs:\n  c:\n    if: needs.|>\n")).toBeNull();
  });

  it("leaves out the variables of the env: the expression is in", () => {
    const text = "env:\n  A: 1\njobs:\n  j:\n    steps:\n      - env:\n          B: 1\n          C: ${{ env.|> }}\n";
    expect(offered(text)).toEqual(["A"]);
  });

  it("offers all the steps in the outputs of their job", () => {
    const text = "jobs:\n  j:\n    outputs:\n      v: ${{ steps.|> }}\n    steps:\n      - id: a\n      - id: 'b'\n";
    expect(offered(text)).toEqual(["a", "b"]);
  });

  it("offers a reusable workflow's jobs in its outputs", () => {
    const text = (reference: string) =>
      `on:\n  workflow_call:\n    outputs:\n      v:\n        value: \${{ ${reference}|> }}\njobs:\n  j:\n    outputs:\n      out: 1\n`;
    expect(offered(text("jobs."))).toEqual(["j"]);
    expect(offered(text("jobs.j.outputs."))).toEqual(["out"]);
    expect(offered(text("needs."))).toBeNull();
  });
});

describe("contexts", () => {
  it("offers the ones GitHub allows at the place", () => {
    expect(contexts("run-name: ${{ g|> }}")).toEqual(["github", "inputs", "vars"]);
    expect(contexts("env:\n  A: ${{ s|> }}")).toEqual(["github", "inputs", "vars", "secrets"]);
    expect(contexts("jobs:\n  j:\n    if: n|>")).toEqual(["github", "inputs", "vars", "needs"]);
    const step = (key: string) => offered(`jobs:\n  j:\n    steps:\n      - ${key}: \${{ s|> }}`);
    expect(step("if")).not.toContain("secrets");
    expect(step("if")).toContain("steps");
    expect(step("name")).toContain("secrets");
    expect(step("uses")).toBeNull();
    expect(contexts("jobs:\n  j:\n    runs-on: ${{ s|> }}")).toEqual([
      "github",
      "inputs",
      "vars",
      "needs",
      "strategy",
      "matrix",
    ]);
    expect(offered("jobs:\n  j:\n    runs-on: ${{ steps.|> }}\n    steps:\n      - id: a")).toBeNull();
  });

  it("offers them without a typed letter only on request", () => {
    for (const text of [
      "run-name: ${{ |> }}",
      "run-name: ${{|>",
      "jobs:\n  j:\n    if: |>",
      "jobs:\n  j:\n    if: github.ref == |>",
    ]) {
      expect(offered(text), text).toBeNull();
      expect(offered(text, { explicit: true }), text).toContain("github");
    }
  });

  it("reads an if: with and without ${{ }}", () => {
    const step = (value: string) => offered(`jobs:\n  j:\n    steps:\n      - if: ${value}\n        run: x\n`);
    for (const value of [
      "runner.|>",
      "always() && runner.|>",
      "${{ runner.|> }}",
      '"runner.|>"',
      "|\n          runner.|>",
    ])
      expect(step(value), value).toContain("os");
    expect(step("${{ true }} runner.|>")).toBeNull();
    expect(offered("runs:\n  steps:\n    - if: runner.|>", { path: ACTION })).toContain("os");
  });

  it("takes an input or a variable named if for text", () => {
    for (const key of ["with", "env"])
      expect(offered(`jobs:\n  j:\n    steps:\n      - ${key}:\n          if: github.|>\n`), key).toBeNull();
  });

  it("offers nothing outside an expression", () => {
    const outside = [
      "run-name: github.|>",
      "run-name: ${{ github.sha }} github.|>",
      "run-name: ${{ 'github.|>' }}",
      "run-name: a # ${{ github.|> }}",
      "# ${{ github.|> }}",
      "run-name: '${{ github.sha }}' |>",
      "${{ github.|> }}: a",
      'on:\n  push:\n    branches: ["${{ github.|> }}"]',
      "jobs:\n  j:\n    if: true # github.|>",
    ];
    for (const text of outside) expect(offered(text, { explicit: true }), text).toBeNull();
  });
});

describe("functions", () => {
  const ANYWHERE = ["case", "contains", "endsWith", "format", "fromJSON", "join", "startsWith", "toJSON"];
  const STATUS = ["always", "cancelled", "failure", "success"];
  const inStep = (key: string) => functions(`jobs:\n  j:\n    steps:\n      - ${key}: \${{ s|> }}`);

  it("offers the status checks only in an if:", () => {
    expect(functions("jobs:\n  j:\n    if: s|>")).toEqual([...ANYWHERE, ...STATUS]);
    expect(inStep("if")).toEqual([...ANYWHERE, "hashFiles", ...STATUS]);
    expect(functions("runs:\n  steps:\n    - if: s|>", ACTION)).toEqual([...ANYWHERE, "hashFiles", ...STATUS]);
  });

  it("offers hashFiles only where the runner has the files", () => {
    for (const key of ["name", "run", "continue-on-error", "timeout-minutes", "working-directory"])
      expect(inStep(key), key).toEqual([...ANYWHERE, "hashFiles"]);
    for (const key of ["with", "env"]) {
      const step = `jobs:\n  j:\n    steps:\n      - ${key}:\n          if: \${{ s|> }}`;
      expect(functions(step), key).toEqual([...ANYWHERE, "hashFiles"]);
    }
    for (const text of [
      "run-name: ${{ s|> }}",
      "jobs:\n  j:\n    runs-on: ${{ s|> }}",
      "jobs:\n  j:\n    env:\n      A: ${{ s|> }}",
      "jobs:\n  j:\n    outputs:\n      a: ${{ s|> }}",
    ])
      expect(functions(text), text).toEqual(ANYWHERE);
    expect(functions("inputs:\n  a:\n    default: ${{ s|> }}", ACTION)).toEqual([...ANYWHERE, "hashFiles"]);
    expect(functions("outputs:\n  a:\n    value: ${{ s|> }}", ACTION)).toEqual(ANYWHERE);
  });

  it("offers them in arguments and after operators, not as properties", () => {
    const condition = (value: string) => functions(`jobs:\n  j:\n    if: ${value}`);
    for (const value of ["github.ref == f|>", "github.ref && !c|>", "contains(f|>", "contains(github.ref, f|>)"])
      expect(condition(value), value).toContain("format");
    for (const value of ["github.f|>", "contains('f|>')", "needs.f|>"])
      expect(condition(value) ?? [], value).toEqual([]);
    expect(inStep("uses")).toBeNull();
  });

  it("puts the caret between the parentheses, or after them when there are no parameters", () => {
    const at = (value: string) => `jobs:\n  j:\n    if: ${value}`;
    expect(accept(at("cont|> && true"), "contains")).toBe(at("contains(|>) && true"));
    expect(accept(at("${{ !canc|> }}"), "cancelled")).toBe(at("${{ !cancelled()|> }}"));
  });

  it("completes at every caret after the same text", () => {
    const jobs = (a: string, b: string, c: string) =>
      `jobs:\n  a:\n    name: x${a}\n  b:\n    if: ${b}\n  c:\n    if: ${c}`;
    expect(accept(jobs("|>", "cont|>", "cont|>"), "contains")).toBe(jobs("|>", "contains(|>)", "contains(|>)"));
    expect(accept(jobs("", "cont|>(a, b)", "cont|>"), "contains")).toBe(jobs("", "contains|>(a, b)", "contains(|>)"));
  });

  it("replaces the selected text", () => {
    const doc = "jobs:\n  j:\n    if: github.ref == foo";
    const from = doc.indexOf("foo");
    const option = complete(doc.replace("foo", "|>foo"), { explicit: true })!.options.find(
      ({ label }) => label === "format",
    )!;
    const view = new EditorView({ state: EditorState.create({ doc, selection: { anchor: from, head: doc.length } }) });
    if (typeof option.apply === "function") option.apply(view, option, from, from);
    expect(view.state.doc.toString()).toBe(doc.replace("foo", "format()"));
    expect(view.state.selection.main.head).toBe(from + "format(".length);
    view.destroy();
  });

  it("adds no parentheses when Settings turn them off", () => {
    const { settings } = useProject.getState();
    onTestFinished(() => useProject.setState({ settings }));
    useProject.setState({ settings: { editor: { completion: { insertParentheses: false } } } as never });
    expect(accept("jobs:\n  j:\n    if: cont|>", "contains")).toBe("jobs:\n  j:\n    if: contains|>");
  });

  it("adds no parentheses before a call or the rest of a name", () => {
    const at = (value: string) => `jobs:\n  j:\n    if: ${value}`;
    expect(accept(at("starts|>(github.ref, 'v')"), "endsWith")).toBe(at("endsWith|>(github.ref, 'v')"));
    expect(accept(at("starts|> (github.ref, 'v')"), "endsWith")).toBe(at("endsWith|> (github.ref, 'v')"));
    expect(accept(at("al|>ways()"), "always")).toBe(at("always|>ways()"));
  });
});

describe("files", () => {
  const action = (expression: string) => `
inputs:
  node-version:
    default: "24"
outputs:
  hit:
    value: \${{ steps.cache.outputs.hit }}
runs:
  using: composite
  steps:
    - id: cache
      shell: pwsh
      run: |
        "hit=true" >> $env:GITHUB_OUTPUT
    - run: ${expression}
      shell: bash
`;

  it("reads a composite action", () => {
    const at = (expression: string) => offered(action(expression), { path: ACTION });
    expect(at("${{ inputs.|> }}")).toEqual(["node-version"]);
    expect(at("${{ steps.|> }}")).toEqual(["cache"]);
    expect(at("${{ steps.cache.outputs.|> }}")).toEqual(["hit"]);
    expect(at("${{ s|> }}")).not.toContain("secrets");
    expect(
      offered("runs:\n  steps:\n    - id: a\noutputs:\n  o:\n    value: ${{ steps.|> }}", { path: ACTION }),
    ).toEqual(["a"]);
  });

  it("leaves other files alone", () => {
    expect(offered("run-name: ${{ github.|> }}", { path: "/dev/acme-api/.github/dependabot.yml" })).toBeNull();
    expect(offered("run-name: ${{ github.|> }}", { path: "/dev/acme-api/ci.yml" })).toBeNull();
  });

  it("reads an unfinished file", () => {
    expect(offered("jobs:\n  j:\n    steps:\n      - id: a\n      - run: ${{ steps.|>\n      - \n  k")).toEqual(["a"]);
  });
});

describe("writtenNames", () => {
  const cases: Array<[string, string, string[]]> = [
    ["echo and printf", "echo a=1 >> $GITHUB_OUTPUT\nprintf 'b=%s\\n' x >> \"$GITHUB_OUTPUT\"", ["a", "b"]],
    ["a value on several lines", 'echo "notes<<EOF" >> $GITHUB_OUTPUT', ["notes"]],
    ["a group", '{\n  echo "a=1"\n  echo "b=2"\n} >> "$GITHUB_OUTPUT"\necho "c=3"', ["a", "b"]],
    ["a group on one line", "{ echo a=1; echo b=2; } >> $GITHUB_OUTPUT", ["a", "b"]],
    ["a group for another file", "{\n  echo a=1\n} >> $GITHUB_ENV\necho b=1 >> $GITHUB_OUTPUT", ["b"]],
    [
      "a group with another one in a condition",
      '{\n  if a || { b; }; then\n    echo "a=1"\n  fi\n} >> "$GITHUB_OUTPUT"',
      ["a"],
    ],
    ["a group piped to tee", '{ echo "a=1"; } | tee -a $GITHUB_OUTPUT\necho b=1 >> $GITHUB_OUTPUT', ["a", "b"]],
    ["a line that writes inside a group", "{\n  echo a=1 >> $GITHUB_OUTPUT\n}", ["a"]],
    ["JSON before it", 'cat > c.json <<EOF\n{"k": 1}\n{\n  "k": 1\n}\nEOF\necho a=1 >> $GITHUB_OUTPUT', ["a"]],
    ["tee", "echo a=1 | tee -a $GITHUB_OUTPUT", ["a"]],
    ["PowerShell", 'Write-Output "a=1" >> $env:GITHUB_OUTPUT\n"b=2" | Out-File $env:GITHUB_OUTPUT -Append', ["a", "b"]],
    ["a comment", "# echo a=1 >> $GITHUB_OUTPUT", []],
  ];
  it.each(cases)("%s", (_, script, names) => expect(writtenNames(script, "GITHUB_OUTPUT")).toEqual(names));
});
