import { CompletionContext, type CompletionSource } from "@codemirror/autocomplete";
import { languages } from "@codemirror/language-data";
import type { LanguageSupport } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { beforeAll, describe, expect, it } from "vitest";
import type { EditorDocContext } from "@/editor/api";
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
    labels: result.options.map((option) => option.label),
    typed: doc.slice(result.from, pos),
    to: result.to,
  };
}

const offered = (marked: string, options?: { path?: string; explicit?: boolean }) =>
  complete(marked, options)?.labels ?? null;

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
    expect(offered("run-name: ${{ g|> }}")).toEqual(["github", "inputs", "vars"]);
    expect(offered("env:\n  A: ${{ s|> }}")).toEqual(["github", "inputs", "vars", "secrets"]);
    expect(offered("jobs:\n  j:\n    if: n|>")).toEqual(["github", "inputs", "vars", "needs"]);
    const step = (key: string) => offered(`jobs:\n  j:\n    steps:\n      - ${key}: \${{ s|> }}`);
    expect(step("if")).not.toContain("secrets");
    expect(step("if")).toContain("steps");
    expect(step("name")).toContain("secrets");
    expect(step("uses")).toBeNull();
    expect(offered("jobs:\n  j:\n    runs-on: ${{ s|> }}")).toEqual([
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
