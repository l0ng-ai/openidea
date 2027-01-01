import { CompletionContext, type CompletionResult, type CompletionSource } from "@codemirror/autocomplete";
import { syntaxHighlighting } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { classHighlighter } from "@lezer/highlight";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTRIBUTED_HOVER, type ContributedHover } from "@/editor/api";
import { useProject } from "@/platform/project";
import { mapperExtension } from "./mybatis";
import { SqlResolver } from "./sql/resolve";
import { useDatabase } from "./store";

const published = vi.hoisted(() => new Map<string, Array<{ message: string }>>());
vi.mock("@/editor/lsp/diagnostics", () => ({
  setFileDiagnostics: (path: string, _source: string, items: Array<{ message: string }>) => published.set(path, items),
}));

const PATH = "/p/src/main/resources/mapper/UserMapper.xml";
const DOC = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE mapper PUBLIC "-//mybatis.org//DTD Mapper 3.0//EN" "http://mybatis.org/dtd/mybatis-3-mapper.dtd">
<mapper namespace="com.example.UserMapper">
  <select id="find">
    select id, nam from users where id = #{id}
  </select>
  <select id="other">select * from orders</select>
</mapper>
`;

let view: EditorView | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  published.clear();
  useProject.setState({
    project: { name: "p", root: "/p", trusted: true } as never,
    settings: {
      database: { resolutionScopes: [{ path: "src/main/resources/mapper", dataSource: "pg", schema: "" }] },
    } as never,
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
    sources: [
      { id: "pg", name: "Local", driver: "postgres" },
      { id: "other", name: "Other", driver: "postgres" },
    ],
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
    state: EditorState.create({ doc, extensions: [extra, mapperExtension({ path: PATH, language: "xml" } as never)] }),
  });
  return view;
}

/** The class of the innermost element around the first text holding `word`. */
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

describe("SQL in MyBatis mappers", () => {
  it("reports unresolved names of the statements against the scope's data source", () => {
    open(DOC);
    vi.advanceTimersByTime(1000);
    const messages = (published.get(PATH) ?? []).map((d) => d.message);
    expect(messages.some((m) => /nam\b/.test(m))).toBe(true);
    expect(messages.some((m) => /orders/.test(m))).toBe(true);
    expect(messages.some((m) => /users|\bid\b/.test(m))).toBe(false);
  });

  it("documents tables in the statements and nothing in the XML around them", () => {
    const v = open(DOC);
    const hover = v.state.languageDataAt<ContributedHover>(CONTRIBUTED_HOVER, 0)[0]!;
    expect(hover(v.state, DOC.indexOf("users") + 2)?.markdown).toMatch(/users/);
    expect(hover(v.state, DOC.indexOf("namespace") + 2)).toBeNull();
  });

  it("shows column comments in the table and column hover", () => {
    const pg = useDatabase.getState().completion.pg!;
    const [id, name] = pg.tables[0]!.columns;
    useDatabase.setState({
      completion: {
        pg: {
          ...pg,
          tables: [{ ...pg.tables[0]!, columns: [{ ...id!, comment: "primary | key\nof users" }, name!] }],
        },
      },
    });
    const doc = DOC.replace("select id, nam from users", "select id, name from users");
    const v = open(doc);
    const hover = v.state.languageDataAt<ContributedHover>(CONTRIBUTED_HOVER, 0)[0]!;
    const table = hover(v.state, doc.indexOf("users") + 2)!.markdown;
    expect(table).toContain("| column | type | | comment |");
    expect(table).toContain("| primary \\| key of users |");
    const column = hover(v.state, doc.indexOf("select id,") + "select i".length)!.markdown;
    expect(column).toContain("primary | key\nof users");
    const plain = hover(v.state, doc.indexOf("name from") + 2)!.markdown;
    expect(plain).not.toContain("primary");
  });

  it("completes columns inside a statement only", async () => {
    const doc = DOC.replace("select id, nam from users", "select n from users");
    const v = open(doc);
    const result = await completionAt(v.state, doc.indexOf("select n") + "select n".length);
    expect(result?.options.map((o) => o.label)).toContain("name");
    expect(await completionAt(v.state, doc.indexOf("namespace") + 4)).toBeNull();
  });

  it("leaves completion inside #{…} to the XML file's sources", async () => {
    const v = open(DOC);
    const embeddedAt = (pos: number) =>
      v.state
        .languageDataAt<(state: EditorState, pos: number) => boolean>("openideaEmbeddedAt", pos)
        .some((at) => at(v.state, pos));
    const inside = DOC.indexOf("#{id}") + 3;
    expect(embeddedAt(inside)).toBe(false);
    expect(await completionAt(v.state, inside)).toBeNull();
    expect(embeddedAt(DOC.indexOf("from users") + 2)).toBe(true);
  });

  it("leaves a file over the code insight size limit alone", () => {
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: DOC,
        extensions: mapperExtension({ path: PATH, language: "xml", large: true } as never),
      }),
    });
    vi.advanceTimersByTime(1000);
    expect(view.dom.querySelectorAll(".cm-embedded-sql").length).toBe(0);
    expect(published.get(PATH) ?? []).toEqual([]);
  });

  it("parses the statements once per document version, not on every scroll", () => {
    const statements = Array.from({ length: 3000 }, (_, i) => `  <select id="s${i}">select * from users</select>`);
    const doc = DOC.replace("</mapper>", `${statements.join("\n")}\n</mapper>`);
    const v = open(doc);
    const parse = vi.spyOn(SqlResolver.prototype, "names");
    v.dispatch({ effects: EditorView.scrollIntoView(doc.length - 10, { y: "start" }) });
    expect(v.viewport.from).toBeGreaterThan(doc.length / 2);
    expect(parse).not.toHaveBeenCalled();
    v.dispatch({ changes: { from: doc.indexOf("users"), insert: "x" } });
    expect(parse).toHaveBeenCalledTimes(1);
    parse.mockRestore();
  });

  it("colours the statements in the new dialect when the data source changes", async () => {
    // ERRLVL is reserved in SQL Server only: elsewhere a plain word.
    const doc = DOC.replace("where id = #{id}", "where errlvl = #{id}");
    const v = open(doc, syntaxHighlighting(classHighlighter));
    const classOf = (word: string) =>
      [...v.contentDOM.querySelectorAll("span")].find((s) => s.textContent === word)?.className ?? "";
    expect(classOf("where")).toContain("tok-keyword");
    expect(classOf("errlvl")).not.toContain("tok-keyword");
    useDatabase.setState({ sources: [{ id: "pg", name: "Local", driver: "sqlServer" }] });
    await Promise.resolve();
    expect(classOf("where")).toContain("tok-keyword");
    expect(classOf("errlvl")).toContain("tok-keyword");
  });

  it("colours the statements' keywords, names and literals, and not the tags around them", () => {
    const doc = `<mapper namespace="com.example.UserMapper">
  <select id="find" resultType="User">
    SELECT u.id, u.name FROM users u WHERE u.name = 'bob'
  </select>
</mapper>
`;
    const v = open(doc, syntaxHighlighting(classHighlighter));
    for (const keyword of ["SELECT", "FROM", "WHERE"]) expect(classOf(v, keyword)).toContain("tok-keyword");
    expect(classOf(v, "users")).toBe("cm-sql-table");
    expect(classOf(v, "u")).toBe("cm-sql-alias");
    expect(classOf(v, "name")).toBe("cm-sql-column");
    expect(classOf(v, "bob")).toContain("tok-string");
    // The tags' text is XML: in no SQL mark, only in its line.
    for (const xml of ["resultType", "mapper"]) expect(classOf(v, xml)?.split(" ")[0]).toBe("cm-line");
  });

  it("keeps the mapper's look: no injected fragment's colours or background, as in C#", () => {
    const v = open(DOC);
    expect(v.dom.querySelectorAll(".cm-embedded-sql").length).toBe(0);
    expect(v.dom.querySelectorAll(".cm-embedded-sql-band").length).toBe(0);
  });

  it("leaves other XML files alone", () => {
    const v = open("<beans><select>not sql</select></beans>");
    vi.advanceTimersByTime(1000);
    expect(published.get(PATH) ?? []).toEqual([]);
    expect(v.dom.querySelectorAll("[class*=ͼ]").length).toBe(0);
  });
});
