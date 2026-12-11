import { syntaxTree } from "@codemirror/language";
import { StandardSQL } from "@codemirror/lang-sql";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { CONTRIBUTED_FORMAT, type ContributedFormatter, type EditorDocContext } from "@/editor/api";
import { useProject } from "@/platform/project";
import { consoleExtension } from "./console";
import { consoleSource, useDatabase } from "./store";

const root = "/repo";
const oracle = "CREATE OR REPLACE PACKAGE BODY orders AS\n  v VARCHAR2(40) := q'[it's; intact]';\nEND;\n/";
const postgres = "DO $block$\nBEGIN\n  RAISE NOTICE 'ok'::text;\nEND;\n$block$;";
const ctx = (path: string): EditorDocContext => ({ doc: 1, path, language: "sql", uiMode: "SQL", readOnly: false });
const strings = (state: EditorState) => {
  const tokens: string[] = [];
  syntaxTree(state).iterate({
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
});
