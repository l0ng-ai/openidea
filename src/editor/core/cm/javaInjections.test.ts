import { beforeAll, describe, expect, it } from "vitest";
import type { LanguageSupport } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { highlightTree, tags as t, type Tag } from "@lezer/highlight";
import { findLanguageDescription, loadSupport } from "./languages";
import { openideaHighlightStyle } from "./highlight";
import { javaSqlStatements } from "./javaInjections";

let java: LanguageSupport;

beforeAll(async () => {
  java = (await loadSupport(findLanguageDescription("Java", "")!))!;
});

function tokens(doc: string): { text: string; cls: string }[] {
  const out: { text: string; cls: string }[] = [];
  highlightTree(java.language.parser.parse(doc), openideaHighlightStyle, (from, to, cls) => {
    out.push({ text: doc.slice(from, to), cls });
  });
  return out;
}

const cls = (tag: Tag) => openideaHighlightStyle.style([tag])!;

function expectTokens(doc: string, expected: readonly (readonly [string, Tag])[]) {
  const got = tokens(doc);
  for (const [text, tag] of expected) expect(got, text).toContainEqual({ text, cls: cls(tag) });
}

/** The literal holding `text` is one string token: nothing is embedded. */
function expectPlainString(doc: string, text: string) {
  expect(
    tokens(doc).some((tok) => tok.cls === cls(t.string) && tok.text.includes(text)),
    text,
  ).toBe(true);
}

const JPA = "import org.springframework.data.jpa.repository.Query;\n";
const VALUE = "import org.springframework.beans.factory.annotation.Value;\n";

describe("Java annotation string languages", () => {
  it("highlights JPQL in Spring Data JPA @Query, also concatenated and as countQuery", () => {
    const doc = `${JPA}interface Repo {
  @Query(value = "select u from User u " + "where u.email = :email", countQuery = "select count(u) from User u")
  User find(String email);
}`;
    expectTokens(doc, [
      ["select", t.keyword],
      ["from", t.keyword],
      ["where", t.keyword],
      ["count", t.keyword],
      // The quotes stay the Java string's.
      ['"', t.string],
    ]);
    expect(tokens(doc).filter((tok) => tok.cls === cls(t.string) && tok.text.includes("select"))).toEqual([]);
    // JPQL names entities: `User` is not SQL's `USER` keyword.
    expect(tokens(doc).filter((tok) => tok.text === "User" && tok.cls === cls(t.keyword))).toEqual([]);
  });

  it("highlights native SQL in a text block", () => {
    const doc = `${JPA}interface Repo {
  @Query(nativeQuery = true, value = """
      SELECT * FROM User WHERE id = 1
      """)
  User find();
}`;
    expectTokens(doc, [
      ["SELECT", t.keyword],
      ["WHERE", t.keyword],
      ["1", t.number],
      // Native SQL keeps SQL's keywords.
      ["User", t.keyword],
    ]);
  });

  it("highlights SQL in MyBatis @Select, @Insert, @Update and @Delete, but not a <script> statement", () => {
    const doc = `import org.apache.ibatis.annotations.*;
interface UserMapper {
  @Select("SELECT id, name FROM user WHERE id = #{id}")
  User find(long id);
  @Insert({"INSERT INTO user (name)", " VALUES (#{name})"})
  void add(User user);
  @Update("UPDATE user SET name = #{name}")
  void rename(User user);
  @Delete("DELETE FROM user WHERE id = 2")
  void remove(long id);
}`;
    expectTokens(doc, [
      ["SELECT", t.keyword],
      ["FROM", t.keyword],
      ["INSERT", t.keyword],
      ["VALUES", t.keyword],
      ["UPDATE", t.keyword],
      ["DELETE", t.keyword],
      ["2", t.number],
    ]);
    expectPlainString(
      'import org.apache.ibatis.annotations.Select;\ninterface M { @Select("<script>select 1</script>") void f(); }',
      "select",
    );
    expectPlainString('import com.example.Select;\ninterface M { @Select("select 1") void f(); }', "select");
  });

  it("highlights SQL in Spring Data JPA @NativeQuery and its countQuery", () => {
    const doc = `import org.springframework.data.jpa.repository.NativeQuery;
interface Repo {
  @NativeQuery(value = "SELECT * FROM User WHERE id = ?1", countQuery = "select count(*) from User", name = "User.where")
  User find(long id);
}`;
    expectTokens(doc, [
      ["SELECT", t.keyword],
      ["WHERE", t.keyword],
      ["select", t.keyword],
      // SQL's keyword, not a JPQL entity.
      ["User", t.keyword],
    ]);
    expectPlainString(doc, "User.where");
    expectTokens(
      'import org.springframework.data.jpa.repository.*;\ninterface R { @NativeQuery("select 1") void f(); }',
      [["select", t.keyword]],
    );
    expectPlainString('import com.example.NativeQuery;\ninterface R { @NativeQuery("select 1") void f(); }', "select");
  });

  it.each(["jakarta.persistence", "javax.persistence", "org.hibernate.annotations"])(
    "highlights JPQL in @NamedQuery and SQL in @NamedNativeQuery of %s",
    (pkg) => {
      const named = `import ${pkg}.NamedQuery;
@NamedQuery(name = "User.where", query = "select u from User u " + "where u.email = :email")
class User {}`;
      expectTokens(named, [
        ["select", t.keyword],
        ["where", t.keyword],
      ]);
      // An entity name, not SQL's `USER` keyword.
      expect(tokens(named).filter((tok) => tok.text === "User" && tok.cls === cls(t.keyword))).toEqual([]);
      expectPlainString(named, "User.where");

      // Inside the container annotation, through a package import.
      const native = `import ${pkg}.*;
@NamedNativeQueries({
  @NamedNativeQuery(name = "a", query = """
      SELECT * FROM User
      """),
  @NamedNativeQuery(name = "b", query = "DELETE FROM User WHERE id = 1"),
})
class User {}`;
      expectTokens(native, [
        ["SELECT", t.keyword],
        ["User", t.keyword],
        ["DELETE", t.keyword],
        ["1", t.number],
      ]);
    },
  );

  it("lists the native queries as SQL statements for table and column completion, not the JPQL ones", () => {
    const doc = `import jakarta.persistence.*;
import org.springframework.data.jpa.repository.NativeQuery;
@NamedQuery(name = "a", query = "select u from User u")
@NamedNativeQuery(name = "b", query = "select 1 " + "from users")
interface Repo {
  @NativeQuery("select 2")
  int two();
}`;
    const statements = javaSqlStatements(EditorState.create({ doc, extensions: [java] }));
    expect(statements.map((parts) => parts.map(({ from, to }) => doc.slice(from, to)))).toEqual([
      ["select 1 ", "from users"],
      ["select 2"],
    ]);
  });

  it("leaves a project's own @NamedQuery as a plain string", () => {
    expectPlainString(
      'import com.example.NamedQuery;\n@NamedQuery(query = "select u from User u") class A {}',
      "select",
    );
    expectPlainString('@NamedQuery(query = "select u from User u") class A {}', "select");
  });

  it("prefers a class imported by name to a package import before it", () => {
    expectPlainString(
      `import jakarta.persistence.*;
import com.example.NamedQuery;
@NamedQuery(query = "select u from User u") class A {}`,
      "select",
    );
    expectTokens(
      `import com.example.*;
import jakarta.persistence.NamedQuery;
@NamedQuery(query = "select u from User u") class A {}`,
      [["select", t.keyword]],
    );
  });

  it.each([
    ["a literal", '/* language=SpEL */ "#a.b"'],
    ["a literal in parentheses", '(/* language=SpEL */ "#a.b")'],
  ])("lets a language= comment before %s name the language of a query", (_name, value) => {
    const doc = `import jakarta.persistence.*;\n@NamedNativeQuery(name = "a", query = ${value}) class A {}`;
    expectTokens(doc, [["#a", t.standard(t.variableName)]]);
    expect(javaSqlStatements(EditorState.create({ doc, extensions: [java] }))).toEqual([]);
  });

  it("lists a query with a language= comment as one SQL statement", () => {
    const doc = `import jakarta.persistence.*;
@NamedNativeQuery(name = "a", query = /* language=PostgreSQL */ "select 1") class A {}`;
    expect(javaSqlStatements(EditorState.create({ doc, extensions: [java] }))).toHaveLength(1);
  });

  it("highlights the condition of event listeners as SpEL", () => {
    const doc = `import org.springframework.context.event.EventListener;
import org.springframework.transaction.event.TransactionalEventListener;
class C {
  @EventListener(id = "created", condition = "#event.source != null")
  void on(Created event) {}
  @TransactionalEventListener(condition = "@flags.enabled('mail')")
  void after(Created event) {}
}`;
    expectTokens(doc, [
      ["#event", t.standard(t.variableName)],
      ["source", t.propertyName],
      ["null", t.null],
      ["@flags", t.meta],
      ["'mail'", t.string],
    ]);
    expectPlainString(doc, "created");
  });

  it("resolves the annotation through a package import or its qualified name", () => {
    expectTokens('import org.springframework.data.jpa.repository.*;\ninterface R { @Query("select 1") void f(); }', [
      ["select", t.keyword],
    ]);
    expectTokens('interface R { @org.springframework.data.jpa.repository.Query("select 1") void f(); }', [
      ["select", t.keyword],
    ]);
  });

  it("leaves other annotations named Query as plain strings", () => {
    expectPlainString('import com.example.Query;\ninterface R { @Query("select u from User u") void f(); }', "select");
    expectPlainString('interface R { @Query("select u from User u") void f(); }', "select");
    expectPlainString(
      'import org.springframework.data.mongodb.repository.Query;\ninterface R { @Query("{ name: ?0 }") void f(); }',
      "name",
    );
    expectPlainString(
      'import org.springframework.data.mongodb.repository.*;\ninterface R { @Query("{ name: ?0 }") void f(); }',
      "name",
    );
  });

  it("keeps escape sequences out of the embedded text", () => {
    const doc = `${JPA}interface R { @Query("select u from User u where u.name = \\"x\\"") void f(); }`;
    const got = tokens(doc);
    // The escapes keep the Java string's colour; the escape colouring of the semantic layer marks them.
    expect(got).toContainEqual({ text: '\\"', cls: cls(t.string) });
    expect(got).toContainEqual({ text: "where", cls: cls(t.keyword) });
    // The escaped quotes don't open an SQL quoted identifier: `x` is plain text.
    expect(got.filter((tok) => tok.text.includes("x"))).toEqual([]);
  });

  it("highlights placeholders and SpEL in @Value", () => {
    const doc = `${VALUE}class C {
  @Value("\${app.timeout:30}") int timeout;
  @Value("#{systemProperties['user.region'] ?: 'eu'}") String region;
  @Value("prefix-#{@config.name()}") String name;
}`;
    expectTokens(doc, [
      ["${", t.meta],
      ["app.timeout", t.propertyName],
      ["30", t.string],
      ["#{", t.meta],
      ["}", t.meta],
      ["systemProperties", t.variableName],
      ["'user.region'", t.string],
      ["?:", t.operator],
      ["prefix-", t.string],
      ["#{@config", t.meta],
      ["name", t.function(t.propertyName)],
    ]);
  });

  it("highlights the whole value as SpEL in security and cache annotations", () => {
    const doc = `import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.cache.annotation.Cacheable;
class C {
  @PreAuthorize("hasRole('ADMIN') and #id == authentication.principal.id")
  @Cacheable(cacheNames = "users", key = "#id", unless = "#result == null")
  User find(long id) { return null; }
}`;
    expectTokens(doc, [
      ["hasRole", t.function(t.variableName)],
      ["'ADMIN'", t.string],
      ["and", t.keyword],
      ["#id", t.standard(t.variableName)],
      ["principal", t.propertyName],
      ["#result", t.standard(t.variableName)],
      ["null", t.null],
    ]);
    // Not a SpEL attribute.
    expectPlainString(doc, "users");
  });

  it("closes #{…} after an inline list", () => {
    expectTokens(`${VALUE}class C { @Value("#{ {1, 2}.size() } items") int n; }`, [
      ["size", t.function(t.propertyName)],
      [" items", t.string],
    ]);
  });
});

it("keeps $ inside a Java identifier word", () => {
  const doc = "class A { int my$var = $tmp + a.b; }";
  const state = EditorState.create({ doc, extensions: [java] });
  const word = (text: string, at = 1) => {
    const range = state.wordAt(doc.indexOf(text) + at)!;
    return state.sliceDoc(range.from, range.to);
  };
  expect(word("my$var")).toBe("my$var");
  expect(word("$var", 2)).toBe("my$var");
  expect(word("$tmp")).toBe("$tmp");
  expect(word("a.b")).toBe("a");
});
