import { describe, expect, it } from "vitest";
import { phpClassTail } from "./phpClassTail";

const klass = { kind: "class" as const, insertText: "AuthService", isSnippet: false };
/** `text` has the picked name typed as `AuthSer`; the tail goes where the caret `|` is. */
function tail(text: string, item: Parameters<typeof phpClassTail>[0] = klass, language = "php") {
  const start = text.indexOf("AuthSer");
  return phpClassTail(item, language, { from: 0, text: text.replace("|", "") }, start, start + "AuthSer".length);
}

describe("PHP class name completion tail", () => {
  it("adds :: to a class picked in an expression", () => {
    expect(tail("$x = AuthSer;")).toEqual({ text: "::", inside: false });
    expect(tail("AuthSer")).toEqual({ text: "::", inside: false });
    expect(tail("return \\App\\AuthSer;")).toEqual({ text: "::", inside: false });
    expect(tail("foo(AuthSer)")).toEqual({ text: "::", inside: false });
    expect(tail("$x = AuthSer;", { ...klass, kind: "enum" })).toEqual({ text: "::", inside: false });
  });

  it("adds () with the caret inside after new", () => {
    expect(tail("$a = new AuthSer;")).toEqual({ text: "()", inside: true });
    expect(tail("throw new \\App\\AuthSer")).toEqual({ text: "()", inside: true });
    expect(tail("$a = new AuthSer;", { ...klass, kind: "enum" })).toBeNull();
  });

  it("leaves names that are only named alone", () => {
    for (const text of [
      "use App\\AuthSer;",
      "class A extends AuthSer",
      "class A implements Foo, AuthSer",
      "if ($x instanceof AuthSer)",
      "try {} catch (AuthSer",
      "public function f(AuthSer",
      "public function f(int $a, ?AuthSer",
      "$f = fn(AuthSer",
      "private AuthSer",
      "public readonly ?AuthSer",
      "function f(): AuthSer",
      "function f(): ?AuthSer",
      "function f(int|AuthSer",
      "#[AuthSer",
      " * @param AuthSer",
      "// AuthSer",
      "public static ?AuthSer",
      '$x = "App\\AuthSer',
      "$x = 'it\\'s AuthSer",
    ])
      expect(tail(text), text).toBeNull();
  });

  it("knows a parameter list or a declaration that began on an earlier line", () => {
    const at = (above: string, text: string) =>
      phpClassTail(klass, "php", { from: 0, text }, text.indexOf("AuthSer"), text.length, above);
    expect(at("class A {\n  public function f(\n    int $a,\n", "    AuthSer")).toBeNull();
    expect(at("$f = fn(\n", "    ?AuthSer")).toBeNull();
    expect(at("class A implements\n    Foo,\n", "    AuthSer")).toBeNull();
    expect(at("function f(int $a) {\n", "    AuthSer")).toEqual({ text: "::", inside: false });
    expect(at("$x = foo(\n    $a,\n", "    AuthSer")).toEqual({ text: "::", inside: false });
    expect(at("use App\\Foo;\n\n", "AuthSer")).toEqual({ text: "::", inside: false });
  });

  it("leaves a name that already has what follows", () => {
    expect(tail("AuthSer::create()")).toBeNull();
    expect(tail("AuthSer(1)")).toBeNull();
    expect(tail("function f(AuthSer $a)")).toBeNull();
    expect(tail("AuthSer\\Sub")).toBeNull();
    expect(tail("AuthSerX")).toBeNull();
  });

  it("applies only to PHP classes", () => {
    expect(tail("$x = AuthSer;", klass, "typescript")).toBeNull();
    expect(tail("$x = AuthSer;", { ...klass, kind: "interface" as never })).toBeNull();
    expect(tail("$x = AuthSer;", { ...klass, isSnippet: true })).toBeNull();
  });
});
