import { history } from "@codemirror/commands";
import { EditorState, Transaction, type TransactionSpec } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { deduplicateJavaImports, optimizeJavaImportsLocal, resolveJavaImportConflicts } from "../mergeJavaImports";
import { mergeField, mergeHistory, revertResolved, startMerge, summarize, unresolved } from "../mergeModel";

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
    resolveImports: () => dispatch(resolveJavaImportConflicts(state, left, right)),
    revert: () => dispatch(revertResolved(state)),
  };
}

describe("optimizeJavaImportsLocal (#13766)", () => {
  it("sorts imports into groups and removes duplicates without touching the class body", () => {
    const doc = [
      "package app;",
      "",
      "import java.util.List;",
      "import com.B;",
      "import static java.util.Collections.emptyList;",
      "import javax.swing.JPanel;",
      "import java.util.List;",
      "import com.A;",
      "",
      "class App {}",
      "",
    ].join("\n");
    const state = EditorState.create({ doc });
    const spec = optimizeJavaImportsLocal(state);
    expect(spec).not.toBeNull();
    expect(state.update(spec!).state.doc.toString()).toBe(
      [
        "package app;",
        "",
        "import com.A;",
        "import com.B;",
        "",
        "import javax.swing.JPanel;",
        "",
        "import java.util.List;",
        "",
        "import static java.util.Collections.emptyList;",
        "",
        "class App {}",
        "",
      ].join("\n"),
    );
  });

  it("leaves a comment inside the import block in place", () => {
    const doc = ["import b.B;", "// keep this", "import a.A;", "class App {}", ""].join("\n");
    const state = EditorState.create({ doc });
    expect(optimizeJavaImportsLocal(state)).toBeNull();
  });
});

describe("resolveJavaImportConflicts (#8326)", () => {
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
    const spec = resolveJavaImportConflicts(m.state, ours, theirs);
    expect(spec).not.toBeNull();
    m.dispatch({ ...spec!, annotations: Transaction.addToHistory.of(false) });
    expect(summarize(m.state).conflicts).toBe(0);

    expect(m.revert()).toBe(true);
    expect(m.text).toBe(base);
    expect(summarize(m.state).conflicts).toBe(1);
    expect(unresolved(m.state)).toHaveLength(1);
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
