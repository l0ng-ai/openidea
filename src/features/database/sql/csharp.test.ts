import { describe, expect, it } from "vitest";
import { csharpSql } from "./csharp";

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
    expect(sqlAt(result.text, 'UPDATE ""Users"" SET A = 1"')).toBe('UPDATE " Users"  SET A = 1;');
    expect(sqlAt(result.text, 'insert into t (a) values (\\"x\\")\\n"')).toBe('insert into t (a) values (" x" )  ;');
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
    expect(result.segments).toEqual([{ from: line.indexOf("Users"), to: line.indexOf("Users") + 5 }]);
    const block = 'Run(/*language=sql*/ "select 1");';
    expect(csharpSql(block)?.text.trim()).toBe("select 1;");
    // Not when other code stands between the comment and the literal.
    expect(csharpSql('// language=sql\nFoo(); Run("x");')).toBeNull();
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

/** The SQL text over the range of `fragment` in `doc`. */
function sqlIn(doc: string, sql: string, fragment: string) {
  const at = doc.indexOf(fragment);
  return sql.slice(at, at + fragment.length);
}
