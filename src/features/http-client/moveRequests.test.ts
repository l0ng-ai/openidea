import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextEdit } from "@/bindings";
import type { HttpRequestBlock } from "@/platform/ipc";
import {
  destinationPath,
  movableRequests,
  moveProblem,
  planMove,
  rebasePath,
  shownPath,
  templateFiles,
} from "./moveRequests";

let project: unknown = { root: "/p" };
vi.mock("@/platform/project", async (original) => {
  const actual = await original<typeof import("@/platform/project")>();
  return {
    ...actual,
    useProject: Object.assign(() => null, { ...actual.useProject, getState: () => ({ project }) }),
  };
});

/** The blocks ide-http reports, for the plain requests and `run` lines these tests use. */
function parse(text: string): HttpRequestBlock[] {
  const out: HttpRequestBlock[] = [];
  let name: string | null = null;
  let request = false;
  let script = false;
  text.split("\n").forEach((line, n) => {
    if (script) {
      script = !line.includes("%}");
      return;
    }
    const block = (kind: string, method: string, url: string, name: string | null) =>
      out.push({ index: out.length, kind, method, url, name, line: n, startLine: n, endLine: n } as HttpRequestBlock);
    if (/^###/.test(line)) {
      name = line.slice(3).trim() || null;
      request = false;
    } else if (/^[<>] \{%/.test(line)) script = !line.includes("%}");
    else if (request) return;
    else if (/^# @name /.test(line)) name = line.slice(8);
    else if (/^run /.test(line)) block("run", "RUN", line.slice(4), null);
    else if (/^(GET|POST) /.test(line)) {
      request = true;
      const [method, url] = line.split(" ") as [string, string];
      block("request", method, url, name);
    }
  });
  return out;
}

function apply(text: string, edits: readonly TextEdit[]): string {
  const lines = text.split("\n");
  const offset = (p: { line: number; col: number }) => {
    expect(p.line).toBeLessThan(lines.length);
    expect(p.col).toBeLessThanOrEqual(lines[p.line]!.length);
    return lines.slice(0, p.line).reduce((sum, l) => sum + l.length + 1, 0) + p.col;
  };
  const sorted = [...edits].sort((a, b) => offset(b.range.start) - offset(a.range.start));
  let end = Infinity;
  for (const e of sorted) {
    expect(offset(e.range.end)).toBeLessThanOrEqual(end);
    end = offset(e.range.start);
    text = text.slice(0, end) + e.new_text + text.slice(offset(e.range.end));
  }
  return text;
}

function move(
  source: string,
  labels: string[],
  target = "",
  paths = ["/p/api/a.http", "/p/api/b.http"],
  templates: string[] = [],
) {
  const file = (path: string, text: string) => ({ path, text, parsed: parse(text) });
  const all = movableRequests(source.split("\n"), parse(source));
  const picked = all.filter((r) => labels.includes(r.written));
  expect(picked).toHaveLength(labels.length);
  const plan = planMove(file(paths[0]!, source), picked, file(paths[1]!, target), templates);
  return {
    source: apply(source, plan.edits.source),
    target: apply(target, plan.edits.target),
    problems: plan.problems,
  };
}

const THREE =
  "### one\nGET /1\n\n### two\nPOST /2\nA: b\n\n{\"x\": 1}\n\n> {%\nclient.log('###');\n%}\n\n### three\nGET /3\n";

describe("move HTTP requests", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lists requests and run blocks, named or not", () => {
    const text = "GET /0\n\n###\n# only a note\n\n### named\nGET /1\n\n###\nrun ./x.http\nrun #named\n";
    expect(movableRequests(text.split("\n"), parse(text)).map((r) => [r.written, r.first, r.end])).toEqual([
      ["GET /0", 0, 2],
      ["named", 5, 8],
      ["run ./x.http", 8, 12],
    ]);
  });

  it("moves a request with its headers, body and handler to an empty file", () => {
    expect(move(THREE, ["two"])).toEqual({
      source: "### one\nGET /1\n\n### three\nGET /3\n",
      target: "### two\nPOST /2\nA: b\n\n{\"x\": 1}\n\n> {%\nclient.log('###');\n%}\n",
      problems: [],
    });
  });

  it("keeps the order of several requests and appends below the destination's", () => {
    expect(move(THREE, ["three", "one"], "### old\nGET /old\n\n\n")).toMatchObject({
      source: "### two\nPOST /2\nA: b\n\n{\"x\": 1}\n\n> {%\nclient.log('###');\n%}\n",
      target: "### old\nGET /old\n\n### one\nGET /1\n\n### three\nGET /3\n",
    });
  });

  it("leaves an empty file when every request goes", () => {
    expect(move("### one\nGET /1\n\n###\nGET /2", ["one", "GET /2"])).toMatchObject({
      source: "",
      target: "### one\nGET /1\n\n###\nGET /2\n",
    });
  });

  it("separates a first request that has no ### and reuses the destination's trailing one", () => {
    expect(move("GET /0\n\n###\nGET /1\n", ["GET /0"], "### old\nGET /old\n\n###\n")).toMatchObject({
      source: "###\nGET /1\n",
      target: "### old\nGET /old\n\n###\nGET /0\n",
    });
  });

  it("leaves the file's variables and imports, with their comments, and copies the variables the request reads", () => {
    const source =
      "import ./auth.http\n# Where the service runs\n@host = {{scheme}}://localhost\n@scheme = http\n@other = 1\n\n# @name list\nGET {{host}}/1\n\n### two\nGET /2\n";
    expect(move(source, ["list"], "@mine = 2\n\n### old\nGET /old\n")).toEqual({
      source:
        "import ./auth.http\n# Where the service runs\n@host = {{scheme}}://localhost\n@scheme = http\n@other = 1\n\n### two\nGET /2\n",
      target:
        "@host = {{scheme}}://localhost\n@scheme = http\n@mine = 2\n\n### old\nGET /old\n\n###\n# @name list\nGET {{host}}/1\n",
      problems: [],
    });
  });

  it("keeps a ### above variables that stay, so they do not become the body of the request before", () => {
    expect(move("### one\nPOST /1\n\nbody\n\n### two\n@id = 7\nGET /{{id}}\n", ["two"])).toMatchObject({
      source: "### one\nPOST /1\n\nbody\n\n###\n@id = 7\n",
      target: "@id = 7\n\n### two\nGET /{{id}}\n",
    });
  });

  it("does not take script or body lines for the file's own", () => {
    const text = "### one\n< {%\n@a = 1\nimport x.http\n%}\nPOST /1\n\n@b = 2\n";
    expect(move(text, ["one"])).toMatchObject({ source: "", target: text });
  });

  it("asks about variables that differ or would change the destination's requests", () => {
    const source = "@host = a\n@id = 1\n@same = s\n\nGET {{host}}/{{id}}/{{same}}/{{env}}/{{$uuid}}\n";
    const label = "GET {{host}}/{{id}}/{{same}}/{{env}}/{{$uuid}}";
    const moved = move(source, [label], "@host = b\n@same = s\n\nGET {{host}}/{{id}}\n");
    expect(moved.problems).toEqual([
      "@host has another value in b.http: the moved requests will use that one",
      "Requests in b.http already use the variable id and will read the added @id",
    ]);
    expect(moved.target).toMatch(/^@host = b\n@id = 1\n@same = s\n/);
  });

  it("adds the variables that a file with substituted variables reads", () => {
    const source = "@id = {{base}}1\n@base = 7\n@other = 1\n\n### one\nPOST /1\n\n<@ ./a.json\n";
    expect(move(source, ["one"], "", undefined, ['{"id": "{{id}}"}']).target).toMatch(
      /^@id = \{\{base\}\}1\n@base = 7\n\n###/,
    );
    expect(move(source, ["one"], "@id = 2\n", undefined, ["{{id}}"]).problems).toEqual([
      "@id has another value in b.http: the moved requests will use that one",
    ]);
  });

  it("finds the files with substituted variables, of the moved requests only", () => {
    const source =
      "### one\nPOST /1\n\n<@ ./a.json\n<@ ../b c.json\n<@ /abs.json\n<@ ./a.json\n<@ {{dir}}/x.json\n< ./raw.json\n> {%\n<@ ./script\n%}\n\n### two\nPOST /2\n\n<@ ./two.json\n";
    const lines = source.split("\n");
    const one = movableRequests(lines, parse(source)).filter((r) => r.written === "one");
    expect(templateFiles("/p/api/a.http", lines, one)).toEqual(["/p/api/a.json", "/p/b c.json", "/abs.json"]);
  });

  it("asks about run lines that lose their request", () => {
    const source = "### login\nGET /login\n\n### flow\nrun #login (@a=1)\nrun #list\n\n### list\nGET /list\n";
    expect(move(source, ["login"]).problems).toEqual([
      "run #login stays in a.http and will not find the moved request",
    ]);
    expect(move(source, ["run #login (@a=1)"], "### list\nGET /x\n").problems).toEqual([
      "run #login is moved and will not find its request in b.http",
      "run #list is moved and will find the request of b.http instead",
    ]);
    expect(move(`import b.http\n\n${source}`, ["login"]).problems).toEqual([]);
    expect(move(source, ["run #login (@a=1)"], "import ./a.http\n").problems).toEqual([]);
    expect(move(source, ["login", "list", "run #login (@a=1)"]).problems).toEqual([]);
    expect(move(source, ["list", "run #login (@a=1)", "login"], "### list\nGET /x\n").problems).toEqual([
      "b.http already has a request named list",
    ]);
  });

  it("asks when the destination's variable replaces a script's or the environment's value", () => {
    expect(move("### one\nGET /{{token}}/{{$uuid}}\n", ["one"], "@token = old\n").problems).toEqual([
      "The moved requests read token, which b.http defines as @token",
    ]);
  });

  it("asks about a moved run that would run its own file or another request", () => {
    const source = "### login\nGET /a\n\n###\nrun #login\n\n###\nrun ./b.http\n";
    expect(move(source, ["run #login"], "### login\nGET /b\n").problems).toEqual([
      "run #login is moved and will find the request of b.http instead",
    ]);
    expect(move(source, ["run ./b.http"]).problems).toEqual(["run ./b.http is moved into the file it runs"]);
  });

  it("asks about paths that start with a relative variable, for another folder only", () => {
    const source =
      "@data = ./fixtures\n@abs = /data\n\n### one\nPOST /1\n\n< {{data}}/a.json\n< {{abs}}/a.json\n< {{env}}/a.json\n";
    expect(move(source, ["one"]).problems).toEqual([]);
    expect(move(source, ["one"], "", ["/p/api/a.http", "/p/b.http"]).problems).toEqual([
      "{{data}}/a.json is not rewritten for the folder of b.http",
      "{{env}}/a.json is not rewritten for the folder of b.http",
    ]);
  });

  it("rewrites relative paths for another folder, outside scripts only", () => {
    const source =
      "### one\n< ./pre.js\nrun ../flows/x.http (@a=1)\nPOST /1\n\n< ./body one.json\n<@ ./template.json\n< /abs.json\n< {{file}}\n> {%\n< ./text\n%}\n> check.js\n>>! ../out.json\n<> 2026.json\n";
    expect(move(source, ["one"], "", ["/p/api/a.http", "/p/tests/http/b.http"]).target).toBe(
      "### one\n< ../../api/pre.js\nrun ../../flows/x.http (@a=1)\nPOST /1\n\n< ../../api/body one.json\n<@ ../../api/template.json\n< /abs.json\n< {{file}}\n> {%\n< ./text\n%}\n> ../../api/check.js\n>>! ../../out.json\n<> 2026.json\n",
    );
    expect(move(source, ["one"]).target).toBe(source);
  });
});

it("rebases paths", () => {
  expect(rebasePath("./a/b.json", "/p/x", "/p/x/a")).toBe("./b.json");
  expect(rebasePath("b.json", "/p/x", "/p")).toBe("./x/b.json");
  expect(rebasePath("..\\b.json", "C:/p/x", "C:/p/y")).toBe("../b.json");
  expect(rebasePath("b.json", "C:/p", "D:/p")).toBe("C:/p/b.json");
});

it("shows files of another workspace project by their absolute path", () => {
  project = { root: "/w/A", workspace: { projects: ["/w/A", "/w/B"] } };
  for (const file of ["/w/B/api/b.http", "/w/A/api/b.http"])
    expect(destinationPath("/w/B/a.http", shownPath("/w/B/a.http", file))).toBe(file);
  expect(shownPath("/w/B/a.http", "/w/B/api/b.http")).toBe("api/b.http");
  project = { root: "/p" };
});

it("resolves and checks the destination", () => {
  expect(destinationPath("/p/a.http", " api/../b.http ")).toBe("/p/b.http");
  expect(destinationPath("/p/a.http", "/other/b.http")).toBe("/other/b.http");
  expect(destinationPath("/p/a.http", "\\\\srv\\share\\b.http")).toBe("//srv/share/b.http");
  expect(moveProblem("/p/a.http", "b.http", 0)).toBe("Select the requests to move");
  expect(moveProblem("/p/a.http", "b.txt", 1)).toBe("The destination must be a .http or .rest file");
  expect(moveProblem("/p/a.http", "dir/.http", 1)).toBe("The destination must be a .http or .rest file");
  expect(moveProblem("/p/a.http", "./a.http", 1)).toBe("The destination is the file itself");
  expect(moveProblem("/p/a.http", "b.REST", 1)).toBeNull();
});
