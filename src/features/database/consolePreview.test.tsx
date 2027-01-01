import { CompletionContext, currentCompletions } from "@codemirror/autocomplete";
import { StandardSQL } from "@codemirror/lang-sql";
import { ensureSyntaxTree } from "@codemirror/language";
import { act } from "@testing-library/react";
import { Compartment, EditorState, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { completionExtension, sortByNearest } from "@/editor/lsp/completion";
import { useProject } from "@/platform/project";
import { completionSource, consoleExtension, executeInView, previewRanges } from "./console";
import { SQL_LANGUAGE } from "./sqlLanguage";
import { streamExecution } from "./executeStream.fixture";
import { useDatabase } from "./store";
import { provideToolWindowService } from "@/workbench/contributions";

const backend = vi.hoisted(() => ({ execute: vi.fn(), stream: vi.fn(), statements: vi.fn(), cancel: vi.fn() }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      dbExecute: backend.execute,
      dbExecuteStream: backend.stream,
      dbStatements: backend.statements,
      cancelRequest: backend.cancel,
    },
  };
});

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = (_event: unknown) => {};
  },
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 24,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 24, key: index })),
    scrollToIndex: () => {},
    measure: () => {},
  }),
}));

const PATH = "/p/console.sql";
const initial = useDatabase.getState();

/** The same split as the console's backend: a selection's statements, else the one at the caret. */
function statements(text: string, from: number, to: number) {
  let at = from < to ? from : 0;
  const sql = from < to ? text.slice(from, to) : text;
  const all = sql.split(";").flatMap((part) => {
    const start = at + part.length - part.trimStart().length;
    at += part.length + 1;
    const st = part.trim();
    return st ? [{ from: start, to: start + st.length, text: st }] : [];
  });
  return from === to ? all.filter((s) => s.from <= from && from <= s.to + 1) : all;
}

beforeEach(() => {
  backend.stream.mockReset().mockImplementation(streamExecution(backend.execute));
  provideToolWindowService({ show: () => {} } as never);
  useProject.setState({
    project: { name: "p", root: "/p", trusted: true } as never,
    settings: {} as never,
  });
  useDatabase.setState({
    ...initial,
    loaded: true,
    sources: [{ id: "pg", name: "Local", driver: "postgres", readOnly: false }],
    completion: { pg: { defaultSchema: "public", tables: [], foreignKeys: [] } },
    consoles: { [PATH]: "pg" },
    results: [],
    inline: [],
  });
  backend.statements.mockImplementation((_id: unknown, text: string, from: number, to: number) =>
    Promise.resolve({ status: "ok", data: statements(text, from, to) }),
  );
  backend.cancel.mockReset().mockResolvedValue(undefined);
  backend.execute.mockImplementation((_r: unknown, _id: unknown, submitted: Array<{ text: string }>) =>
    Promise.resolve({
      status: "ok",
      data: submitted.map((st) => ({
        statement: st,
        error: null,
        result: {
          statement: st.text,
          columns: [],
          rows: [],
          affected: null,
          hasMore: false,
          elapsedMs: 1,
          executionMs: 1,
          truncated: [],
        },
      })),
    }),
  );
});

afterEach(() => {
  document.body.innerHTML = "";
});

function makeView(doc: string, anchor: number, head = anchor) {
  const parent = document.body.appendChild(document.createElement("div"));
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      selection: { anchor, head },
      extensions: [StandardSQL.extension, consoleExtension({ language: SQL_LANGUAGE, path: PATH } as never)],
    }),
  });
  return view;
}

it.each([
  ["\t--  ", "a\n  b\n\nc", "\t--  a\n\t--    b\n\t--  \n\t--  c"],
  ["--", "a\nb", "--a\n--b"],
  ["  SELECT 1; -- note ", "a\nb", "  SELECT 1; -- note a\n  -- b"],
  ["SELECT '-- ", "a\nb", "SELECT '-- a\nb"],
  ["/* -- ", "a\nb", "/* -- a\nb"],
  ["SELECT ", "a\nb", "SELECT a\nb"],
])("continues only actual SQL line comments after %j", (before, text, expected) => {
  const view = makeView(before, before.length);
  try {
    view.dispatch({ ...view.state.replaceSelection(text), userEvent: "input.paste" });
    expect(view.state.doc.toString()).toBe(expected);
    expect(view.state.selection.main.head).toBe(expected.length);
  } finally {
    view.destroy();
  }
});

it("shows SQL suggestions before the next character at a 60 ms typing interval", async () => {
  vi.useFakeTimers();
  const view = makeView("", 0);
  try {
    view.dispatch({ effects: StateEffect.appendConfig.of(completionExtension()) });
    view.focus();
    view.dispatch({ ...view.state.replaceSelection("s"), userEvent: "input.type" });
    await vi.advanceTimersByTimeAsync(55);
    const labels = currentCompletions(view.state).map((item) => item.label.toUpperCase());
    expect(labels).toContain("SELECT");
  } finally {
    view.destroy();
    vi.useRealTimers();
  }
});

/** The text each execution-range box surrounds (jsdom has no layout to draw the boxes in). */
const bordered = (view: EditorView) => previewRanges(view.state).map((r) => view.state.sliceDoc(r.from, r.to));

it("pairs explicit INSERT columns and VALUES expressions in both directions", async () => {
  const sql = "insert into a(a1,a2) values(b1,b2); insert into a(a1,a2) values(b3,b4)";
  const view = makeView(sql, sql.indexOf("a1") + 1);
  const peers = () => [...view.contentDOM.querySelectorAll(".cm-openidea-db-insert-peer")].map((el) => el.textContent);
  const move = (word: string) => view.dispatch({ selection: { anchor: sql.indexOf(word) + 1 } });
  try {
    expect(peers()).toEqual(["a1", "b1"]);
    move("b2");
    expect(peers()).toEqual(["a2", "b2"]);
    move("b3");
    expect(peers()).toEqual(["a1", "b3"]);
    move("values");
    expect(peers()).toEqual([]);
    useProject.setState({ settings: { editor: { inlayHints: false } } as never });
    move("b1");
    await vi.waitFor(() => expect(view.contentDOM.querySelector(".cm-lsp-inlay-parameter")).toBeNull());
    expect(peers()).toEqual(["a1", "b1"]);
    useProject.setState({ settings: { editor: { codeEditing: { highlightUsages: false } } } as never });
    await vi.waitFor(() => expect(peers()).toEqual([]));
  } finally {
    view.destroy();
  }
});

it("highlights the same position in each VALUES row without including comments or empty slots", () => {
  const sql = "INSERT INTO t(id, \"Name\") VALUES (1, 'a,b'), (2, /* lead */ concat('x', f(3,4)) /* tail */), (3, )";
  const view = makeView(sql, sql.indexOf("Name") + 1);
  const peers = () => [...view.contentDOM.querySelectorAll(".cm-openidea-db-insert-peer")].map((el) => el.textContent);
  try {
    expect(peers()).toEqual(['"Name"', "'a,b'", "concat('x', f(3,4))"]);
    view.dispatch({ selection: { anchor: sql.indexOf("f(") + 1 } });
    expect(peers()).toEqual(['"Name"', "concat('x', f(3,4))"]);
    view.dispatch({ selection: { anchor: sql.indexOf("tail") } });
    expect(peers()).toEqual([]);
    view.dispatch({
      changes: { from: 0, to: sql.length, insert: "INSERT INTO t(x, y) VALUES (a, b)" },
      selection: { anchor: 14 },
    });
    expect(peers()).toEqual(["x", "a"]);
  } finally {
    view.destroy();
  }
});

it("labels every INSERT expression without changing the SQL or the caret tooltip", async () => {
  const doc = "INSERT INTO users (name, id) VALUES ('a,b', abs(2)), ('张三', 3) RETURNING coalesce(id, 0)";
  const view = makeView(doc, doc.indexOf("abs(2)") + 2);
  const labels = () => [...view.dom.querySelectorAll(".cm-lsp-inlay-parameter")].map((el) => el.textContent);
  try {
    expect(labels()).toEqual(["name:", "id:", "name:", "id:"]);
    expect(view.state.doc.toString()).toBe(doc);
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-openidea-db-param-current")).toHaveTextContent("id"));
    const order = doc.indexOf("name, id");
    view.dispatch({ changes: { from: order, to: order + 8, insert: "id, name" } });
    expect(labels()).toEqual(["id:", "name:", "id:", "name:"]);
    useProject.setState({ settings: { editor: { inlay: { parameters: false } } } as never });
    await vi.waitFor(() => expect(labels()).toEqual([]));
    useProject.setState({ settings: {} as never });
    await vi.waitFor(() => expect(labels()).toHaveLength(4));
  } finally {
    view.destroy();
  }
});

it("keeps SELECT labels visible away from the caret and suppresses aliases and same-name columns", () => {
  const sql = "INSERT INTO t(id,title,total,flag) SELECT s.id, s.nick AS title, s.price + 1 custom_name, 1 FROM s";
  const view = makeView(sql, 0);
  try {
    const labels = () => [...view.dom.querySelectorAll(".cm-lsp-inlay-parameter")].map((el) => el.textContent);
    expect(labels()).toEqual(["flag"]);
    view.dispatch({ selection: { anchor: sql.indexOf("total") + 2 } });
    const peer = [...view.dom.querySelectorAll(".cm-openidea-db-insert-peer")].map((el) => el.textContent).join("");
    expect(peer).toContain("s.price + 1 custom_name");
    expect(labels()).toEqual(["flag"]);
    expect(view.dom.querySelector(".cm-openidea-db-pair-tip")).toBeNull();
  } finally {
    view.destroy();
  }
});

it("resolves implicit INSERT SELECT targets after metadata arrives and clears ambiguous or stale matches", async () => {
  const sql = "INSERT INTO users SELECT s.uuid, s.title FROM source s";
  const view = makeView(sql, sql.indexOf("title") + 1);
  const labels = () => [...view.dom.querySelectorAll(".cm-lsp-inlay-parameter")].map((el) => el.textContent);
  const table = (schema: string, names: string[]) => ({
    schema,
    name: "users",
    kind: "table" as const,
    columns: names.map((name) => ({
      name,
      dataType: "text",
      nullable: false,
      primaryKey: false,
      hasDefault: false,
    })),
  });
  try {
    expect(labels()).toEqual([]);
    const tables = [table("public", ["id", "name"]), table("archive", ["user_id", "title"])];
    useDatabase.setState({ completion: { pg: { defaultSchema: "public", tables, foreignKeys: [] } } });
    await vi.waitFor(() => expect(labels()).toEqual(["id", "name"]));
    useDatabase.setState({ consoleSchemas: { [PATH]: "archive" } });
    await vi.waitFor(() => expect(labels()).toEqual(["user_id"]));
    useDatabase.setState({ consoleSchemas: { [PATH]: "missing" } });
    await vi.waitFor(() => expect(labels()).toEqual([]));
    view.dispatch({
      changes: { from: 0, to: sql.length, insert: "INSERT INTO t(a,b) SELECT x FROM s" },
      selection: { anchor: 14 },
    });
    expect(labels()).toEqual([]);
    expect(view.dom.querySelector(".cm-openidea-db-insert-peer")).toBeNull();
  } finally {
    view.destroy();
  }
});

it("labels implicit columns when metadata arrives and follows the console schema", async () => {
  const view = makeView("INSERT INTO users VALUES (1); INSERT INTO other.users VALUES (2);", 0);
  const labels = () => [...view.dom.querySelectorAll(".cm-lsp-inlay-parameter")].map((el) => el.textContent);
  try {
    expect(labels()).toEqual([]);
    const tables = ["other", "public"].map((schema) => ({
      schema,
      name: "users",
      kind: "table" as const,
      columns: [{ name: schema + "_id", dataType: "int", nullable: false, primaryKey: true, hasDefault: false }],
    }));
    useDatabase.setState({ completion: { pg: { defaultSchema: "public", foreignKeys: [], tables } } });
    await vi.waitFor(() => expect(labels()).toEqual(["public_id:", "other_id:"]));
    useDatabase.setState({ consoleSchemas: { [PATH]: "other" } });
    await vi.waitFor(() => expect(labels()).toEqual(["other_id:", "other_id:"]));
    useDatabase.setState({ consoleSchemas: { [PATH]: "unresolved" } });
    await vi.waitFor(() => expect(labels()).toEqual(["other_id:"]));
  } finally {
    view.destroy();
  }
});

it("ranks the full join condition above generic functions after ON", async () => {
  const tables = ["users", "orders"].map((name) => ({
    schema: "public",
    name,
    kind: "table" as const,
    columns: [
      {
        name: name === "users" ? "id" : "user_id",
        dataType: "int",
        nullable: false,
        primaryKey: name === "users",
        hasDefault: false,
      },
    ],
  }));
  useDatabase.setState({ completion: { pg: { defaultSchema: "public", tables, foreignKeys: [] } } });
  const doc = "SELECT * FROM users u JOIN orders o ON ";
  const result = await completionSource(PATH)(new CompletionContext(EditorState.create({ doc }), doc.length, true));
  expect(sortByNearest(result!, "").options[0]?.label).toBe("u.id = o.user_id");
});

it("uses DuckDB completion and highlighting only for a bound DuckDB source", async () => {
  const doc = "FROM read_parquet('sample.parquet') SELECT * EXCLUDE (\"My Col\") QUALIFY row_number() OVER () = 1";
  const view = makeView(doc, 0);
  const parsed = (kind: string) => {
    const found: string[] = [];
    ensureSyntaxTree(view.state, doc.length, 1000)?.iterate({
      enter: (n) => {
        if (n.name === kind) found.push(doc.slice(n.from, n.to));
      },
    });
    return found;
  };
  const statements = async () =>
    (await completionSource(PATH)(new CompletionContext(EditorState.create(), 0, true)))?.options.map((o) => o.label);
  try {
    useDatabase.setState({
      sources: [
        { id: "named", driver: "jdbc", vendor: "duckdb", name: "DuckDB" },
        { id: "custom", driver: "jdbc", url: " JDBC:DUCKDB:example.duckdb ", name: "Custom DuckDB" },
        { id: "other", driver: "jdbc", vendor: "postgres", url: "jdbc:postgresql://localhost/duckdb" },
      ],
      completion: Object.fromEntries(
        ["named", "custom", "other"].map((id) => [id, { defaultSchema: "main", tables: [], foreignKeys: [] }]),
      ),
    });
    const checkDuckDB = async (id: string) => {
      useDatabase.setState({ consoles: { [PATH]: id } });
      expect(parsed("Keyword")).toEqual(expect.arrayContaining(["FROM", "SELECT", "EXCLUDE", "QUALIFY", "OVER"]));
      expect(parsed("Builtin")).toEqual(["read_parquet", "row_number"]);
      expect(parsed("QuotedIdentifier")).toEqual(['"My Col"']);
      expect(await statements()).toEqual(expect.arrayContaining(["FROM", "SUMMARIZE"]));
    };
    await checkDuckDB("named");
    await checkDuckDB("custom");
    useDatabase.setState({ consoles: { [PATH]: "other" } });
    expect(parsed("Keyword")).not.toContain("QUALIFY");
    expect(await statements()).not.toContain("FROM");
  } finally {
    view.destroy();
  }
});

describe("the execution range preview", () => {
  it("borders the statement the caret is in, asking the splitter the run asks", async () => {
    const doc = "SELECT 1;\nSELECT 2;\nSELECT 3;";
    const view = makeView(doc, 13); // Inside the second statement.
    try {
      await act(async () => {});
      expect(bordered(view)).toEqual(["SELECT 2"]);
      // The same splitting request an Execute with this caret would make.
      expect(backend.statements).toHaveBeenCalledWith("pg", doc, 13, 13, expect.any(Number));
    } finally {
      view.destroy();
    }
  });

  it("borders the selected statements instead, leaving the selection alone", async () => {
    const doc = "SELECT 1;\nSELECT 2;\nSELECT 3;";
    const view = makeView(doc, 0);
    try {
      view.dispatch({ selection: { anchor: 0, head: 19 } }); // The first two statements.
      await act(async () => {});
      expect(bordered(view)).toEqual(["SELECT 1", "SELECT 2"]);
      // The preview never touched the selection.
      expect([view.state.selection.main.from, view.state.selection.main.to]).toEqual([0, 19]);

      // Back to the caret of the third statement.
      view.dispatch({ selection: { anchor: 25 } });
      await act(async () => {});
      expect(bordered(view)).toEqual(["SELECT 3"]);
      expect(view.state.selection.main.head).toBe(25);
    } finally {
      view.destroy();
    }
  });

  it("keeps the submitted range bordered while a run is in progress, then follows the caret again", async () => {
    const doc = "SELECT 1;\nSELECT 2;\nSELECT 3;";
    const view = makeView(doc, 13); // Executing the second statement.
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const execute = backend.execute.getMockImplementation()!;
    backend.execute.mockImplementationOnce(async (...args: unknown[]) => {
      await gate;
      return execute(...(args as Parameters<typeof execute>));
    });
    let pending!: Promise<void>;
    try {
      await act(async () => {
        pending = executeInView(view, PATH);
        await vi.waitFor(() => expect(view.dom.querySelector(".cm-openidea-db-executing")).not.toBeNull());
      });
      expect(bordered(view)).toEqual(["SELECT 2"]);

      // Moving the caret during the run does not move the submitted range.
      const asked = backend.statements.mock.calls.length;
      act(() => view.dispatch({ selection: { anchor: 25 } }));
      await act(async () => {});
      expect(bordered(view)).toEqual(["SELECT 2"]);
      expect(backend.statements.mock.calls.length).toBe(asked);

      await act(async () => {
        finish();
        await pending;
      });
      await act(async () => {});
      expect(bordered(view)).toEqual(["SELECT 3"]);
    } finally {
      finish();
      if (pending)
        await act(async () => {
          await pending;
        });
      view.destroy();
    }
  });

  it("cancels a stale preview split when the caret moves again", async () => {
    const doc = "SELECT 1;\nSELECT 2;\nSELECT 3;";
    let release!: (value: { status: "ok"; data: ReturnType<typeof statements> }) => void;
    backend.statements.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const view = makeView(doc, 3);
    try {
      await act(async () => {});
      expect(backend.statements).toHaveBeenCalledTimes(1);
      const first = backend.statements.mock.calls[0]![4] as number;
      view.dispatch({ selection: { anchor: 13 } });
      await act(async () => {});
      expect(backend.cancel).toHaveBeenCalledWith(first);
      expect(backend.statements).toHaveBeenCalledTimes(2);
      release({ status: "ok", data: statements(doc, 3, 3) });
      await act(async () => {});
      expect(bordered(view)).toEqual(["SELECT 2"]);
    } finally {
      view.destroy();
    }
  });

  it("waits for a pause in typing before splitting again, following the edit meanwhile", async () => {
    vi.useFakeTimers();
    const view = makeView("SELECT 1;\nSELECT 2;", 18); // After "SELECT 2".
    try {
      await act(async () => {});
      expect(bordered(view)).toEqual(["SELECT 2"]);
      const asked = backend.statements.mock.calls.length;
      for (const ch of "0, 3") act(() => view.dispatch(view.state.replaceSelection(ch)));
      await act(async () => {});
      // No request per keystroke; the border is the old one, mapped through the edits.
      expect(backend.statements.mock.calls.length).toBe(asked);
      expect(bordered(view)).toEqual(["SELECT 2"]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(backend.statements.mock.calls.length).toBe(asked + 1);
      expect(bordered(view)).toEqual(["SELECT 20, 3"]);
    } finally {
      view.destroy();
      vi.useRealTimers();
    }
  });

  it("borders nothing where no statement would be submitted", async () => {
    const view = makeView("SELECT 1;\n", 10); // After the last statement.
    try {
      await act(async () => {});
      expect(bordered(view)).toEqual([]);
      // And the preview comes back once the caret is on a statement again.
      view.dispatch({ selection: { anchor: 3 } });
      await act(async () => {});
      expect(bordered(view)).toEqual(["SELECT 1"]);
    } finally {
      view.destroy();
    }
  });

  it("keeps the console toolbar and execution working when opened large without running heavy SQL analysis", async () => {
    backend.statements.mockClear();
    const parent = document.body.appendChild(document.createElement("div"));
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: "INSERT INTO users (id, email) VALUES (1, 'a@example.com');",
        extensions: consoleExtension({ language: SQL_LANGUAGE, path: PATH, large: true } as never),
      }),
    });
    try {
      await act(async () => {});
      expect(view.dom.querySelector('[aria-label="Query Console"]')).not.toBeNull();
      expect(backend.statements).not.toHaveBeenCalled();
      expect(view.dom.querySelector(".cm-lsp-inlay-parameter")).toBeNull();
      expect(view.state.languageDataAt("openideaCompletion", 0)).toEqual([]);
      await act(async () => {
        await executeInView(view, PATH);
      });
      expect(backend.execute).toHaveBeenCalled();
    } finally {
      view.destroy();
    }
  });

  it("stays responsive when pasting ~10 MB ClickHouse JSONEachRow SQL into an open console", async () => {
    const view = makeView("", 0);
    const header = "INSERT INTO users (id, email) FORMAT JSONEachRow\n";
    const row = JSON.stringify({ id: 1, email: "a@example.com", payload: "x".repeat(950) }) + "\n";
    const payload = header + row.repeat(10_000);
    try {
      backend.statements.mockClear();
      const t0 = performance.now();
      view.dispatch({ changes: { from: 0, to: 0, insert: payload } });
      const elapsed = performance.now() - t0;
      await act(async () => {});
      expect(elapsed).toBeLessThan(500);
      expect(backend.statements).not.toHaveBeenCalled();
      expect(bordered(view)).toEqual([]);
    } finally {
      view.destroy();
    }
  });

  it("clears the passive preview when reconfigured to large and avoids re-entrancy when settings shrink the UTF-8 limit", async () => {
    const compartment = new Compartment();
    const parent = document.body.appendChild(document.createElement("div"));
    const cjk = "SELECT '";
    const initialDoc = `${cjk}${"汉".repeat(400_000)}';`;
    useProject.setState({ settings: { editor: { maxCodeInsightFileSizeMb: 4 } } as never });
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: initialDoc,
        selection: { anchor: 2 },
        extensions: [
          StandardSQL.extension,
          compartment.of(consoleExtension({ language: SQL_LANGUAGE, path: PATH } as never)),
        ],
      }),
    });
    try {
      await act(async () => {});
      expect(bordered(view)).toHaveLength(1);

      // Transitioning into large-file mode drops previewField atomically with no stale border.
      view.dispatch({
        effects: compartment.reconfigure(
          consoleExtension({ language: SQL_LANGUAGE, path: PATH, large: true } as never),
        ),
      });
      expect(bordered(view)).toEqual([]);

      // Re-enabling normal mode, lowering the MiB limit under UTF-8 bytes, and moving the caret clears via microtask without throwing.
      view.dispatch({
        effects: compartment.reconfigure(consoleExtension({ language: SQL_LANGUAGE, path: PATH } as never)),
      });
      await act(async () => {});
      expect(bordered(view)).toHaveLength(1);

      useProject.setState({ settings: { editor: { maxCodeInsightFileSizeMb: 1 } } as never });
      backend.statements.mockClear();
      expect(() => view.dispatch({ selection: { anchor: 4 } })).not.toThrow();
      await act(async () => {});
      expect(backend.statements).not.toHaveBeenCalled();
      expect(bordered(view)).toEqual([]);
    } finally {
      view.destroy();
    }
  });
});
