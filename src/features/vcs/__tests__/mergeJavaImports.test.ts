import { history } from "@codemirror/commands";
import { EditorState, Transaction, type TransactionSpec } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { deduplicateJavaImports, mergeImports, resolveImportConflicts } from "../mergeJavaImports";
import {
  applyNonConflicting,
  mergeField,
  mergeHistory,
  revertResolved,
  startMerge,
  summarize,
  unresolved,
} from "../mergeModel";

function createMergeState(left: string, base: string, right: string) {
  const start = startMerge(left, base, right);
  let state = EditorState.create({
    doc: start.text,
    extensions: [history(), mergeHistory, mergeField.init(() => start.changes)],
  });
  const dispatch = (spec: TransactionSpec | null) => {
    if (!spec) return false;
    state = state.update(spec).state;
    return true;
  };
  return {
    get state() {
      return state;
    },
    get text() {
      return state.doc.toString();
    },
    dispatch,
    resolveImports: () => dispatch(resolveImportConflicts(state, left, right)),
    revert: () => dispatch(revertResolved(state)),
  };
}

describe("mergeImports (#13766)", () => {
  const java = mergeImports(true);
  const organized = (lines: string[]) => {
    const text = [...lines, "", "class App {}", ""].join("\n");
    const merge = createMergeState(text, text, text);
    return merge.dispatch(java.organize!(merge.state)) ? merge.text.split("\n").slice(0, -3) : null;
  };

  it("sorts imports into groups and removes duplicates", () => {
    expect(
      organized([
        "package app;",
        "",
        "import java.util.List;",
        "import com.b.C;",
        "import static java.util.Collections.emptyList;",
        "import javax.swing.JPanel;",
        "import java.util.List;",
        "import com.B;",
      ]),
    ).toEqual([
      "package app;",
      "",
      "import com.B;",
      "import com.b.C;",
      "",
      "import javax.swing.JPanel;",
      "import java.util.List;",
      "",
      "import static java.util.Collections.emptyList;",
    ]);
  });

  it("leaves an import block with a comment, or one already in order, alone", () => {
    expect(organized(["import b.B;", "// keep this", "import a.A;"])).toBeNull();
    expect(organized(["import a.A;", "import b.B;"])).toBeNull();
  });

  it("sorts while a conflict in the class is open, without touching the conflict", () => {
    const file = (value: string) => `import b.B;\nimport a.A;\n\nclass App { int x = ${value}; }\n`;
    const merge = createMergeState(file("1"), file("0"), file("2"));
    const conflict = () => {
      const [c] = unresolved(merge.state);
      return merge.text.slice(c!.from, c!.to);
    };
    const before = conflict();
    expect(java.incomplete!(merge.state)).toBeTruthy();
    merge.dispatch(java.organize!(merge.state));
    expect(merge.text.startsWith("import a.A;\nimport b.B;\n\nclass App")).toBe(true);
    expect(conflict()).toBe(before);
    expect(summarize(merge.state).conflicts).toBe(1);
  });

  it("does not reorder imports while a change among them is open", () => {
    const file = (name: string) => `import b.B;\nimport ${name};\nimport a.A;\n\nclass App {}\n`;
    const merge = createMergeState(file("c.Ours"), file("c.Base"), file("c.Theirs"));
    expect(java.organize!(merge.state)).toBeNull();
  });

  it("asks the server only once everything is resolved", () => {
    const text = "import a.A;\nclass App {}\n";
    expect(java.incomplete!(createMergeState(text, text, text).state)).toBeNull();
    expect(mergeImports(false).incomplete!(createMergeState("a\n", "b\n", "c\n").state)).toBeTruthy();
    expect(mergeImports(false).organize).toBeUndefined();
  });
});

describe("resolveImportConflicts (#8326)", () => {
  it("resolves two branches adding different imports to their deduplicated union and updates conflict count", () => {
    const base = ["package com.example;", "", "import java.util.List;", "", "class App {}", ""].join("\n");
    const ours = [
      "package com.example;",
      "",
      "import java.util.List;",
      "import java.util.Map;",
      "",
      "class App {}",
      "",
    ].join("\n");
    const theirs = [
      "package com.example;",
      "",
      "import java.util.List;",
      "import java.util.Set;",
      "",
      "class App {}",
      "",
    ].join("\n");

    const m = createMergeState(ours, base, theirs);
    expect(summarize(m.state).conflicts).toBe(1);

    expect(m.resolveImports()).toBe(true);
    expect(m.text).toBe(
      [
        "package com.example;",
        "",
        "import java.util.List;",
        "import java.util.Map;",
        "import java.util.Set;",
        "",
        "class App {}",
        "",
      ].join("\n"),
    );
    expect(summarize(m.state).conflicts).toBe(0);
    expect(summarize(m.state).pending).toBe(0);
    expect(summarize(m.state).revert).toBe(true);
  });

  it("deduplicates overlapping imports added by both sides and already present in base", () => {
    const base = ["package com.example;", "", "import java.util.List;", "", "class App {}", ""].join("\n");
    const ours = [
      "package com.example;",
      "",
      "import java.util.List;",
      "import java.util.Map;",
      "import java.util.Set;",
      "",
      "class App {}",
      "",
    ].join("\n");
    const theirs = [
      "package com.example;",
      "",
      "import java.util.List;",
      "import java.util.Set;",
      "import static java.util.Collections.emptyList;",
      "",
      "class App {}",
      "",
    ].join("\n");

    const m = createMergeState(ours, base, theirs);
    expect(m.resolveImports()).toBe(true);
    expect(m.text).toBe(
      [
        "package com.example;",
        "",
        "import java.util.List;",
        "import java.util.Map;",
        "import java.util.Set;",
        "import static java.util.Collections.emptyList;",
        "",
        "class App {}",
        "",
      ].join("\n"),
    );
  });

  it("deduplicates imports with different whitespace around punctuation", () => {
    const file = (...lines: string[]) => ["package app;", ...lines, "class App {}", ""].join("\n");
    const m = createMergeState(file("import a.A;", "import b.B;"), file(), file("import a . A ;", "import c.C;"));
    expect(m.resolveImports()).toBe(true);
    expect(m.text).toBe(file("import a.A;", "import b.B;", "import c.C;"));
  });

  it.each(["import a.A", "import a /* keep */ .A;"])("leaves the conflict unresolved for %s", (statement) => {
    const file = (...lines: string[]) => ["package app;", ...lines, "class App {}", ""].join("\n");
    const m = createMergeState(file(statement), file(), file("import c.C;"));
    expect(m.resolveImports()).toBe(false);
    expect(summarize(m.state).conflicts).toBe(1);
  });

  it("keeps a moved import and emits shared additions once across two conflicts", () => {
    const file = (...names: string[]) =>
      ["package app;", ...names.map((name) => `import lib.${name};`), "class App { Moved field; }", ""].join("\n");
    const anchors = ["AnchorOne", "AnchorTwo", "AnchorThree", "AnchorFour"];
    const base = file("Moved", ...anchors, "OldLast");
    const ours = file("LeftFirst", "Shared", ...anchors, "Moved");
    const theirs = file("RightFirst", ...anchors, "RightLast", "Shared");
    const m = createMergeState(ours, base, theirs);
    expect(summarize(m.state).conflicts).toBe(2);
    expect(m.resolveImports()).toBe(true);
    expect(m.text).toBe(file("LeftFirst", "Shared", "RightFirst", ...anchors, "Moved", "RightLast"));
    expect(summarize(m.state).conflicts).toBe(0);
    expect(m.revert()).toBe(true);
    expect(m.text).toBe(base);
  });

  it("drops a base import that one side removed instead of bringing it back", () => {
    const file = (...names: string[]) =>
      ["package app;", "", ...names.map((name) => `import ${name};`), "", "class App {}", ""].join("\n");
    const base = file("a.A");
    const ours = file("b.B");
    const theirs = file("a.A", "c.C");
    const m = createMergeState(ours, base, theirs);
    expect(summarize(m.state).conflicts).toBe(1);
    expect(m.resolveImports()).toBe(true);
    expect(m.text).toBe(file("b.B", "c.C"));
    expect(summarize(m.state).conflicts).toBe(0);
  });

  it("resolves imports added when base had no imports while keeping the blank line before class", () => {
    const base = ["package com.example;", "", "class App {}", ""].join("\n");
    const ours = ["package com.example;", "", "import java.util.List;", "", "class App {}", ""].join("\n");
    const theirs = ["package com.example;", "", "import java.util.Set;", "", "class App {}", ""].join("\n");

    const m = createMergeState(ours, base, theirs);
    expect(m.resolveImports()).toBe(true);
    expect(m.text).toBe(
      ["package com.example;", "", "import java.util.List;", "import java.util.Set;", "", "class App {}", ""].join(
        "\n",
      ),
    );
    expect(summarize(m.state).conflicts).toBe(0);
  });

  it("leaves conflicts spanning imports and code or outside the import block untouched", () => {
    const base = ["package com.example;", "", "import java.util.List;", "class App { int x = 1; }", ""].join("\n");
    const ours = [
      "package com.example;",
      "",
      "import java.util.List;",
      "import java.util.Map;",
      "class App { int x = 2; }",
      "",
    ].join("\n");
    const theirs = [
      "package com.example;",
      "",
      "import java.util.List;",
      "import java.util.Set;",
      "class App { int x = 3; }",
      "",
    ].join("\n");

    const m = createMergeState(ours, base, theirs);
    expect(summarize(m.state).conflicts).toBe(1);
    expect(m.resolveImports()).toBe(false);
    expect(summarize(m.state).conflicts).toBe(1);
    expect(m.text).toBe(base);
  });

  it("resolves only the import conflict when a file also has a conflict in the class body", () => {
    const base = [
      "package com.example;",
      "",
      "import java.util.List;",
      "",
      "class App {",
      "  int x = 1;",
      "}",
      "",
    ].join("\n");
    const ours = [
      "package com.example;",
      "",
      "import java.util.List;",
      "import java.util.Map;",
      "",
      "class App {",
      "  int x = 2;",
      "}",
      "",
    ].join("\n");
    const theirs = [
      "package com.example;",
      "",
      "import java.util.List;",
      "import java.util.Set;",
      "",
      "class App {",
      "  int x = 3;",
      "}",
      "",
    ].join("\n");

    const m = createMergeState(ours, base, theirs);
    expect(summarize(m.state).conflicts).toBe(2);
    expect(m.resolveImports()).toBe(true);
    expect(summarize(m.state).conflicts).toBe(1);
    expect(m.text).toContain("import java.util.Map;\nimport java.util.Set;\n");
    expect(m.text).toContain("int x = 1;");
  });

  it("brings the import conflict back on Revert Conflict Resolution", () => {
    const base = ["package com.example;", "", "import java.util.List;", "", "class App {}", ""].join("\n");
    const ours = [
      "package com.example;",
      "",
      "import java.util.List;",
      "import java.util.Map;",
      "",
      "class App {}",
      "",
    ].join("\n");
    const theirs = [
      "package com.example;",
      "",
      "import java.util.List;",
      "import java.util.Set;",
      "",
      "class App {}",
      "",
    ].join("\n");

    const m = createMergeState(ours, base, theirs);
    const spec = resolveImportConflicts(m.state, ours, theirs);
    expect(spec).not.toBeNull();
    m.dispatch({ ...spec!, annotations: Transaction.addToHistory.of(false) });
    expect(summarize(m.state).conflicts).toBe(0);

    expect(m.revert()).toBe(true);
    expect(m.text).toBe(base);
    expect(summarize(m.state).conflicts).toBe(1);
    expect(unresolved(m.state)).toHaveLength(1);
  });
});

describe("imports of one simple name", () => {
  const file = (...names: string[]) =>
    ["package app;", "", ...names.map((name) => `import ${name};`), "", "class App {}", ""].join("\n");
  const resolve = (ours: string[], base: string[], theirs: string[], applyFirst = false) => {
    const m = createMergeState(file(...ours), file(...base), file(...theirs));
    if (applyFirst) expect(m.dispatch(applyNonConflicting(m.state, "base"))).toBe(true);
    const before = summarize(m.state).conflicts;
    expect(before).toBeGreaterThan(0);
    const resolved = m.resolveImports();
    expect(summarize(m.state).conflicts).toBe(resolved ? 0 : before);
    return resolved ? m.text : null;
  };

  it.each([
    ["types", ["java.util.List"], [], ["java.awt.List"]],
    ["types next to other imports", ["java.util.List", "a.A"], [], ["b.B", "java.awt.List"]],
    [
      "types that replace one type",
      ["org.junit.jupiter.api.Test"],
      ["org.junit.Test"],
      ["org.testng.annotations.Test"],
    ],
    ["a type and a static member", ["java.util.Map.Entry"], [], ["static app.Log.Entry"]],
    ["static members", ["static org.junit.Assert.assertEquals"], [], ["static org.testng.Assert.assertEquals"]],
    ["types written with spaces", ["java . util . List"], [], ["java.awt.List"]],
  ])("leaves the conflict to the user: %s", (_, ours, base, theirs) => {
    expect(resolve(ours, base, theirs)).toBeNull();
    expect(resolve(theirs, base, ours)).toBeNull();
  });

  const rest = ["m.One", "m.Two", "m.Three"];

  it("leaves all import conflicts open when the names meet across two of them", () => {
    expect(resolve(["java.util.List", ...rest, "l.L"], rest, ["r.R", ...rest, "java.awt.List"])).toBeNull();
  });

  it.each([false, true])("sees a non-conflicting import outside the conflict (applied first: %s)", (applyFirst) => {
    expect(resolve(["java.util.List", ...rest, "l.L"], rest, [...rest, "java.awt.List"], applyFirst)).toBeNull();
    expect(resolve([...rest, "java.awt.List"], rest, ["java.util.List", ...rest, "r.R"], applyFirst)).toBeNull();
  });

  it("sees an import in a conflict that cannot be resolved", () => {
    const comment = (text: string) => text.replace("import java.util.List;", "import java.util.List; // ours");
    const [ours, base, theirs] = [
      comment(file("l.L", ...rest, "java.util.List")),
      file(...rest),
      file("java.awt.List", ...rest, "r.R"),
    ];
    const m = createMergeState(ours, base, theirs);
    expect(summarize(m.state).conflicts).toBe(2);
    expect(m.resolveImports()).toBe(false);
    const other = createMergeState(ours, base, theirs.replace("java.awt.List", "t.T"));
    expect(other.resolveImports()).toBe(true);
    expect(summarize(other.state).conflicts).toBe(1);
  });

  it.each([false, true])("ignores an import that a side replaced (applied first: %s)", (applyFirst) => {
    const merged = resolve(["n.Test", ...rest, "l.L"], ["o.Test", ...rest], ["o.Test", ...rest, "r.R"], applyFirst);
    expect(merged).toBe(file(applyFirst ? "n.Test" : "o.Test", ...rest, "l.L", "r.R"));
    expect(resolve(["n.Test"], ["o.Test"], ["o.Test", "r.R"])).toBe(file("n.Test", "r.R"));
  });

  it("still resolves what a side already has together, the same name twice, and wildcards", () => {
    const both = ["static a.A.of", "static b.B.of"];
    expect(resolve(both, [], ["c.C"])).toBe(file(...both, "c.C"));
    expect(resolve(["a.A"], [], ["a.A", "c.C"])).toBe(file("a.A", "c.C"));
    expect(resolve(["a.B.C"], [], ["static a.B.C"])).toBe(file("a.B.C", "static a.B.C"));
    expect(resolve(["a.*"], [], ["b.*"])).toBe(file("a.*", "b.*"));
  });
});

describe("deduplicateJavaImports (#10879)", () => {
  const dedup = (doc: string) => {
    const state = EditorState.create({ doc });
    const spec = deduplicateJavaImports(state);
    return spec ? state.update(spec).state.doc.toString() : null;
  };

  it("removes duplicate imports while keeping the first occurrence", () => {
    const doc = [
      "package com.example;",
      "",
      "import java.util.List;",
      "import java.util.Map;",
      "import java.util.List;",
      "import java.util.Set;",
      "import java.util.Map;",
      "",
      "class App {}",
      "",
    ].join("\n");
    expect(dedup(doc)).toBe(
      [
        "package com.example;",
        "",
        "import java.util.List;",
        "import java.util.Map;",
        "import java.util.Set;",
        "",
        "class App {}",
        "",
      ].join("\n"),
    );
  });

  it("deduplicates imports with different whitespace, static imports, and wildcards", () => {
    const doc = [
      "package app;",
      "import java.util.List;",
      "import java . util . List ;",
      "import static java.util.Collections.emptyList;",
      "import java.util.Collections;",
      "import static java.util.Collections.emptyList;",
      "import java.io.*;",
      "import java.io.*;",
      "class App {}",
      "",
    ].join("\n");
    expect(dedup(doc)).toBe(
      [
        "package app;",
        "import java.util.List;",
        "import static java.util.Collections.emptyList;",
        "import java.util.Collections;",
        "import java.io.*;",
        "class App {}",
        "",
      ].join("\n"),
    );
  });

  it("deduplicates imports even when the class body has syntax errors", () => {
    const doc = [
      "package app;",
      "import java.util.List;",
      "import java.util.List;",
      "public class App {",
      "  void broken( {",
      "}",
      "",
    ].join("\n");
    expect(dedup(doc)).toBe(
      ["package app;", "import java.util.List;", "public class App {", "  void broken( {", "}", ""].join("\n"),
    );
  });

  it("preserves comments and other statements sharing a line", () => {
    const doc = [
      "package app;",
      "// keep comment",
      "import java.util.List;",
      "import java.util.List; // inline note",
      "import java.util.Map; import java.util.Map;",
      "class App {}",
      "",
    ].join("\n");
    expect(dedup(doc)).toBe(
      [
        "package app;",
        "// keep comment",
        "import java.util.List;",
        "// inline note",
        "import java.util.Map;",
        "class App {}",
        "",
      ].join("\n"),
    );
  });

  it("handles consecutive duplicate imports at EOF without a trailing newline", () => {
    const doc = ["import a.A;", "import a.A;", "import a.A;"].join("\n");
    expect(dedup(doc)).toBe("import a.A;\n");
  });

  it("returns null when there are no duplicate imports", () => {
    const doc = ["package app;", "import a.A;", "import b.B;", "class App {}", ""].join("\n");
    expect(dedup(doc)).toBeNull();
  });
});

describe("Kotlin import conflicts", () => {
  const file = (imports: string) => "package app\n\n" + imports + "\n\nclass App\n";
  it("combines independent imports including aliases", () => {
    const left = file("import foo.One as First"),
      right = file("import bar.Two");
    const m = createMergeState(left, file("import old.Name"), right);
    expect(m.dispatch(resolveImportConflicts(m.state, left, right, true))).toBe(true);
    expect(m.text).toBe(file("import foo.One as First\nimport bar.Two"));
  });
  it.each(["import bar.One", "import bar.*", "import bar.Two // custom", "val two = 2"])(
    "leaves ambiguous or mixed content unresolved (%s)",
    (line) => {
      const left = file("import foo.One"),
        right = file(line);
      const m = createMergeState(left, file("import old.Name"), right);
      expect(resolveImportConflicts(m.state, left, right, true)).toBeNull();
    },
  );
  it("sees an import in a conflict that cannot be resolved", () => {
    const rest = "import m.One\nimport m.Two\nimport m.Three";
    const left = file(`import l.L\n${rest}\nimport foo.X`);
    const right = file(`import bar.X\n${rest}\nimport r.*`);
    const m = createMergeState(left, file(rest), right);
    expect(summarize(m.state).conflicts).toBe(2);
    expect(resolveImportConflicts(m.state, left, right, true)).toBeNull();
  });
  it("goes by the alias, not by the imported name", () => {
    const resolve = (ours: string, theirs: string) => {
      const m = createMergeState(file(ours), file("import old.Name"), file(theirs));
      return m.dispatch(resolveImportConflicts(m.state, file(ours), file(theirs), true));
    };
    expect(resolve("import foo.One as Two", "import bar.Two")).toBe(false);
    expect(resolve("import foo.One as Two", "import bar.One")).toBe(true);
  });
});
