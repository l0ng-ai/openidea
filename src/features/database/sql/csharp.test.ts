import { describe, expect, it } from "vitest";
import { csharpSql, escapeForCSharp } from "./csharp";

const SOURCE = `public sealed class Repo
{
    // "SELECT in a comment" is no SQL
    public Task<Item> Get(int id) => _db.QuerySingleAsync<Item>(
        $"{nameof(Repo)}_{nameof(Get)}",
        """
            SELECT ci.Id as EmissionId
            FROM Offer_ActionCouponIssue ci
            WHERE ci.ID = @actionId
            """,
        new { id });

    void Other(string table, char q = '"')
    {
        Run($"DELETE FROM {table} WHERE Name = 'it''s'");
        Run(@"UPDATE ""Users"" SET A = 1");
        Run("insert into t (a) values (\\"x\\")\\n");
        Run($$"""SELECT {{table}} FROM t WHERE j = '{}'""");
        Log("Selected: {0}");
    }
}`;

/** The SQL text over the range of `fragment` in the source. */
const sqlAt = (sql: string, fragment: string) => {
  const at = SOURCE.indexOf(fragment);
  return sql.slice(at, at + fragment.length);
};

describe("SQL in C# strings", () => {
  const result = csharpSql(SOURCE)!;

  it("keeps offsets: the text has the source's length and line breaks", () => {
    expect(result.text).toHaveLength(SOURCE.length);
    expect([...result.text.matchAll(/\n/g)].map((m) => m.index)).toEqual(
      [...SOURCE.matchAll(/\n/g)].map((m) => m.index),
    );
  });

  it("takes the text of raw, interpolated, verbatim and regular literals that start with a statement", () => {
    expect(sqlAt(result.text, "SELECT ci.Id as EmissionId")).toBe("SELECT ci.Id as EmissionId");
    expect(sqlAt(result.text, "WHERE ci.ID = @actionId")).toBe("WHERE ci.ID = @actionId");
    expect(sqlAt(result.text, "DELETE FROM {table} WHERE Name = 'it''s'\"")).toBe(
      "DELETE FROM ?       WHERE Name = 'it''s';",
    );
    expect(sqlAt(result.text, 'UPDATE ""Users"" SET A = 1"')).toBe('UPDATE  "Users"  SET A = 1;');
    expect(sqlAt(result.text, 'insert into t (a) values (\\"x\\")\\n"')).toBe('insert into t (a) values ( "x" )  ;');
    expect(sqlAt(result.text, 'SELECT {{table}} FROM t WHERE j = \'{}\'"""')).toBe(
      "SELECT ?         FROM t WHERE j = '{}';  ",
    );
  });

  it("leaves comments, code, holes and other strings blank", () => {
    expect(sqlAt(result.text, "SELECT in a comment").trim()).toBe("");
    expect(sqlAt(result.text, "nameof(Repo)").trim()).toBe("");
    expect(sqlAt(result.text, "Selected: {0}").trim()).toBe("");
    expect(sqlAt(result.text, "public sealed class").trim()).toBe("");
    // Holes are C# code: no SQL segment covers them.
    const hole = SOURCE.indexOf("{table}");
    expect(result.segments.some((s) => hole + 1 >= s.from && hole + 1 < s.to)).toBe(false);
  });

  it("finds nothing in a file without SQL strings", () => {
    expect(csharpSql('var s = "hello"; var t = $"{s} world";')).toBeNull();
    // LINQ's statement-like method names are no SQL.
    expect(csharpSql("var ids = users.Select(u => u.Id).Where(id => id > 0).ToList();")).toBeNull();
  });

  it("takes prose that starts with a statement word for no SQL", () => {
    for (const prose of [
      '"Update failed for this order"',
      '"Select a file to continue"',
      '$"With {count} items"',
      '"Create new user"',
      '"Delete the file?"',
      '"Drop it"',
      '"Execute the plan"',
      '@"Insert a disk"',
      '"Declare your intent"',
    ])
      expect(csharpSql(`class A { void F() { var s = ${prose}; Run(s); } }`), prose).toBeNull();
  });

  it("takes statements with their structure for SQL", () => {
    for (const sql of [
      "SELECT id FROM users",
      "insert into t (a) values (1)",
      "UPDATE dbo.Users SET A = 1",
      "DELETE FROM t",
      "MERGE INTO t USING s ON 1 = 1",
      "WITH c AS (SELECT 1 AS x FROM t) SELECT x FROM c",
      "CREATE UNIQUE INDEX ix ON t (a)",
      "drop table t",
      "TRUNCATE TABLE t",
      "EXEC dbo.Clean @n",
      "EXECUTE sp_who",
      "DECLARE @n int = 1",
    ])
      expect(csharpSql(`Run("${sql}");`)?.text.trim(), sql).toBe(`${sql};`);
    // After an SQL comment.
    expect(csharpSql('Run(@"-- the users\n  SELECT id FROM users");')?.text).toContain("SELECT id FROM users;");
  });

  it("takes any literal a `language=sql` comment marks for SQL", () => {
    const line = 'class A {\n  // language=SQL\n  const string Q = "Users";\n  string S = "Users";\n}';
    const result = csharpSql(line)!;
    expect(result.segments).toEqual([
      { from: line.indexOf("Users"), to: line.indexOf("Users") + 5, kind: "regular", interpolated: false },
    ]);
    // A marked literal is SQL for sure: none of it is guessed.
    expect(result.guessed).toEqual([]);
    const block = 'Run(/*language=sql*/ "select 1");';
    expect(csharpSql(block)?.text.trim()).toBe("select 1;");
    // Not when other code stands between the comment and the literal.
    expect(csharpSql('// language=sql\nFoo(); Run("x");')).toBeNull();
    // Rider's rule: the comment marks the next literal, even past other arguments of the call.
    expect(csharpSql('// language=sql\nFoo(bar, baz, "Users");')?.text.trim()).toBe("Users;");
    // The SQL ids `language=` completes and IntelliJ's own, not another language or a longer id.
    for (const id of ["PostgreSQL", "TSQL", "GenericSQL", "SQLServer", "Oracle"])
      expect(csharpSql(`// language=${id}\nRun("Users");`)?.text.trim()).toBe("Users;");
    for (const id of ["JSON", "sqlx", "sql.json"]) expect(csharpSql(`// language=${id}\nRun("Users");`)).toBeNull();
    // Roslyn's own spelling of the comment, as in `// lang=regex`.
    expect(csharpSql('// lang=sql\nRun("Users");')?.text.trim()).toBe("Users;");
    expect(csharpSql('Run(/*lang=TSQL*/ "Users");')?.text.trim()).toBe("Users;");
    expect(csharpSql('// language=json\n// lang=json\nRun("Users");')).toBeNull();
  });

  it("reads literals joined by `+` as one statement, ended after the last one", () => {
    const doc = 'Run("SELECT id " +\n    // the table\n    @"FROM users " + $"WHERE id = {id}");';
    const result = csharpSql(doc)!;
    expect(sqlIn(doc, result.text, '"SELECT id "')).toBe(" SELECT id  ");
    expect(sqlIn(doc, result.text, '@"FROM users "')).toBe("  FROM users  ");
    expect(sqlIn(doc, result.text, '$"WHERE id = {id}")')).toBe("  WHERE id = ?   ; ");
    expect(result.segments).toHaveLength(3);
  });
});

describe("C# literal text as SQL reads it", () => {
  const sqlOf = (doc: string) => csharpSql(doc)?.text.replace(/ +/g, " ").trim() ?? null;

  it("puts an escaped or doubled quote next to the name it quotes", () => {
    expect(sqlOf('Run("SELECT id FROM \\"Users\\" WHERE a = 1");')).toBe('SELECT id FROM "Users" WHERE a = 1;');
    expect(sqlOf('Run(@"SELECT id FROM ""Users"" WHERE a = 1");')).toBe('SELECT id FROM "Users" WHERE a = 1;');
    // Across the literals of one statement.
    expect(sqlOf('Run("SELECT id FROM \\"Users" + "\\" WHERE a = 1");')).toBe('SELECT id FROM "Users " WHERE a = 1;');
    // A quote escaped inside an SQL string leaves the others where they are.
    expect(sqlOf('Run("SELECT id FROM t WHERE Name = \'a\\"b\' AND \\"Id\\" = 1");')).toBe(
      'SELECT id FROM t WHERE Name = \'a "b\' AND "Id" = 1;',
    );
  });

  it("reads `\\u`, `\\U` and `\\x` escapes as one character", () => {
    expect(sqlOf("Run(\"SELECT '\\u0041\\x42\\U00000043' FROM t\");")).toBe("SELECT 'A B C ' FROM t;");
  });

  it("reads doubled braces of an interpolated literal as one", () => {
    expect(sqlOf("Run($@\"SELECT '{{x}}' FROM t WHERE id = {id}\");")).toBe("SELECT ' {x} ' FROM t WHERE id = ? ;");
    expect(sqlOf("Run($\"SELECT '{{' FROM t\");")).toBe("SELECT '{ ' FROM t;");
  });

  it("opens a raw literal's hole with the last `$`-count braces of a run, the others being text", () => {
    const doc = 'Run($$"""SELECT \'{x}\', \'{{{id}}}\' FROM t""");';
    expect(sqlOf(doc)).toBe("SELECT '{x}', '{? }' FROM t;");
    const hole = doc.indexOf("{{id}}");
    expect(csharpSql(doc)!.segments.some((s) => hole >= s.from && hole < s.to)).toBe(false);
  });

  it("ends an unterminated literal at its line, so the next statement stays its own", () => {
    expect(sqlOf('Run("SELECT * FROM t WHERE\nRun("SELECT * FROM b");')).toBe(
      "SELECT * FROM t WHERE\n; SELECT * FROM b;",
    );
    // A backslash ending the line escapes nothing: the next line is code.
    expect(sqlOf('Run("SELECT * FROM t \\\nvar b = 1; var c = "x");')).toBe("SELECT * FROM t ;");
  });
});

describe("Literals that look like SQL", () => {
  it("takes a sentence for prose even when SQL words follow", () => {
    for (const prose of [
      '"Select a file from the list"',
      '"Insert into the list"',
      '"Select the rows from which to copy"',
      '"Delete it from your account"',
    ])
      expect(csharpSql(`Show(${prose});`), prose).toBeNull();
  });

  it("takes SQL written in any case for SQL", () => {
    for (const sql of [
      "Select * from Users where Id = @id",
      "Update Users set Name = @n",
      "Insert into Users (Name) values (@n)",
    ])
      expect(csharpSql(`Run("${sql}");`)?.text.trim(), sql).toBe(`${sql};`);
  });

  it("takes a statement being typed for SQL", () => {
    expect(csharpSql('Run("SELECT * FROM ");')?.text.trim()).toBe("SELECT * FROM ;");
    expect(csharpSql('Run("insert into ");')?.text.trim()).toBe("insert into ;");
  });

  it("marks the statements taken by their look alone as guessed", () => {
    const doc = 'Run("SELECT id FROM users");\n// language=sql\nRun("SELECT id FROM orders");';
    const result = csharpSql(doc)!;
    expect(result.guessed).toEqual([{ from: doc.indexOf("SELECT"), to: doc.indexOf('");') }]);
  });
});

describe("escapeForCSharp", () => {
  const escaped = (doc: string, value: string) => {
    const sql = csharpSql(doc)!;
    return escapeForCSharp(sql, doc.lastIndexOf("FROM ") + 5, value);
  };

  it("writes completion text as the literal it goes into does", () => {
    expect(escaped('Run("SELECT * FROM ");', '"Users"')).toBe('\\"Users\\"');
    expect(escaped('Run("SELECT * FROM ");', "a\\b\nc")).toBe("a\\\\b c");
    expect(escaped('Run(@"SELECT * FROM ");', '"Users"')).toBe('""Users""');
    expect(escaped('Run($"SELECT * FROM ");', '"T" {x}')).toBe('\\"T\\" {{x}}');
    expect(escaped('Run("""SELECT * FROM """);', '"Users"\n')).toBe('"Users"\n');
  });
});

/** The SQL text over the range of `fragment` in `doc`. */
function sqlIn(doc: string, sql: string, fragment: string) {
  const at = doc.indexOf(fragment);
  return sql.slice(at, at + fragment.length);
}
