import { ensureSyntaxTree } from "@codemirror/language";
import { StandardSQL } from "@codemirror/lang-sql";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { CONTRIBUTED_FORMAT, type ContributedFormatter, type EditorDocContext } from "@/editor/api";
import { formatDocument } from "@/editor/lsp/format";
import { useProject } from "@/platform/project";
import { registerProjectViewRoot } from "@/workbench/contributions";
import { consoleExtension } from "./console";
import { DB_CONSOLES_ROOT } from "./sqlLanguage";
import { consoleSource, useDatabase } from "./store";

const root = "/repo";
const oracle = "CREATE OR REPLACE PACKAGE BODY orders AS\n  v VARCHAR2(40) := q'[it's; intact]';\nEND;\n/";
const postgres = "DO $block$\nBEGIN\n  RAISE NOTICE 'ok'::text;\nEND;\n$block$;";
const ctx = (path: string): EditorDocContext => ({ doc: 1, path, language: "sql", uiMode: "SQL", readOnly: false });
const strings = (state: EditorState) => {
  const tokens: string[] = [];
  // Creating a state parses for 20 ms only, which a busy machine can use up.
  ensureSyntaxTree(state, state.doc.length, 10_000)!.iterate({
    enter(node) {
      if (node.name === "String") tokens.push(state.sliceDoc(node.from, node.to));
    },
  });
  return tokens;
};

afterEach(() => {
  useProject.setState({ project: null, settings: null });
  useDatabase.setState({ sources: [], consoles: {} });
});

describe("SQL dialects in standalone editors", () => {
  it.each([
    ["Orders.bdy", oracle, "oracle", "q'[it's; intact]'"],
    ["Orders.psql", postgres, "postgres", "$block$\nBEGIN\n  RAISE NOTICE 'ok'::text;\nEND;\n$block$"],
  ] as const)(
    "parses and formats %s with its mapped dialect and keeps the source binding",
    (file, doc, dialect, literal) => {
      const path = `${root}/db/${file}`;
      useDatabase.setState({ sources: [{ id: "sqlite", driver: "sqlite" }], consoles: { [path]: "sqlite" } });
      useProject.setState({
        project: { root } as never,
        settings: {
          database: { sqlDialectRules: [{ kind: "pattern", match: `*.${file.split(".")[1]}`, dialect }] },
        } as never,
      });
      const state = EditorState.create({ doc, extensions: [StandardSQL.extension, consoleExtension(ctx(path))] });
      expect(strings(state)).toContain(literal);
      const [format] = state.languageDataAt<ContributedFormatter>(CONTRIBUTED_FORMAT, 0);
      expect(
        format!(state, null)
          .map((edit) => edit.insert)
          .join("\n"),
      ).toContain(literal);
      expect(consoleSource(path)).toBe("sqlite");
    },
  );

  it.each([false, true])("uses SQL wrapping and case for Reformat Code and save (onSave=%s)", async (onSave) => {
    const sql = { keywordCase: "lower", wrapColumns: true, wrapValues: true, alignColumns: false };
    useProject.setState({
      settings: { editor: { formatOnSave: true, codeStyle: { hardWrapAt: 22, languages: { sql } } } } as never,
    });
    const view = new EditorView({
      state: EditorState.create({
        doc: "INSERT INTO t(alpha,beta) VALUES ('alpha','beta');",
        extensions: [StandardSQL.extension, consoleExtension(ctx("/repo/test.sql"))],
      }),
    });
    try {
      await formatDocument(view, { explicit: !onSave, onSave });
      expect(view.state.doc.toString()).toBe("insert into t (alpha,\n    beta)\nvalues ('alpha',\n    'beta');");
    } finally {
      view.destroy();
    }
  });

  it.each([false, true])("applies the SQL query scheme for manual formatting and save (onSave=%s)", async (onSave) => {
    const sql = {
      indent: 2,
      subqueryIndentation: "indent",
      cteIndentation: "indent",
      closingParenthesis: "parent",
      joinIndentation: "from",
      selectColumnsWrapping: "ifLong",
      blankLinesAroundUnion: "preserve",
    };
    useProject.setState({
      settings: { editor: { formatOnSave: true, codeStyle: { hardWrapAt: 40, languages: { sql } } } } as never,
    });
    const view = new EditorView({
      state: EditorState.create({
        doc: "with q as (select a,b from t join u on t.id=u.id) select a from q where b in (select b from t)\n\nunion all\n\nselect 1;",
        extensions: [StandardSQL.extension, consoleExtension(ctx("/repo/test.sql"))],
      }),
    });
    try {
      await formatDocument(view, { explicit: !onSave, onSave });
      expect(view.state.doc.toString()).toBe(
        "WITH q AS (\n  SELECT a, b\n  FROM t\n  JOIN u ON t.id = u.id\n)\nSELECT a\nFROM q\nWHERE b IN (\n  SELECT b\n  FROM t\n)\n\nUNION ALL\n\nSELECT 1;",
      );
    } finally {
      view.destroy();
    }
  });

  it("applies explicit dialect rules to ordinary console.sql files inside the project", () => {
    const path = "/repo/consoles/db/reports/console.sql";
    useProject.setState({
      project: { root } as never,
      settings: {
        database: {
          sqlDialectRules: [{ kind: "file", match: "consoles/db/reports/console.sql", dialect: "oracle" }],
        },
      } as never,
    });
    const state = EditorState.create({ doc: oracle, extensions: [StandardSQL.extension, consoleExtension(ctx(path))] });
    expect(strings(state)).toContain("q'[it's; intact]'");
  });

  it("updates the parser on settings changes without reopening the SQL file", () => {
    const path = `${root}/standalone.sql`;
    const view = new EditorView({
      state: EditorState.create({ doc: oracle, extensions: [StandardSQL.extension, consoleExtension(ctx(path))] }),
    });
    try {
      const literal = "q'[it's; intact]'";
      expect(strings(view.state)).not.toContain(literal);
      useProject.setState({ settings: { database: { globalSqlDialect: "oracle" } } as never });
      expect(strings(view.state)).toContain(literal);
      useProject.setState({ settings: null });
      expect(strings(view.state)).not.toContain(literal);
    } finally {
      view.destroy();
    }
  });

  it("leaves a managed console in its source dialect once its host root loads", () => {
    const path = "/data/consoles/db/reports/console_1.sql";
    const literal = "q'[it's; intact]'";
    useProject.setState({ settings: { database: { globalSqlDialect: "oracle" } } as never });
    useDatabase.setState({ sources: [{ id: "reports", driver: "postgres" }] });
    const view = new EditorView({
      state: EditorState.create({ doc: oracle, extensions: [StandardSQL.extension, consoleExtension(ctx(path))] }),
    });
    let dispose = () => {};
    try {
      expect(strings(view.state)).toContain(literal);
      dispose = registerProjectViewRoot({
        id: DB_CONSOLES_ROOT,
        label: "Consoles",
        path: "/data/consoles/db",
        icon: "db-consoles",
      });
      expect(consoleSource(path)).toBe("reports");
      expect(strings(view.state)).not.toContain(literal);
    } finally {
      view.destroy();
      dispose();
    }
  });
});
