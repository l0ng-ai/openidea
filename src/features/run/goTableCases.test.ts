import { describe, expect, it } from "vitest";
import { goTargets } from "./goTargets";

/** The subtests of a one-test file with these declarations and this body: `[line in the body, name]`. */
const cases = (body: string[], declarations: string[] = []) => {
  const head = ["package p", 'import ("fmt"; "testing")', ...declarations, "func TestX(t *testing.T) {"];
  const first = head.join("\n").split("\n").length;
  return goTargets([...head, ...body, "}"].join("\n"))
    .filter((target) => target.path.length > 1)
    .map((target) => [target.line - first, target.path.slice(1).join("/")]);
};
const loop = (name: string, vars = "_, tt") => [
  `for ${vars} := range tests {`,
  `t.Run(${name}, func(t *testing.T) {})`,
  "}",
];

describe("Go table test cases", () => {
  it("finds cases that list their values without field names", () => {
    const rows = ['{"one", 1},', "{", "2,", '"never a name",', "},", '{`two words`, f(1, "x")},', "}"];
    const expected = [
      [1, "one"],
      [6, "two_words"],
    ];
    const table = (type: string) => [`tests := ${type}{`, ...rows, ...loop("tt.name")];
    const fields = '{\nname string // the name\nwant int `json:"want"`\n}';
    const found = (type: string, declarations?: string[]) =>
      cases(table(type), declarations).filter(([, name]) => name !== "never_a_name");
    // The type in the literal takes three more lines.
    expect(found(`[]struct${fields}`)).toEqual(expected.map(([line, name]) => [Number(line) + 3, name]));
    expect(found("[]struct{ name string; want int }")).toEqual(expected);
    expect(found("[...]struct{ name string; want int }")).toEqual(expected);
    expect(found("[]*tc", [`type tc struct ${fields}`])).toEqual(expected);
    expect(found("[]tc", [`type (\nid int\ntc struct ${fields}\n)`])).toEqual(expected);
  });

  it("counts grouped, embedded and multi-line fields", () => {
    const type = [
      "type tc struct {",
      "Base",
      "*Other",
      "in, out string",
      "check func(",
      "a int,",
      ") error",
      "name string",
      "}",
    ];
    const row = 'tests := []tc{{Base{"no"}, nil, "in", "out", func(a int) error { return nil }, "yes"}}';
    expect(cases([row, ...loop("tt.name")], type)).toEqual([[0, "yes"]]);
    expect(cases([row, ...loop("tt.out")], type)).toEqual([[0, "out"]]);
  });

  it("takes the type in scope, and none for a type it can't see or a row that doesn't fit", () => {
    const outer = ["type tc struct { want, name string }"];
    const rows = ['tests := []tc{{"a", "b"}}', ...loop("tt.name")];
    expect(cases(rows, outer)).toEqual([[0, "b"]]);
    expect(cases(["type tc struct { name, want string }", ...rows], outer)).toEqual([[1, "a"]]);
    expect(cases(["{", "type tc struct { name, want string }", "}", ...rows], outer)).toEqual([[3, "b"]]);
    expect(cases(rows)).toEqual([]);
    expect(cases(['tests := []tc{{"a"}, {"a", "b", "c"}}', ...loop("tt.name")], outer)).toEqual([]);
  });

  it("reads a type from a group in the function, and keeps two tables apart", () => {
    const local = ["type (", "tc struct { want, name string }", ")", 'tests := []tc{{"a", "b"}}', ...loop("tt.name")];
    expect(cases(local, ["type tc struct { name, want string }"])).toEqual([[3, "b"]]);
    const tables = ['tests := []tc{{name: "a"}}', 'other := []tc{{name: "b"}}', 'other = append(other, tc{name: "c"})'];
    const second = loop("tt.name").map((line) => line.replace("tests", "other"));
    expect(cases([...tables, ...loop('"x " + tt.name'), ...second])).toEqual([
      [0, "x_a"],
      [1, "b"],
      [2, "c"],
    ]);
  });

  it("reads rows with their own type, pointers, keys and a table inside the loop", () => {
    const type = ["type tc struct { name string; n int }"];
    expect(
      cases(['tests := []*tc{&tc{"a", 1}, {"b", 2}, other{"c", 3}, make("d")}', ...loop("tt.name")], type),
    ).toEqual([
      [0, "a"],
      [0, "b"],
    ]);
    expect(cases(['tests := map[string]tc{"key": {"a", 1}}', ...loop("tt.name")], type)).toEqual([[0, "a"]]);
    expect(cases(['for _, tt := range []struct{ name string }{{"a"}, {"b"}} {', "t.Run(tt.name, nil)", "}"])).toEqual([
      [0, "a"],
      [0, "b"],
    ]);
  });

  it("puts together a name joined with +", () => {
    const table = [
      "tests := []struct{ a, b string }{",
      '{"x", "y z"},',
      '{b: "only b"},',
      '{a: "p" + "q", b: v},',
      "}",
    ];
    expect(cases([...table, ...loop('tt.a + "/" + tt.b')])).toEqual([
      [1, "x/y_z"],
      [2, "/only_b"],
      [3, "pq"],
    ]);
    expect(cases([...table, ...loop('"case " + tt.a')])).toEqual([
      [1, "case_x"],
      [2, "case_"],
      [3, "case_pq"],
    ]);
    // Named fields don't need the type; a field left out does.
    const imported = ["tests := []pkg.Case{", '{A: "x", B: "y"},', '{A: "x"},', "}", ...loop('tt.A + "-" + tt.B')];
    expect(cases(imported)).toEqual([[1, "x-y"]]);
    expect(cases(['t.Run("a" + "b", nil)'])).toEqual([[0, "ab"]]);
  });

  it("formats a name with Sprintf", () => {
    const table = [
      "tests := []struct{ s string; n int; d time.Duration }{",
      '{"x", 1_000, 5},',
      '{s: "y"},',
      '{"z", -3, 1},',
      "}",
    ];
    const named = (name: string, vars?: string) => cases([...table, ...loop(name, vars)]).map(([, found]) => found);
    expect(named('fmt.Sprintf("%s in %d", tt.s, tt.n)')).toEqual(["x_in_1000", "y_in_0", "z_in_-3"]);
    expect(named('fmt.Sprintf("%d%%: %v", i, tt.s)', "i, tt")).toEqual(["0%:_x", "1%:_y", "2%:_z"]);
    expect(named('"n" + fmt.Sprintf("%v", tt.n)')).toEqual(["n1000", "n0", "n-3"]);
    // A type of its own may print in its own way, and the rest isn't read.
    for (const name of [
      'fmt.Sprintf("%v", tt.d)',
      'fmt.Sprintf("%d", tt.s)',
      'fmt.Sprintf("%s", tt.n)',
      'fmt.Sprintf("%q", tt.s)',
      'fmt.Sprintf("%03d", tt.n)',
      'fmt.Sprintf("%s %s", tt.s)',
      'fmt.Sprintf("%s", tt.s, tt.n)',
      'fmt.Sprintf("%s", tt.s, )[1:]',
      'fmt.Sprintf("%d", tt.n+1)',
    ])
      expect(named(name), name).toEqual([]);
  });

  it("runs the group before a slash when the rest of the name isn't known", () => {
    const table = ['tests := []struct{ name, b string }{{"a", "b"}, {v, "c"}}'];
    const inner = 't.Run("inner", nil)';
    for (const rest of [
      '"/" + mode.name',
      '"/" + mode + "/" + sub',
      '"/n=" + strconv.Itoa(n)',
      '"/" + tt.b + "/" + mode.name',
    ])
      expect(
        cases([...table, ...loop(`tt.name + ${rest}`).map((line) => line.replace("{})", `{ ${inner} })`))]),
      ).toEqual([[0, rest.includes("tt.b") ? "a/b" : "a"]]);
    expect(cases([...table, ...loop('tt.name + "-" + mode.name')])).toEqual([]);
    const named = ['tests := []struct{ name string }{{name: "a"}}'];
    expect(cases([...named, ...loop('tt.name + "/" + mode + "/" + sub')])).toEqual([[0, "a"]]);
    // The group's name can be constant, and the table one this can't read.
    expect(cases(['t.Run("v1" + "/" + mode, nil)'])).toEqual([[0, "v1"]]);
    const other = ['tests := load(tc{name: "a"})', ...loop('tt.name + "/" + mode.name')];
    expect(cases(other)).toEqual([[0, "a"]]);
  });

  it("uses the key of a map, and the index only of a list without keys", () => {
    const map = ["tests := map[string]struct{ n int }{", '"a b": {1},', "k: {2},", "}"];
    expect(cases([...map, ...loop('"on " + name', "name, tt")])).toEqual([[1, "on_a_b"]]);
    expect(cases([...map, ...loop('fmt.Sprintf("%s=%d", name, tt.n)', "name, tt")])).toEqual([[1, "a_b=1"]]);
    const list = ["tests := []struct{ n int }{", "{1},", "5: {2},", "{3},", "}"];
    expect(cases([...list, ...loop('fmt.Sprintf("%d", i)', "i, tt")])).toEqual([]);
    expect(cases([...list, ...loop('fmt.Sprintf("n%d", tt.n)')]).map(([, name]) => name)).toEqual(["n1", "n2", "n3"]);
  });

  it("has no case for a name it can't know", () => {
    const table = ['tests := []struct{ name, b string }{{name: "a", b: "b"}}'];
    for (const name of [
      "tt.name + suffix",
      "strings.ToUpper(tt.name)",
      "tt.name[1:]",
      "tt.name + tt.missing",
      "tt.name + u.b",
    ])
      expect(cases([...table, ...loop(name)]), name).toEqual([]);
    const changed = ["for _, tt := range tests {", "tt := change(tt)", 't.Run(tt.name + "x", nil)', "}"];
    expect(cases([...table, ...changed])).toEqual([]);
    const copied = ["for _, tt := range tests {", "tt := tt", 't.Run(tt.name + "x", nil)', "}"];
    expect(cases([...table, ...copied])).toEqual([[0, "ax"]]);
  });

  it("has no case for a variable that changes before the call", () => {
    const run = (line: string, name: string) => {
      const table = ['tests := map[string]struct{ a string; n int }{"K": {"a", 1}}'];
      return cases([...table, "for k, tt := range tests {", line, `t.Run(${name}, nil)`, "}"]).map(
        ([, found]) => found,
      );
    };
    const all = 'k + fmt.Sprintf("%d", tt.n)';
    for (const line of [
      "k = lower(k)",
      'k := k + "x"',
      "tt, err := load(tt)",
      "tt := tt.inner",
      "tt.n++",
      "tt.n += 1",
      "tt.n *= 2",
      "tt.n <<= 1",
      "tt.n &^= 1",
      "err, tt.n = f()",
    ])
      expect(run(line, all), line).toEqual([]);
    for (const line of [
      "tt := tt",
      "tt := tt; k := k",
      "tt.a = k",
      "if tt.n == 1 && k != tt.a { f(tt, k) }",
      "if tt.n <= 1 || tt.n >= 2 || tt.n != 3 { f() }",
      "u.tt = 1",
    ])
      expect(run(line, all), line).toEqual(["K1"]);
  });

  it("reads the table the loop sees", () => {
    const first = 'tests := []struct{ s string }{{"a"}}';
    const named = (...lines: string[]) => cases([first, ...lines, ...loop('"x" + tt.s')]).map(([, name]) => name);
    expect(named('tests = append(tests, tc{"b"})')).toEqual(["xa"]);
    expect(named('tests = []struct{ s string }{{"b"}}')).toEqual(["xb"]);
    expect(named("tests, err := load()")).toEqual([]);
    expect(named("n, tests := 1, load()")).toEqual([]);
    expect(named("tests = load()")).toEqual([]);
    expect(named("var tests []tc")).toEqual([]);
    expect(named("if len(tests) == 0 { t.Skip() }", "for _, tt := range tests { check(tt) }")).toEqual(["xa"]);
    // Anything else may change the rows.
    expect(named('tests[0].s = "z"')).toEqual([]);
    expect(named("for i := range tests { tests[i].s = f(i) }")).toEqual([]);
    expect(named("sort.Slice(tests, less)")).toEqual([]);
    expect(named("tests = append(tests[:0], load()...)")).toEqual([]);
    const parameter = [first, "run := func(n int, tests []tc) {", ...loop('"x" + tt.s'), "}"];
    expect(cases(parameter)).toEqual([]);
    expect(cases([first, "run := func(tests []tc) { use(tests) }", ...loop('"x" + tt.s')])).toEqual([]);
    expect(cases([first, "run := func(n int) {", ...loop('"x" + tt.s'), "}"])).toEqual([[0, "xa"]]);
  });

  it("numbers a repeated name as Go does, and leaves it out for a map", () => {
    const rows = ["{", '{"a b", 1},', '{"c", 2},', '{"a_b", 3},', '{"a b", 4},', "}"].join("\n");
    expect(cases([`tests := []struct{ s string; n int }${rows}`, ...loop("tt.s")])).toEqual([
      [1, "a_b"],
      [2, "c"],
      [3, "a_b#01"],
      [4, "a_b#02"],
    ]);
    const group = [`tests := []struct{ s string; n int }${rows}`, ...loop('tt.s + "/" + f(tt.n)')];
    expect(cases(group).map(([, name]) => name)).toEqual(["a_b", "c", "a_b", "a_b"]);
    // A second table goes on counting.
    const two = ['tests := []struct{ s string }{{"a"}}', ...loop("tt.s"), 'more := []struct{ s string }{{"a"}, {"b"}}'];
    const more = loop("tt.s").map((line) => line.replace("tests", "more"));
    expect(cases([...two, ...more])).toEqual([
      [0, "a"],
      [4, "a#01"],
      [4, "b"],
    ]);
    // Skipped rows don't count, so the number isn't known.
    const some = ["for _, tt := range tests {", "if tt.n == 1 { continue }", "t.Run(tt.s, nil)", "}"];
    expect(cases([`tests := []struct{ s string; n int }${rows}`, ...some]).map(([, name]) => name)).toEqual([
      "a_b",
      "c",
      "a_b",
      "a_b",
    ]);
    const map = ["tests := map[string]struct{ s string }{", '"k": {"a"},', '"l": {"a"},', '"m": {"b"},', "}"];
    expect(cases([...map, ...loop('"x" + tt.s')])).toEqual([[3, "xb"]]);
  });

  it("gives a row that names several subtests one target", () => {
    const table = ["tests := []struct{ s string }{", '{"a"},', "}", "for _, tt := range tests {"];
    const runs = (...names: string[]) => cases([...table, ...names.map((name) => `t.Run(${name}, nil)`), "}"]);
    expect(runs('tt.s + "/encode"', 'tt.s + "/decode"')).toEqual([[1, "a"]]);
    expect(runs('tt.s + "/encode"', "tt.s")).toEqual([[1, "a"]]);
    expect(runs("tt.s", 'tt.s + " reversed"')).toEqual([[1, "a"]]);
    const modes = ['for _, m := range []struct{ s string }{{"m1"}, {"m2"}} {', "t.Run(m.s, func(t *testing.T) {"];
    expect(cases([...table.slice(0, 3), ...modes, ...loop("tt.s"), "})", "}"])).toEqual([
      [1, "m1/a"],
      [3, "m1"],
      [3, "m2"],
    ]);
  });

  it("ends a case where its row ends", () => {
    const text = [
      "package p",
      "func TestX(t *testing.T) {",
      "tests := []struct{ s string; n int }{",
      "{",
      '"a",',
      "1,",
      "},",
      "}",
      ...loop("tt.s"),
      "}",
    ];
    expect(goTargets(text.join("\n"))).toMatchObject([{ line: 1 }, { line: 4, endLine: 6 }]);
  });

  it("follows the loop and the table around the call", () => {
    const type = ["type tc struct { name string }"];
    const nested = [
      'tests := []tc{{"a"}}',
      't.Run("group", func(t *testing.T) {',
      ...loop("tt.name"),
      "})",
      "for _, tt := range tests {",
      't.Run(tt.name, func(t *testing.T) { t.Run("in " + tt.name, nil) })',
      "}",
    ];
    // The row stands for one subtest: the first it names.
    expect(cases(nested, type)).toEqual([
      [0, "group/a"],
      [1, "group"],
    ]);
    const two = ['tests := []tc{{"a"}}', ...loop("tt.name"), "{", 'tests := []tc{{"b"}}', ...loop("tt.name"), "}"];
    expect(cases(two, type)).toEqual([
      [0, "a"],
      [5, "b"],
    ]);
  });

  it("finds the cases of a testify suite's method", () => {
    const text = [
      "package p",
      'import ("testing"; "github.com/stretchr/testify/suite")',
      "type S struct { suite.Suite }",
      "func (s *S) TestA() {",
      'tests := []struct{ name string }{{"a"}}',
      "for _, tt := range tests { s.Run(tt.name, func() {}) }",
      "}",
      "func TestS(t *testing.T) { suite.Run(t, new(S)) }",
    ];
    expect(goTargets(text.join("\n")).map((target) => target.name)).toEqual(["TestS/TestA", "TestS/TestA/a", "TestS"]);
  });

  it("tolerates a file being typed", () => {
    const text = [
      'package p\nimport ("fmt"; "testing")\ntype (\ntc struct { a, b string; n int }\n)',
      'func TestX(t *testing.T) {\ntests := map[string]tc{"k": {"a", "b", 1}, "l": {a: "c"}}',
      'for k, tt := range tests {\nt.Run(k + fmt.Sprintf("%s-%d", tt.a, tt.n), func(t *testing.T) {})\n}\n}',
    ].join("\n");
    expect(goTargets(text)).toHaveLength(3);
    for (let i = 0; i < text.length; i++) {
      expect(() => goTargets(text.slice(0, i))).not.toThrow();
      expect(() => goTargets(text.slice(0, i) + text.slice(i + 1))).not.toThrow();
      for (const typed of [",", "{", "}", '"', "for ", "+", ":"])
        expect(() => goTargets(text.slice(0, i) + typed + text.slice(i))).not.toThrow();
    }
  });
});
