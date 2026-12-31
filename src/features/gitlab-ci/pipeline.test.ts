import type { Language } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { nameCompletion, pipelineOf, referenceAt, targetAt, yamlScalar } from "./pipeline";

let yaml: Language;
beforeAll(async () => {
  yaml = (await languages.find((l) => l.name === "YAML")!.load()).language;
});
const parse = (text: string) => yaml.parser.parse(text);

/** Splits `text` at the `|` caret. */
function caret(marked: string) {
  const pos = marked.indexOf("|");
  return { pos, text: marked.slice(0, pos) + marked.slice(pos + 1) };
}

function reference(marked: string) {
  const { pos, text } = caret(marked);
  const found = referenceAt(parse(text), pos, (from, to) => text.slice(from, to));
  if (found) expect(text.slice(found.from, found.to)).toBe(found.name);
  return found && `${found.kind} ${found.name}`;
}

/** The text of the line the target is on. */
function target(marked: string) {
  const { pos, text } = caret(marked);
  const found = targetAt(parse(text), pos, (from, to) => text.slice(from, to));
  if (!found) return null;
  return text.slice(text.lastIndexOf("\n", found.from) + 1).split("\n")[0];
}

function complete(marked: string) {
  const { pos, text } = caret(marked);
  const found = nameCompletion(parse, text, pos);
  return found && { replaced: text.slice(found.from, found.to), names: found.names };
}

describe("pipelineOf", () => {
  it("finds jobs and stages and skips the other top-level keywords", () => {
    const text = [
      "spec:",
      "  inputs: {}",
      "---",
      "stages: # in order",
      "  - build # first",
      '  - "end to end"',
      "default:",
      "  image: x",
      "variables: { A: b }",
      ".base: &base",
      "  script: |",
      "    fake: job",
      "build:linux:",
      "  <<: *base",
      "'say hi':",
      "  script: x",
      "pages: &pages",
      "  script: x",
    ].join("\n");
    const { jobs, stages } = pipelineOf(parse(text), (from, to) => text.slice(from, to));
    expect([...jobs.keys()]).toEqual([".base", "build:linux", "say hi", "pages"]);
    expect([...stages!.keys()]).toEqual(["build", "end to end"]);
  });

  it("tells a file without stages from one with an empty list", () => {
    const stages = (text: string) => pipelineOf(parse(text), (from, to) => text.slice(from, to)).stages;
    expect(stages("a:\n  script: x\n")).toBeNull();
    expect(stages("stages: []\n")).toEqual(new Map());
    expect(stages("stages: [a, b]\n")?.size).toBe(2);
  });
});

describe("referenceAt", () => {
  it.each([
    ["a stage", "a:\n  stage: bu|ild # c", "stage build"],
    ["a stage before its first letter", "a:\n  stage: |build", "stage build"],
    ["a stage after its last letter", "a:\n  stage: build|", "stage build"],
    ["needs in a flow list", "a:\n  needs: [x, 'y |z']", "job y z"],
    ["needs in a list at the key's column", "a:\n  needs:\n  - b|:c # d", "job b:c"],
    ["a need with options", "a:\n  needs:\n    - job: b|\n      optional: true", "job b"],
    ["needs of a rule", "a:\n  rules:\n    - if: $X\n      needs: [b|]", "job b"],
    ["a need with options of a rule", "a:\n  rules:\n    - needs:\n        - job: b|", "job b"],
    ["dependencies", "a:\n  dependencies: [b|]", "job b"],
    ["extends", "a:\n  extends: .b|", "template .b"],
    ["extends in a list", "a:\n  extends:\n    - .b|", "template .b"],
    ["extends with an anchor", "a:\n  extends: &e .b|", "template .b"],
    ["on_stop", "a:\n  environment:\n    name: x\n    on_stop: b|", "job b"],
    ["a job in braces", "a: { needs: [b|] }", "job b"],
    ["!reference", "a:\n  script:\n    - !reference [.b|, script]\n    - x", "template .b"],
    ["!reference as a whole value", "a:\n  rules: !reference [.b|, rules]", "template .b"],
    ["!reference outside a job", "default:\n  before_script:\n    - !reference [.b|, script]", "template .b"],
  ])("reads %s", (_, text, expected) => expect(reference(text)).toBe(expected));

  it.each([
    ["a key", "a:\n  sta|ge: build"],
    ["a job's name", "a|:\n  stage: build"],
    ["a comment", "a:\n  stage: build # bui|ld"],
    ["the key of a !reference", "a:\n  script: !reference [.b, scr|ipt]"],
    ["another tag", "a:\n  script: !other [.b|, script]"],
    ["the job of another pipeline", "a:\n  needs:\n    - pipeline: $P\n      job: b|"],
    ["the job of another project", "a:\n  needs:\n    - job: b|\n      project: g/p\n      ref: main"],
    ["options of a need", "a:\n  needs:\n    - job: b\n      optional: tr|ue"],
    ["needs that is no list", "a:\n  needs: b|"],
    ["the same keys deeper", "a:\n  variables:\n    stage: b|"],
    ["the same keys of default", "default:\n  stage: b|"],
    ["script", "a:\n  script:\n    - b|"],
    ["the stages", "stages: [b|]"],
  ])("reads nothing in %s", (_, text) => expect(reference(text)).toBeNull());
});

describe("targetAt", () => {
  const text = "stages: [build, test]\n.b:\n  x: 1\nbuild:\n  stage: test\n";

  it.each([
    ["a stage, not the job of that name", `${text}a:\n  stage: bui|ld`, "stages: [build, test]"],
    ["a job, not the stage of that name", `${text}a:\n  needs: [bui|ld]`, "build:"],
    ["a hidden job", `${text}a:\n  extends: .|b`, ".b:"],
    ["the last job of a name", `${text}build: # again\n  x: 1\na:\n  needs: [bui|ld]`, "build: # again"],
    ["a job with an escape", "'it''s ok':\n  x: 1\na:\n  needs: [\"it's |ok\"]", "'it''s ok':"],
    ["a job with a backslash", '"a\\\\b":\n  x: 1\na:\n  extends: a|\\b', '"a\\\\b":'],
    ["a quoted job", `"x y":\n  x: 1\na:\n  needs: [x| y]`, '"x y":'],
  ])("finds %s", (_, marked, line) => expect(target(marked)).toBe(line));

  it("finds nothing for names the file does not declare", () => {
    expect(target(`${text}a:\n  needs: [Bui|ld]`)).toBeNull();
    expect(target("a:\n  stage: bui|ld")).toBeNull();
    expect(target("a:\n  stage: $[[ inputs.st|age ]]")).toBeNull();
  });
});

describe("nameCompletion", () => {
  const jobs = "\n.base:\n  script: x\nbuild:\n  script: x\nlint:\n  script: x\n";

  it.each([
    ["an empty flow list", `a:\n  needs: [|]${jobs}`, "", ["build", "lint"]],
    ["an unclosed flow list", `a:\n  needs: [|${jobs}`, "", ["build", "lint"]],
    ["an unclosed list before other keys", `a:\n  needs: [build, |\n  stage: test${jobs}`, "", ["lint"]],
    ["an empty item", `a:\n  needs:\n    - build\n    - |${jobs}`, "", ["lint"]],
    ["job:", `a:\n  needs:\n    - job: |${jobs}`, "", ["build", "lint"]],
    ["the middle of a name", `a:\n  needs: [bu|ild, lint]${jobs}`, "build", ["build"]],
    ["the start of a name", `a:\n  needs: [|build]${jobs}`, "build", ["build", "lint"]],
    ["a new item before others", `a:\n  needs: [bu| lint]${jobs}`, "bu", ["build", "lint"]],
    ["a new line before others", `a:\n  needs: [\n    bu|\n    lint,\n  ]${jobs}`, "bu", ["build", "lint"]],
    ["a name with a space", `a:\n  extends: li|nt job${jobs}`, "lint job", [".base", "build", "lint"]],
    ["a quoted name with a space", `a:\n  needs: ['li|nt job']${jobs}`, "lint job", ["build", "lint"]],
    ["a word before other text", `a:\n  needs: [build|-old]${jobs}`, "build", ["build", "lint"]],
    ["a name that ends in x", `a:\n  needs: [linu|]\nlinux:\n  script: x`, "linu", ["linux"]],
    [
      "!reference next to commands",
      `a:\n  script:\n    - build\n    - !reference [|, x]${jobs}`,
      "",
      [".base", "build", "lint"],
    ],
    ["braces", `a:\n  needs:\n    - { job: bu| }${jobs}`, "bu", ["build", "lint"]],
    ["quotes with a space in an unclosed flow list", `a:\n  needs: ["li|nt job"${jobs}`, "lint job", ["build", "lint"]],
    ["a name in an unclosed flow list", `a:\n  needs: [bu|ild${jobs}`, "build", ["build", "lint"]],
    ["quotes in an unclosed flow list", `a:\n  needs: ["bu|"${jobs}`, "bu", ["build", "lint"]],
    ["an unclosed quote in a list", `a:\n  needs: ["bu|]${jobs}`, "bu", ["build", "lint"]],
    ["an unclosed quote in an unclosed list", `a:\n  needs: ['bu|${jobs}`, "bu", ["build", "lint"]],
    ["an unclosed quote before other items", `a:\n  needs: ["bu|, "lint"]${jobs}`, "bu", ["build"]],
    ["an unclosed quote above other jobs", `a:\n  extends: "bu|\n  stage: x${jobs}`, "bu", [".base", "build", "lint"]],
    [
      "!reference before a key named like a job",
      `a:\n  x: !reference [|, build]${jobs}`,
      "",
      [".base", "build", "lint"],
    ],
    ["a stage with an anchor", `stages:\n  - &s one\n  - two\na:\n  stage: |`, "", [".pre", "one", "two", ".post"]],
    ["an unclosed quote", `build:\n  script: x\na:\n  extends: "b|`, "b", ["build"]],
    ["quotes", `a:\n  needs: ["bu|"]${jobs}`, "bu", ["build", "lint"]],
    ["extends", `a:\n  extends: |${jobs}`, "", [".base", "build", "lint"]],
    ["!reference", `a:\n  script:\n    - !reference [.b|]${jobs}`, ".b", [".base", "build", "lint"]],
    ["dependencies", `a:\n  dependencies: [|]${jobs}`, "", ["build", "lint"]],
    ["a stage", `stages: [one, two]\na:\n  stage: |${jobs}`, "", [".pre", "one", "two", ".post"]],
    ["a stage of a file without stages", `a:\n  stage: t|${jobs}`, "t", [".pre", "build", "test", "deploy", ".post"]],
    ["a stage with a line below", `stages: [one]\na:\n  stage: |\n  script: x`, "", [".pre", "one", ".post"]],
  ])("offers names in %s", (_, text, replaced, names) => expect(complete(text)).toEqual({ replaced, names }));

  it.each([
    ["a comment", `a:\n  needs: [build] # |${jobs}`],
    ["a value in front of a key", `a:\n  stage: te|script: x\n  tags: [q]${jobs}`],
    ["unclosed braces", `build:\n  script: x\na:\n  needs:\n    - { job: bu|${jobs}`],
    ["after a list", `a:\n  needs: [build]|${jobs}`],
    ["a key", `a:\n  |${jobs}`],
    ["needs without a list", `a:\n  needs: |${jobs}`],
    ["another value", `a:\n  image: |${jobs}`],
    ["an unclosed list of something else", `a:\n  tags: [|${jobs}`],
  ])("offers nothing in %s", (_, text) => expect(complete(text)).toBeNull());
});

it.each([".inf", ".NaN", "+.INF", "0b101", "0b10_01", "0x1_A", "+0xFF"])(
  "keeps %s a string when completing a GitLab CI reference",
  (name) => {
    expect(parseYaml(`extends: ${yamlScalar(name)}`, { version: "1.1" })).toEqual({ extends: name });
  },
);

it("quotes names YAML would read as something else", () => {
  for (const name of ["build", ".base", ".info", "0build", "build:linux", "test 1/3", "a#b", "it's", "v1.2-rc"])
    expect(yamlScalar(name)).toBe(name);
  for (const name of ["a, b", "a: b", "a #b", "[a]", "- a", "&a", "*a", "true", "1.10", "a:"])
    expect(yamlScalar(name)).toBe(`'${name}'`);
  expect(yamlScalar("it's: b")).toBe("'it''s: b'");
  expect(yamlScalar("it's", "'")).toBe("it''s");
  expect(yamlScalar('a "b"', '"')).toBe('a \\"b\\"');
});
