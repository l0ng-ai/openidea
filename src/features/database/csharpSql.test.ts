import { CompletionContext, type CompletionResult, type CompletionSource } from "@codemirror/autocomplete";
import { syntaxHighlighting } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { classHighlighter } from "@lezer/highlight";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTRIBUTED_HOVER, type ContributedHover } from "@/editor/api";
import { findLanguageDescription, loadSupport } from "@/editor/core/cm/languages";
import { useProject } from "@/platform/project";
import { csharpSqlExtension } from "./csharpSql";
import { SqlResolver } from "./sql/resolve";
import { useDatabase } from "./store";

type Published = { message: string; severity: string };
const published = vi.hoisted(() => new Map<string, Published[]>());
vi.mock("@/editor/lsp/diagnostics", () => ({
  setFileDiagnostics: (path: string, _source: string, items: Published[]) => published.set(path, items),
}));

const PATH = "/p/src/Repo.cs";
const DOC = `class Repo
{
    Task<User> Get(int id) => _db.QuerySingleAsync<User>(
        $"{nameof(Repo)}_{nameof(Get)}",
        """
            SELECT u.id, u.nam FROM users u
            WHERE u.id = @id
            """,
        new { id });

    void Drop() => Run("DELETE FROM orders");
}
`;

let view: EditorView | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  published.clear();
  useProject.setState({
    project: { name: "p", root: "/p", trusted: true } as never,
    settings: { database: { resolutionScopes: [{ path: "src", dataSource: "pg", schema: "" }] } } as never,
  });
  const column = (name: string) => ({
    name,
    dataType: "text",
    nullable: true,
    primaryKey: name === "id",
    hasDefault: false,
  });
  useDatabase.setState({
    loaded: true,
    sources: [{ id: "pg", name: "Local", driver: "postgres" }],
    consoles: {},
    consoleSchemas: {},
    completion: {
      pg: {
        defaultSchema: "public",
        tables: [{ schema: "public", name: "users", kind: "table", columns: [column("id"), column("name")] }],
        foreignKeys: [],
      },
    },
  });
});

afterEach(() => {
  view?.destroy();
  view = null;
  vi.useRealTimers();
});

function open(doc: string, extra: Extension = []) {
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      extensions: [extra, csharpSqlExtension({ path: PATH, language: "csharp" } as never)],
    }),
  });
  return view;
}

/** The class of the innermost span around `word`: that span decides its colour. */
function classOf(v: EditorView, word: string): string | null {
  const walker = document.createTreeWalker(v.contentDOM, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode())
    if (n.textContent?.split(/\W+/).includes(word)) return (n.parentElement as HTMLElement).className;
  return null;
}

function completionAt(state: EditorState, pos: number): Promise<CompletionResult | null> {
  const sources = state.languageDataAt<CompletionSource>("openideaCompletion", pos);
  return Promise.resolve(sources[0]!(new CompletionContext(state, pos, true)));
}

describe("SQL in C# strings", () => {
  it("reports unresolved names of the SQL strings against the scope's data source", () => {
    open(DOC);
    vi.advanceTimersByTime(1000);
    const messages = (published.get(PATH) ?? []).map((d) => d.message);
    expect(messages.some((m) => /nam\b/.test(m))).toBe(true);
    expect(messages.some((m) => /orders/.test(m))).toBe(true);
    expect(messages.some((m) => /users|\bid\b|nameof|Repo/.test(m))).toBe(false);
  });

  it("resolves a name in escaped or doubled quotes", () => {
    open(
      'class A {\n  void F() => Run("SELECT id FROM \\"users\\"");\n  void G() => Run(@"SELECT name FROM ""users""");\n}',
    );
    vi.advanceTimersByTime(1000);
    expect(published.get(PATH) ?? []).toEqual([]);
  });

  it("warns, not errs, about a statement no comment marks as SQL", () => {
    open(
      'class A {\n  void F() => Run("SELECT id FROM orders");\n  // language=sql\n  const string Q = "SELECT id FROM items";\n}',
    );
    vi.advanceTimersByTime(1000);
    const severity = (table: string) => (published.get(PATH) ?? []).find((d) => d.message.includes(table))?.severity;
    expect(severity("orders")).toBe("warning");
    expect(severity("items")).toBe("error");
  });

  it("escapes completion text as the literal writes it", async () => {
    const model = useDatabase.getState().completion.pg!;
    useDatabase.setState({
      completion: {
        pg: {
          ...model,
          tables: [{ ...model.tables[0]!, columns: [{ ...model.tables[0]!.columns[0]!, name: "Mixed" }] }],
        },
      },
    });
    const pick = async (doc: string) => {
      const v = open(doc);
      const at = doc.indexOf("Mix ") + 3;
      const result = await completionAt(v.state, at);
      const option = result!.options.find((o) => o.label === "Mixed")!;
      (option.apply as (v: EditorView, c: typeof option, from: number, to: number) => void)(
        v,
        option,
        result!.from,
        at,
      );
      const text = v.state.doc.toString();
      v.destroy();
      view = null;
      return text;
    };
    expect(await pick('Run("SELECT Mix FROM users");')).toContain('"SELECT \\"Mixed\\" FROM users"');
    expect(await pick('Run(@"SELECT Mix FROM users");')).toContain('@"SELECT ""Mixed"" FROM users"');
    expect(await pick('Run("""SELECT Mix FROM users""");')).toContain('"""SELECT "Mixed" FROM users"""');
  });

  it("documents tables in the SQL and nothing in the C# around it", () => {
    const v = open(DOC);
    const hover = v.state.languageDataAt<ContributedHover>(CONTRIBUTED_HOVER, 0)[0]!;
    expect(hover(v.state, DOC.indexOf("users") + 2)?.markdown).toMatch(/users/);
    expect(hover(v.state, DOC.indexOf("QuerySingleAsync") + 2)).toBeNull();
  });

  it("completes columns inside the SQL only", async () => {
    const doc = DOC.replace("u.nam FROM", "u.n FROM");
    const v = open(doc);
    const result = await completionAt(v.state, doc.indexOf("u.n FROM") + "u.n".length);
    expect(result?.options.map((o) => o.label)).toContain("name");
    expect(await completionAt(v.state, doc.indexOf("QuerySingleAsync") + 4)).toBeNull();
  });

  it("keeps C#'s own completion out of the SQL only", () => {
    const v = open(DOC);
    type At = (state: EditorState, pos: number) => boolean;
    const inSql = (pos: number) => v.state.languageDataAt<At>("openideaEmbeddedAt", pos).some((at) => at(v.state, pos));
    expect(inSql(DOC.indexOf("users") + 2)).toBe(true);
    expect(inSql(DOC.indexOf("QuerySingleAsync") + 4)).toBe(false);
  });

  it("reads the sources and the schema first when the C# file is the first thing opened", async () => {
    const model = useDatabase.getState().completion.pg!;
    useDatabase.setState({ loaded: false, completion: {} });
    const store = await import("./store");
    const sources = vi.spyOn(store, "loadSources").mockImplementation(async () => {
      useDatabase.setState({ loaded: true });
    });
    const schema = vi.spyOn(store, "loadCompletion").mockImplementation(async (id) => {
      useDatabase.setState({ completion: { [id]: model } });
      return model;
    });
    const doc = DOC.replace("u.nam FROM", "u.n FROM");
    const v = open(doc);
    const result = await completionAt(v.state, doc.indexOf("u.n FROM") + "u.n".length);
    expect(sources).toHaveBeenCalled();
    expect(result?.options.map((o) => o.label)).toContain("name");
    // Not for the C# around the SQL.
    sources.mockClear();
    useDatabase.setState({ loaded: false });
    expect(await completionAt(v.state, doc.indexOf("QuerySingleAsync") + 4)).toBeNull();
    expect(sources).not.toHaveBeenCalled();
    sources.mockRestore();
    schema.mockRestore();
  });

  it("colours the SQL as Rider does, over the C# string colour", async () => {
    const csharp = await loadSupport(findLanguageDescription("C#", "")!);
    const v = open(DOC, [csharp!, syntaxHighlighting(classHighlighter)]);
    expect(classOf(v, "SELECT")).toContain("tok-keyword");
    expect(classOf(v, "DELETE")).toContain("tok-keyword");
    expect(classOf(v, "users")).toBe("cm-sql-table");
    expect(classOf(v, "orders")).toBe("cm-sql-table");
    expect(classOf(v, "u")).toBe("cm-sql-alias");
    expect(classOf(v, "nam")).toBe("cm-sql-column");
    // A parameter keeps the fragment's text colour.
    expect(classOf(v, "id")).not.toContain("tok-keyword");
    // The fragment is SQL for the colour scheme, and starts past the raw string's indentation.
    const fragment = v.contentDOM.querySelector(".cm-embedded-sql")!;
    expect(fragment.getAttribute("data-language")).toBe("SQL");
    expect(fragment.textContent!.startsWith("SELECT")).toBe(true);
    // Its background fills each line from the SQL's first column, to the edge where the SQL goes on.
    const band = (text: string) =>
      [...v.contentDOM.querySelectorAll<HTMLElement>(".cm-embedded-sql-band")].find((l) =>
        l.textContent!.includes(text),
      )?.style;
    const cols = (n: number) => `calc(${n} * 1ch + ${n} * var(--openidea-editor-letter-spacing, 0px))`;
    expect(band("SELECT")?.getPropertyValue("--sql-from")).toBe(cols(12));
    expect(band("SELECT")?.getPropertyValue("--sql-to")).toBe("100%");
    expect(band("WHERE")?.getPropertyValue("--sql-to")).toBe(cols("            WHERE u.id = @id".length));
    expect(band("DELETE")?.getPropertyValue("--sql-from")).toBe(cols('    void Drop() => Run("'.length));
    expect(band("new { id }")).toBeUndefined();
  });

  it("colours T-SQL's own keywords; a column named like one stays a column, a procedure is none", async () => {
    // No data source: SQL Server's dialect, as for C# by default.
    useDatabase.setState({ sources: [] });
    const csharp = await loadSupport(findLanguageDescription("C#", "")!);
    const doc = `class A
{
    void F() => Run(@"DECLARE @n int = 1;
        BEGIN TRAN;
        SELECT TOP 1 s.[Value], s.Key FROM settings s;
        EXEC dbo.Clean @n;");
}
`;
    const v = open(doc, [csharp!, syntaxHighlighting(classHighlighter)]);
    for (const keyword of ["DECLARE", "BEGIN", "TRAN", "TOP", "EXEC"])
      expect(classOf(v, keyword)).toContain("tok-keyword");
    expect(classOf(v, "Key")).toBe("cm-sql-column");
    // A procedure is no column.
    expect(classOf(v, "Clean")).not.toBe("cm-sql-column");
  });

  it("colours a marked fragment's first name as a column, like the names after it", async () => {
    const csharp = await loadSupport(findLanguageDescription("C#", "")!);
    const doc = `class A
{
    // language=sql
    const string Filter = "email IS NOT NULL AND name <> ''";
    // lang=sql
    const string Columns = "id, user_id";
}
`;
    const v = open(doc, [csharp!, syntaxHighlighting(classHighlighter)]);
    for (const column of ["email", "name", "id", "user_id"]) expect(classOf(v, column)).toBe("cm-sql-column");
  });

  it("leaves a statement's first word alone where a name or a value follows it", async () => {
    useDatabase.setState({ sources: [] });
    const csharp = await loadSupport(findLanguageDescription("C#", "")!);
    const doc = `class A
{
    // language=sql
    const string Fail = "THROW 50000, 'No order', 1";
}
`;
    const v = open(doc, [csharp!, syntaxHighlighting(classHighlighter)]);
    expect(classOf(v, "THROW")).not.toBe("cm-sql-column");
  });

  it("starts the background of a tab-indented raw string at the column the tabs reach", () => {
    const doc = 'class A\n{\n\tvoid F() => Run("""\n\t\tSELECT id FROM users\n\t\t""");\n}\n';
    const v = open(doc, EditorState.tabSize.of(4));
    const line = [...v.contentDOM.querySelectorAll<HTMLElement>(".cm-embedded-sql-band")].find((l) =>
      l.textContent!.includes("SELECT"),
    );
    const cols = (n: number) => `calc(${n} * 1ch + ${n} * var(--openidea-editor-letter-spacing, 0px))`;
    expect(line?.style.getPropertyValue("--sql-from")).toBe(cols(8));
    expect(line?.style.getPropertyValue("--sql-to")).toBe(cols(8 + "SELECT id FROM users".length));
  });

  it("takes prose starting with a statement word for no SQL, so it is not checked", () => {
    const v = open(
      'class A { void F() { Log("Update failed for this order"); Log("Select a file to continue"); Log("Select a file from the list"); } }',
    );
    vi.advanceTimersByTime(1000);
    expect(published.get(PATH) ?? []).toEqual([]);
    expect(v.dom.querySelectorAll(".cm-embedded-sql").length).toBe(0);
  });

  it("colours again only the statement typed in", () => {
    const doc =
      'class A {\n  void F() => Run("SELECT id FROM users");\n  void G() => Run("SELECT name FROM users");\n}';
    const v = open(doc);
    const names = vi.spyOn(SqlResolver.prototype, "names");
    v.dispatch({ changes: { from: doc.indexOf(" FROM users"), insert: ", name" } });
    expect(names).toHaveBeenCalledTimes(1);
    // Only the statement typed in is read again, not the one of `G`.
    const read = (names.mock.contexts[0] as unknown as { text: string }).text;
    expect(read).toContain("SELECT id, name FROM users");
    expect(read).not.toContain("SELECT name FROM users");
    expect(classOf(v, "name")).toBe("cm-sql-column");
    names.mockRestore();
  });

  it("colours again when the data source's dialect changes, not on every change of the sources", async () => {
    const v = open(DOC);
    const dispatch = vi.spyOn(v, "dispatch");
    useDatabase.setState({ sources: [{ id: "pg", name: "Renamed", driver: "postgres" }] });
    await Promise.resolve();
    expect(dispatch).not.toHaveBeenCalled();
    useDatabase.setState({ sources: [{ id: "pg", name: "Renamed", driver: "mysql" }] });
    await Promise.resolve();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("paints no fragment background when lines wrap", () => {
    const v = open('class A {\n  void F() => Run("SELECT id FROM users");\n}', EditorView.lineWrapping);
    expect(v.dom.querySelectorAll(".cm-embedded-sql").length).toBeGreaterThan(0);
    expect(v.dom.querySelectorAll(".cm-embedded-sql-band").length).toBe(0);
  });

  it("leaves a file over the code insight size limit alone, as the SQL console does", () => {
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: DOC,
        extensions: csharpSqlExtension({ path: PATH, language: "csharp", large: true } as never),
      }),
    });
    vi.advanceTimersByTime(1000);
    expect(view.dom.querySelectorAll(".cm-embedded-sql").length).toBe(0);
    expect(published.get(PATH) ?? []).toEqual([]);
  });

  it("does not check a file without SQL", () => {
    const problems = vi.spyOn(SqlResolver.prototype, "problems");
    open('class A { string s = "hello"; }');
    vi.advanceTimersByTime(1000);
    expect(problems).not.toHaveBeenCalled();
    problems.mockRestore();
  });

  it("leaves C# files without SQL strings alone", () => {
    const v = open('class A { string s = "hello"; }');
    vi.advanceTimersByTime(1000);
    expect(published.get(PATH) ?? []).toEqual([]);
    expect(v.dom.querySelectorAll(".cm-embedded-sql").length).toBe(0);
  });
});
