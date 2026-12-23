import { describe, expect, it } from "vitest";
import { needsCompletion, needsProblems, referenceAt, workflowJobs } from "./jobs";

const workflow = (...lines: string[]) => ["on: push", "jobs:", ...lines].join("\n");
/** Three jobs, with `needs` lines for the last one. */
const deploy = (...needs: string[]) =>
  workflow("  build:", "    runs-on: x", "  test:", "    runs-on: x", "  deploy:", ...needs, "    runs-on: x");

const needsOf = (text: string) =>
  workflowJobs(text)
    .at(-1)!
    .needs.map((need) => need.name);

describe("workflowJobs", () => {
  it.each([
    ["a name", ["    needs: build"], ["build"]],
    ["a quoted name", ["    needs: 'build'"], ["build"]],
    ["a name and a comment", ["    needs: build # first, [all]"], ["build"]],
    ["a name on the next line", ["    needs:", "      build"], ["build"]],
    ["a flow list", ["    needs: [build, \"test\" , 'x']"], ["build", "test", "x"]],
    ["an empty flow list", ["    needs: []"], []],
    [
      "a flow list over lines",
      ["    needs: [", "      build, # a ] in a comment", "", "      test", "    ]"],
      ["build", "test"],
    ],
    ["a block list", ["    needs:", "      - build", "      # and", "      - 'test' # last"], ["build", "test"]],
    ["a block list at the key's indent", ["    needs:", "    - build", "    - test"], ["build", "test"]],
    ["a comma outside a flow list", ["    needs: build, test"], ["build, test"]],
    ["an anchored list", ["    needs: &deps [build, test]"], ["build", "test"]],
    ["an anchored name", ["    needs: &dep build"], ["build"]],
    ["an anchor on the key's line", ["    needs: &deps", "      - build"], ["build"]],
    ["tagged values", ["    needs: !!seq [!!str 'build', test]"], ["build", "test"]],
    ["a flow list on the next line", ["    needs:", "      [build, test]"], ["build", "test"]],
    [
      "a flow list Prettier wrapped",
      ["    needs:", "      [", "        build,", "        test,", "      ]"],
      ["build", "test"],
    ],
    ["a block scalar", ["    needs: >-", "      build"], ["build"]],
    ["a name over lines", ["    needs: build", "      test"], ["build"]],
    ["an alias", ["    needs: *deps"], []],
    ["an expression", ["    needs: ${{ matrix.x }}"], []],
    ["nothing", ["    needs:"], []],
    ["an unfinished flow list", ["    needs: [build, te"], ["build", "te"]],
    ["a quoted key", ['    "needs": build'], ["build"]],
  ])("reads %s", (_, needs, expected) => {
    const text = deploy(...needs);
    expect(needsOf(text)).toEqual(expected);
    for (const { name, from, to } of workflowJobs(text).at(-1)!.needs) expect(text.slice(from, to)).toBe(name);
  });

  it("finds the jobs and nothing else", () => {
    const text = [
      "# jobs:",
      "env:",
      "  jobs: none",
      '"jobs": # all of them',
      "",
      "    # the first",
      "    build: &build",
      "        steps:",
      "        - run: |",
      "            needs: nothing",
      "            other:",
      "        - needs: nothing",
      "        outputs:",
      "            needs: nothing",
      "    'e2e-test':",
      "        needs: build",
      "    copy: *build",
      "defaults:",
      "    run:",
      "        needs: x",
    ].join("\n");
    const jobs = workflowJobs(text);
    expect(jobs.map((job) => [job.name, job.needs.map((need) => need.name)])).toEqual([
      ["build", []],
      ["e2e-test", ["build"]],
      ["copy", []],
    ]);
    for (const { name, from, to } of jobs) expect(text.slice(from, to)).toBe(name);
  });

  it("reads anchored, tagged and explicit job keys", () => {
    const text = workflow(
      "  &a build:",
      "    runs-on: x",
      "  !!str 'test':",
      "    needs: build",
      "  ? lint",
      "  : needs: x",
    );
    expect(workflowJobs(text).map((job) => text.slice(job.from, job.to))).toEqual(["build", "test", "lint"]);
    expect(needsProblems(workflowJobs(text)).undefined).toEqual([]);
  });

  it("does not read the keys of a job in braces", () => {
    const text = workflow(
      "  a: {",
      "    needs: b,",
      "    runs-on: x",
      "  }",
      "  b: { needs: x }",
      "  c:",
      "    needs: a",
    );
    expect(workflowJobs(text).map((job) => [job.name, job.needs.length])).toEqual([
      ["a", 0],
      ["b", 0],
      ["c", 1],
    ]);
  });

  it("has no jobs without a jobs section", () => {
    expect(workflowJobs("")).toEqual([]);
    expect(workflowJobs("on: push\njobs:")).toEqual([]);
    expect(workflowJobs("jobs: {}\nbuild:\n  needs: x")).toEqual([]);
  });
});

it("finds the reference at an offset, both ends included", () => {
  const text = deploy("    needs: [build, test]");
  const jobs = workflowJobs(text);
  const at = text.indexOf("test]");
  expect(referenceAt(jobs, at)?.name).toBe("test");
  expect(referenceAt(jobs, at + 4)?.name).toBe("test");
  expect(referenceAt(jobs, at - 1)).toBeUndefined();
  expect(referenceAt(jobs, text.indexOf("deploy"))).toBeUndefined();
});

describe("needsProblems", () => {
  const problems = (text: string) => {
    const { undefined: missing, cyclic } = needsProblems(workflowJobs(text));
    return {
      missing: missing.map((need) => need.name),
      cycles: cyclic.map((need) => need.cycle.replaceAll(" → ", " ")),
    };
  };
  const chain = (needs: Record<string, string>) =>
    workflow(...Object.entries(needs).flatMap(([job, names]) => [`  ${job}:`, `    needs: [${names}]`]));

  it("reports only names no job has, whatever their case", () => {
    expect(problems(deploy("    needs: [Build, tests, test]"))).toEqual({ missing: ["tests"], cycles: [] });
  });

  it("accepts jobs that share a dependency", () => {
    expect(problems(chain({ a: "", b: "a", c: "a", d: "b, c, a" }))).toEqual({ missing: [], cycles: [] });
  });

  it("reports a job that needs itself", () => {
    expect(problems(chain({ a: "a" })).cycles).toEqual(["a a"]);
  });

  it("reports every dependency of a cycle, and none that only leads to it", () => {
    expect(problems(chain({ a: "c", b: "a", c: "B", d: "a" })).cycles).toEqual(["a c b a", "b a c b", "c b a c"]);
  });

  it("leaves out jobs that wait for a cycle's jobs, before and after it", () => {
    expect(problems(chain({ start: "", a: "b, start", b: "a", end: "b", last: "end" })).cycles).toEqual([
      "a b a",
      "b a b",
    ]);
  });

  it("names the shortest way round", () => {
    expect(problems(chain({ a: "b", b: "c, a", c: "a" })).cycles).toEqual(["a b a", "b c a b", "b a b", "c a b c"]);
  });
});

describe("needsCompletion", () => {
  /** `|` is the caret. */
  const complete = (...needs: string[]) => {
    const marked = deploy(...needs);
    const text = marked.replace("|", "");
    const found = needsCompletion(text, workflowJobs(text), marked.indexOf("|"));
    return found && { replaced: text.slice(found.from, found.to), names: found.names };
  };

  it.each([
    ["after the key", ["    needs: |"], "", ["build", "test"]],
    ["in a name", ["    needs: bu|x # y"], "bux", ["build", "test"]],
    ["in quotes", ['    needs: "te|"'], "te", ["build", "test"]],
    ["in an empty flow list", ["    needs: [|]"], "", ["build", "test"]],
    ["after a listed job", ["    needs: [Build, |]"], "", ["test"]],
    ["before a listed job", ["    needs: [|, build]"], "", ["test"]],
    ["in an unfinished flow list", ["    needs: [build, t|"], "t", ["test"]],
    ["in a flow list over lines", ["    needs: [", "      build, # one", "      |", "    ]"], "", ["test"]],
    ["in a flow list on the next line", ["    needs:", "      [", "        build,", "        t|"], "t", ["test"]],
    ["in a block list", ["    needs:", "      - build", "      - |"], "", ["test"]],
    ["in a block list at the key's indent", ["    needs:", "    - te|", "    - build"], "te", ["test"]],
  ])("offers the other jobs %s", (_, needs, replaced, names) => {
    expect(complete(...needs)).toEqual({ replaced, names });
  });

  it.each([
    ["in the key", ["    nee|ds: build"]],
    ["right after the colon", ["    needs:|"]],
    ["after a finished name", ["    needs: build |"]],
    ["after a finished flow list", ["    needs: [build] |"]],
    ["after a flow list's name", ["    needs: [build |]"]],
    ["in a comment", ["    needs: [build] # te|"]],
    ["on the next key", ["    needs:", "      - build", "    na|"]],
    ["on the line after the key", ["    needs:", "      |"]],
    ["in another key", ["    name: te|"]],
  ])("offers nothing %s", (_, needs) => {
    expect(complete(...needs)).toBeNull();
  });
});
