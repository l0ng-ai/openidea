import type { LanguageSupport } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { CONTRIBUTED_DEFINITION, contributedAt, type ContributedDefinition, type EditorDocContext } from "@/editor/api";
import { expressionsExtension } from "./index";

const { openFile } = vi.hoisted(() => ({
  openFile: vi.fn((_path: string, _options: { selection: Record<string, number> }) => Promise.resolve()),
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<object>()),
  maybeEditorService: () => ({ openFile }),
}));

const WORKFLOW = "/dev/acme-api/.github/workflows/release.yml";
const ACTION = "/dev/acme-api/.github/actions/setup/action.yml";

let yaml: LanguageSupport;
beforeAll(async () => {
  yaml = await languages.find((language) => language.name === "YAML")!.load();
});

/** Go to Declaration at `|>`: the target's line with the selected text in `«…»`, or null. */
function declaration(marked: string, path = WORKFLOW): string | null {
  openFile.mockClear();
  const pos = marked.indexOf("|>");
  const doc = marked.replace("|>", "");
  const extensions = [yaml, expressionsExtension({ path, virtual: false } as EditorDocContext)];
  const view = new EditorView({ state: EditorState.create({ doc, extensions }) });
  const definition = contributedAt<ContributedDefinition>(view.state, CONTRIBUTED_DEFINITION, pos);
  const eligible = definition?.canHandle!(view.state, pos) ?? false;
  const handled = definition?.(view, pos) ?? false;
  const reference = definition?.referenceAt!(view.state, pos) ?? null;
  view.destroy();
  expect(eligible).toBe(handled);
  expect(!!reference).toBe(handled);
  if (!handled) return null;
  expect(openFile.mock.calls[0]![0]).toBe(path);
  const { line, col, endLine, endCol } = openFile.mock.calls[0]![1].selection;
  expect(endLine).toBe(line);
  const text = doc.split("\n")[line!]!;
  return `${text.slice(0, col)}«${text.slice(col, endCol)}»${text.slice(endCol)}`.trim();
}

const release = (expression: string) => `
on:
  workflow_dispatch:
    inputs:
      version: { type: string }
  workflow_call:
    inputs:
      channel: { type: string }
    secrets:
      npm-token: { required: true }
env:
  REGION: eu
  LEVEL: workflow
jobs:
  build:
    outputs:
      tag: x
    steps:
      - run: true
  publish:
    needs: [build]
    env:
      LEVEL: job
      STAGE: job
    services:
      redis: { image: redis }
    strategy:
      matrix:
        os: [ubuntu-latest]
        include:
          - os: windows-latest
            shell: pwsh
    steps:
      - id: "meta"
        run: |
          version=$(cat VERSION)
          echo "version=$version" >> "$GITHUB_OUTPUT"
          {
            echo "notes<<EOF"
            echo EOF
          } >> "$GITHUB_OUTPUT"
          echo "STAGE=script" >> "$GITHUB_ENV"
      - env:
          LEVEL: step
          OTHER: \${{ env.LEVEL }}
        run: echo \${{ ${expression} }}
      - id: last
        run: echo "STAGE=late" >> "$GITHUB_ENV"
`;

describe("Go to Declaration in a workflow expression", () => {
  it.each([
    ["steps.me|>ta.outcome", '- id: "«meta»"'],
    ["steps.|>META.outcome", '- id: "«meta»"'],
    ["steps.meta|>.outcome", '- id: "«meta»"'],
    ["steps.meta.outputs.ver|>sion", 'echo "«version»=$version" >> "$GITHUB_OUTPUT"'],
    ["steps.meta.outputs.no|>tes", 'echo "«notes»<<EOF"'],
    ["needs.bu|>ild.result", "«build»:"],
    ["needs.build.outputs.t|>ag", "«tag»: x"],
    ["needs['build'].outputs.t|>ag", "«tag»: x"],
    ["inputs.ver|>sion", "«version»: { type: string }"],
    ["inputs.chan|>nel", "«channel»: { type: string }"],
    ["github.event.inputs.ver|>sion", "«version»: { type: string }"],
    ["secrets.npm-|>token", "«npm-token»: { required: true }"],
    ["matrix.o|>s", "«os»: [ubuntu-latest]"],
    ["matrix.sh|>ell", "«shell»: pwsh"],
    ["job.services.re|>dis.id", "«redis»: { image: redis }"],
    ["env.REG|>ION", "«REGION»: eu"],
    ["format('{0}', needs.bu|>ild.result)", "«build»:"],
  ])("%s", (expression, target) => {
    expect(declaration(release(expression))).toBe(target);
  });

  it("resolves escaped workflow keys while selecting their original spelling", () => {
    const workflow = release("env.REG|>ION");
    expect(declaration(workflow.replace("REGION: eu", '"REG\\u0049ON": eu'))).toBe('"«REG\\u0049ON»": eu');
    expect(declaration(workflow.replace("env:\n  REGION", '"\\x65nv":\n  REGION'))).toBe("«REGION»: eu");
    expect(declaration(workflow.replace("REGION: eu", "'REG\\u0049ON': eu"))).toBeNull();
  });

  it("takes the env that applies: the step's, what an earlier step set, the job's", () => {
    expect(declaration(release("env.LE|>VEL"))).toBe("«LEVEL»: step");
    expect(declaration(release("env.ST|>AGE"))).toBe('echo "«STAGE»=script" >> "$GITHUB_ENV"');
    // Not the `env:` the expression is in.
    expect(declaration(release("1").replace("env.LEVEL", "env.LE|>VEL"))).toBe("«LEVEL»: job");
  });

  it("looks at what the steps set only where they have run", () => {
    const at = (key: string) =>
      declaration(
        release("1")
          .replace("redis }", "redis, env: { S: '${{ " + (key === "service" ? "env.ST|>AGE" : "1") + " }}' } }")
          .replace("    needs: [build]", `    outputs: { s: "\${{ ${key === "output" ? "env.ST|>AGE" : "1"} }}" }`),
      );
    expect(at("service")).toBe("«STAGE»: job");
    expect(at("output")).toBe('run: echo "«STAGE»=late" >> "$GITHUB_ENV"');
  });

  it("goes to the last of several writes", () => {
    const steps = (expression: string) =>
      `jobs:\n  a:\n    steps:\n      - id: v\n        run: |\n          echo "X=1" >> $GITHUB_ENV\n          echo "X=2" >> $GITHUB_ENV\n          echo "y=1" >> $GITHUB_OUTPUT\n          echo "y=2" >> $GITHUB_OUTPUT\n      - run: echo \${{ ${expression} }}\n`;
    expect(declaration(steps("env.|>X"))).toBe('echo "«X»=2" >> $GITHUB_ENV');
    expect(declaration(steps("steps.v.outputs.|>y"))).toBe('echo "«y»=2" >> $GITHUB_OUTPUT');
  });

  it("prefers the variable written in the same case", () => {
    const text = (name: string) =>
      `env:\n  REGION: eu\njobs:\n  a:\n    steps:\n      - env:\n          region: us\n        run: echo \${{ env.${name} }}\n`;
    expect(declaration(text("REG|>ION"))).toBe("«REGION»: eu");
    expect(declaration(text("reg|>ion"))).toBe("«region»: us");
    expect(declaration(text("Reg|>ion"))).toBe("«region»: us");
  });

  it.each([
    "ste|>ps.meta.outcome",
    "steps.meta.out|>come",
    "steps.meta.outputs.mis|>sing",
    "steps.mis|>sing.outcome",
    "needs.mis|>sing.outputs.tag",
    "matrix.incl|>ude",
    "github.s|>ha",
    "secrets.GITHUB_|>TOKEN",
    "'needs.bu|>ild'",
    "1 }} needs.bu|>ild ${{ 2",
  ])("nothing for %s", (expression) => {
    expect(declaration(release(expression))).toBeNull();
  });

  it("reads an if: without ${{ }}, and no other plain text", () => {
    const job = (line: string) => `jobs:\n  build:\n    steps: []\n  test:\n    needs: build\n    ${line}\n`;
    expect(declaration(job("if: needs.bu|>ild.result == 'success'"))).toBe("«build»:");
    expect(declaration(job("name: needs.bu|>ild.result"))).toBeNull();
    expect(declaration(job("# ${{ needs.bu|>ild.result }}"))).toBeNull();
  });

  it("follows the outputs of a reusable workflow to its jobs", () => {
    const text =
      "on:\n  workflow_call:\n    outputs:\n      tag:\n        value: ${{ jobs.build.outputs.t|>ag }}\n" +
      "jobs:\n  build:\n    outputs:\n      'tag': x\n";
    expect(declaration(text)).toBe("'«tag»': x");
  });

  it("reads an action file", () => {
    const action = (expression: string) =>
      `inputs:\n  node: { default: 24 }\noutputs:\n  dir:\n    value: \${{ steps.cache.outputs.dir }}\nruns:\n  using: composite\n  steps:\n    - id: cache\n      run: echo "dir=x" >> $GITHUB_OUTPUT\n    - run: echo \${{ ${expression} }}\n`;
    expect(declaration(action("inputs.no|>de"), ACTION)).toBe("«node»: { default: 24 }");
    expect(declaration(action("steps.ca|>che.outcome"), ACTION)).toBe("- id: «cache»");
    expect(declaration(action("1").replace("outputs.dir }}", "outputs.d|>ir }}"), ACTION)).toBe(
      'run: echo "«dir»=x" >> $GITHUB_OUTPUT',
    );
  });
});
