import { CompletionContext, type CompletionResult, type CompletionSource } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { javaWithInjections } from "@/editor/core/cm/javaInjections";
import { lspDoc } from "@/editor/lsp/lsp";
import { javaDeclarationAt } from "@/editor/lsp/variableNames";
import { useProject } from "@/platform/project";
import { JAVA_SQL, javaSqlExtension } from "./javaSql";
import { useDatabase } from "./store";

const PATH = "/p/src/main/java/com/example/UserMapper.java";

const file = (body: string) => `package com.example;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;
import org.springframework.data.jpa.repository.Query;

interface UserMapper {
${body}
}
`;

let view: EditorView | null = null;
const views: EditorView[] = [];

const column = (name: string) => ({ name, dataType: "text", nullable: true, primaryKey: false, hasDefault: false });
const table = (name: string, ...columns: string[]) => ({
  schema: "public",
  name,
  kind: "table" as const,
  columns: columns.map(column),
});

beforeEach(() => {
  useProject.setState({ project: { name: "p", root: "/p", trusted: true } as never, settings: {} as never });
  useDatabase.setState({
    loaded: true,
    sources: [{ id: "pg", name: "Local", driver: "postgres" }],
    consoles: {},
    consoleSchemas: {},
    completion: {
      pg: {
        defaultSchema: "public",
        tables: [table("users", "user_id", "user_name", "Mixed"), table("orders", "order_id", "user_id", "total")],
        foreignKeys: [],
      },
    },
  });
});

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  view = null;
});

/** Opens `source` with the caret at its `|`. */
function open(source: string) {
  const pos = source.indexOf("|");
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: source.slice(0, pos) + source.slice(pos + 1),
      selection: { anchor: pos },
      extensions: [javaWithInjections(), javaSqlExtension({ path: PATH, language: "java" } as never)],
    }),
  });
  views.push(view);
  return view;
}

async function complete(source: string): Promise<CompletionResult | null> {
  const v = open(source);
  const pos = v.state.selection.main.head;
  const sources = v.state.languageDataAt<CompletionSource>("openideaCompletion", pos);
  const answers = await Promise.all(sources.map((s) => s(new CompletionContext(v.state, pos, true))));
  return answers.find((a) => !!a) ?? null;
}

const labels = async (source: string) => (await complete(source))?.options.map((o) => o.label) ?? [];

/** Accepts `label` and returns the file. */
async function pick(source: string, label: string) {
  const result = (await complete(source))!;
  const option = result.options.find((o) => o.label === label)!;
  const apply = option.apply as (v: EditorView, c: unknown, from: number, to: number) => void;
  apply(view!, option, result.from, view!.state.selection.main.head);
  return view!.state.doc.toString();
}

describe("SQL completion in Java annotation strings", () => {
  it.each([
    ["MyBatis, caret before FROM", '@Select("SELECT user_id, | FROM users") Object a();'],
    ["a qualified annotation", '@org.apache.ibatis.annotations.Select("SELECT | FROM users") Object a();'],
    ["a native @Query", '@Query(value = "SELECT u.| FROM users u", nativeQuery = true) Object a();'],
    ["a countQuery", '@Query(value = "", countQuery = "SELECT u.| FROM users u", nativeQuery = true) Object a();'],
    ["a language comment", 'void a() {\n// language=sql\nString q = "SELECT | FROM users"; }'],
    ["an array of strings", '@Select({"SELECT u.|", "FROM users u"}) Object a();'],
    ["concatenation", '@Select("SELECT u.| " + "FROM users " + "u") Object a();'],
    ["a constant in between", '@Select("SELECT u.| FROM users u WHERE " + COND) Object a();'],
    ["a text block", '@Select("""\n    SELECT u.|\n    FROM users u\n    """) Object a();'],
    ["escaped line breaks", '@Select("SELECT u.|\\nFROM\\tusers u") Object a();'],
    ["parameters", '@Select("SELECT u.| FROM users u WHERE u.user_id = #{id} ORDER BY ${col}") Object a();'],
    ["an escaped quoted alias", '@Select("SELECT \\"u\\".| FROM users \\"u\\"") Object a();'],
    ["an UPDATE", '@Update("UPDATE users SET | = 1") void a();'],
  ])("offers the table's columns in %s", async (_name, body) => {
    const found = await labels(file(body));
    expect(found).toContain("user_name");
    expect(found).not.toContain("total");
  });

  it("follows aliases across a join", async () => {
    const sql = (q: string) =>
      file(`@Select("SELECT ${q}.| FROM users u JOIN orders o ON o.user_id = u.user_id") Object a();`);
    expect(await labels(sql("o"))).toContain("total");
    expect(await labels(sql("o"))).not.toContain("user_name");
    view!.destroy();
    expect(await labels(sql("u"))).toContain("user_name");
  });

  it("offers tables after FROM", async () => {
    expect(await labels(file('@Select("SELECT * FROM |") Object a();'))).toEqual(
      expect.arrayContaining(["users", "orders"]),
    );
  });

  it("keeps neighbouring statements apart", async () => {
    const found = await labels(
      file('@Select("SELECT * FROM orders") Object a();\n@Select("SELECT | FROM users") Object b();'),
    );
    expect(found).not.toContain("total");
  });

  it.each([
    ["JPQL", '@Query("SELECT u.| FROM users u") Object a();'],
    ["a <script> statement", '@Select("<script>SELECT | FROM users</script>") Object a();'],
    ["a plain string", 'String q = "SELECT | FROM users";'],
    ["another language comment", 'void a() {\n// language=json\nString q = "SELECT | FROM users"; }'],
    ["another annotation's string", '@SuppressWarnings("SELECT | FROM users") Object a();'],
    ["outside the string", '@Select("SELECT * FROM users") Obj| a();'],
  ])("stays out of %s", async (_name, body) => {
    expect(await complete(file(body))).toBeNull();
  });

  it("offers keywords only without a data source", async () => {
    useDatabase.setState({ sources: [], completion: {} });
    const found = await labels(file('@Select("SELECT | FROM users") Object a();'));
    expect(found).not.toContain("user_name");
  });

  it("uses the SQL resolution scope when there are several data sources", async () => {
    const source = file('@Select("SELECT | FROM users") Object a();');
    useDatabase.setState({
      sources: [
        { id: "pg", name: "Local", driver: "postgres" },
        { id: "other", name: "Other", driver: "postgres" },
      ],
    });
    expect(await labels(source)).not.toContain("user_name");
    view!.destroy();
    useProject.setState({
      settings: {
        database: { resolutionScopes: [{ path: "src/main/java", dataSource: "pg", schema: "" }] },
      } as never,
    });
    expect(await labels(source)).toContain("user_name");
  });

  it("escapes a quoted name in a one-line string only", async () => {
    expect(await pick(file('@Select("SELECT Mix| FROM users") Object a();'), "Mixed")).toContain(
      '"SELECT \\"Mixed\\" FROM users"',
    );
    view!.destroy();
    expect(await pick(file('@Select("""\n  SELECT Mix| FROM users""") Object a();'), "Mixed")).toContain(
      'SELECT "Mixed" FROM users"""',
    );
  });

  it("is not taken for a Java variable's name", async () => {
    const v = open(file('@Update("UPDATE users SET u|") void a();'));
    v.destroy();
    const state = EditorState.create({
      doc: v.state.doc,
      extensions: [javaWithInjections(), lspDoc.of({ language: "java" } as never)],
    });
    const at = state.doc.toString().indexOf("SET u") + 5;
    expect(javaDeclarationAt(new CompletionContext(state, at, false))).toBeNull();
  });

  it("keeps the file's offsets", () => {
    const v = open(file('@Select({"SELECT \\"a\\"|", "FROM users\\n"}) Object a();'));
    const sql = JAVA_SQL.text(v.state);
    expect(sql).toHaveLength(v.state.doc.length);
    expect(sql.split("\n")).toHaveLength(v.state.doc.lines);
    expect(sql).toContain(' "a" ');
    expect(sql.trim().endsWith(";")).toBe(true);
  });

  it("reads the sources when the Database window was never opened", async () => {
    useDatabase.setState({ loaded: false });
    const load = vi.spyOn(await import("./store"), "loadSources").mockResolvedValue();
    await complete(file('@Select("SELECT | FROM users") Object a();'));
    expect(load).toHaveBeenCalled();
    load.mockRestore();
  });

  it("waits for the schema, so the first popup already lists columns", async () => {
    const model = useDatabase.getState().completion.pg!;
    useDatabase.setState({ completion: {} });
    const load = vi.spyOn(await import("./store"), "loadCompletion").mockImplementation(async (id) => {
      useDatabase.setState({ completion: { [id]: model } });
      return model;
    });
    expect(await labels(file('@Select("SELECT | FROM users") Object a();'))).toContain("user_name");
    load.mockRestore();
  });
});
