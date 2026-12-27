import "./index";
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { languageSemantics } from "../index";
import {
  concatInterpolationChanges,
  concatenationToInterpolationChanges,
  interpolationToConcatenationChanges,
  phpConcatInterpolationIntentions,
} from "./concatInterpolation";

const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);
const OPEN = "<?php ";

/** The state of `code` after `<?php `, with the caret at the `|`. */
function stateOf(code: string, readOnly = false) {
  const caret = OPEN.length + code.indexOf("|");
  return completedSyntaxState(
    EditorState.create({
      doc: OPEN + code.replace("|", ""),
      selection: { anchor: caret },
      extensions: [support!, EditorState.readOnly.of(readOnly)],
    }),
  );
}

function exprState(expr: string) {
  return completedSyntaxState(
    EditorState.create({
      doc: `${OPEN}${expr};`,
      selection: { anchor: OPEN.length },
      extensions: [support!],
    }),
  );
}

/** `expr` with the conversion at its start applied, or null when none is offered. */
function forwardExpr(expr: string): string | null {
  const state = exprState(expr);
  const changes = concatenationToInterpolationChanges(state, OPEN.length);
  if (!changes) return null;
  const doc = state.update({ changes }).state.doc.toString();
  return doc.slice(OPEN.length, -1);
}

function reverseExpr(expr: string): string | null {
  const state = exprState(expr);
  const changes = interpolationToConcatenationChanges(state, OPEN.length);
  if (!changes) return null;
  const doc = state.update({ changes }).state.doc.toString();
  return doc.slice(OPEN.length, -1);
}

/** `code` with the combined conversion at the `|` applied, or null when none is offered. */
function converted(code: string): string | null {
  const state = stateOf(code);
  const found = concatInterpolationChanges(state, state.selection.main.head);
  return found && state.update({ changes: found.changes }).state.doc.toString().slice(OPEN.length);
}

function forward(code: string): string | null {
  const state = stateOf(code);
  const changes = concatenationToInterpolationChanges(state, state.selection.main.head);
  return changes && state.update({ changes }).state.doc.toString().slice(OPEN.length);
}

const VARS: Record<string, string> = {
  $name: "World",
  $a: "A",
  $b: "B",
  $c: "C",
  $d: "D",
  $x: "X",
};

function splitConcat(expr: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === ".") {
      parts.push(expr.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts;
}

function decodeSingle(body: string): string {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === "\\" && (body[i + 1] === "\\" || body[i + 1] === "'")) {
      out += body[i + 1]!;
      i++;
    } else out += c;
  }
  return out;
}

function decodeDouble(body: string, vars: Record<string, string>): string {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === "\\") {
      const next = body[i + 1];
      if (next === undefined) {
        out += "\\";
        continue;
      }
      if (next === "n") {
        out += "\n";
        i++;
        continue;
      }
      if (next === "r") {
        out += "\r";
        i++;
        continue;
      }
      if (next === "t") {
        out += "\t";
        i++;
        continue;
      }
      if (next === "v") {
        out += "\v";
        i++;
        continue;
      }
      if (next === "e") {
        out += "\x1b";
        i++;
        continue;
      }
      if (next === "f") {
        out += "\f";
        i++;
        continue;
      }
      if (next === "\\" || next === '"' || next === "$") {
        out += next;
        i++;
        continue;
      }
      if (next === "x" && /[0-9A-Fa-f]/.test(body[i + 2] ?? "")) {
        let j = i + 2;
        let digits = "";
        while (digits.length < 2 && /[0-9A-Fa-f]/.test(body[j] ?? "")) digits += body[j++];
        out += String.fromCharCode(parseInt(digits, 16));
        i = j - 1;
        continue;
      }
      if (next === "u" && body[i + 2] === "{") {
        const close = body.indexOf("}", i + 3);
        const hex = close > 0 ? body.slice(i + 3, close) : "";
        if (close > 0 && /^[0-9A-Fa-f]+$/.test(hex)) {
          out += String.fromCodePoint(parseInt(hex, 16));
          i = close;
          continue;
        }
      }
      if (/[0-7]/.test(next)) {
        let j = i + 1;
        let digits = "";
        while (digits.length < 3 && /[0-7]/.test(body[j] ?? "")) digits += body[j++];
        out += String.fromCharCode(parseInt(digits, 8) & 0xff);
        i = j - 1;
        continue;
      }
      out += "\\";
      continue;
    }
    if (c === "{") {
      const close = body.indexOf("}", i + 1);
      if (close > 0 && body[i + 1] === "$") {
        const name = body.slice(i + 1, close);
        if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          out += vars[name] ?? "";
          i = close;
          continue;
        }
      }
    }
    if (c === "$") {
      if (body[i + 1] === "{") {
        const close = body.indexOf("}", i + 2);
        const name = close > 0 ? body.slice(i + 2, close) : "";
        if (close > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          out += vars[`$${name}`] ?? "";
          i = close;
          continue;
        }
      }
      const match = /^\$[A-Za-z_][A-Za-z0-9_]*/.exec(body.slice(i));
      if (match) {
        out += vars[match[0]] ?? "";
        i += match[0].length - 1;
        continue;
      }
    }
    out += c;
  }
  return out;
}

function evalOperand(raw: string, vars: Record<string, string>): string {
  let part = raw;
  if ((part[0] === "b" || part[0] === "B") && (part[1] === "'" || part[1] === '"')) part = part.slice(1);
  if (part.startsWith("$")) return vars[part] ?? "";
  if (part.startsWith("'") && part.endsWith("'")) return decodeSingle(part.slice(1, -1));
  if (part.startsWith('"') && part.endsWith('"')) return decodeDouble(part.slice(1, -1), vars);
  throw new Error(`Unsupported PHP expression: ${raw}`);
}

function evalPhp(expr: string, vars: Record<string, string>): string {
  return splitConcat(expr)
    .map((part) => evalOperand(part, vars))
    .join("");
}

describe("PHP concatenation and string interpolation", () => {
  it.each([
    [String.raw`"\1" . '2'`, null],
    [String.raw`"\x" . '0'`, null],
    [String.raw`"\x4" . '1' . $a`, null],
    [String.raw`"\u" . '{41}'`, null],
    [String.raw`"\x41" . '2'`, String.raw`"\x412"`],
    [String.raw`"\\1" . '2'`, String.raw`"\\12"`],
    [String.raw`"\1" . $a . '2'`, String.raw`"\1{$a}2"`],
  ])("never joins two literals into a longer escape: %s", (expr, expected) => {
    expect(forwardExpr(expr)).toBe(expected);
  });

  it("converts concatenation to string interpolation", () => {
    expect(forwardExpr(`'Hello ' . $name`)).toBe(`"Hello $name"`);
    expect(forwardExpr(`$a . ' b'`)).toBe(`"$a b"`);
    expect(forwardExpr(`'a' . $b . 'c'`)).toBe(`"a{$b}c"`);
    expect(forwardExpr(`'a' . $b . ' c'`)).toBe(`"a$b c"`);
    expect(forwardExpr(`$a . $b`)).toBe(`"$a$b"`);
    expect(forwardExpr(`'a' . 'b'`)).toBe(`"ab"`);
    expect(forwardExpr(`$a . $b . 'c'`)).toBe(`"$a{$b}c"`);
    expect(forwardExpr(`'a' . $b . '[0]'`)).toBe(`"a{$b}[0]"`);
    expect(forwardExpr(`'' . $a`)).toBe(`"$a"`);
    expect(forwardExpr(`$a . ''`)).toBe(`"$a"`);
    expect(forwardExpr(`'' . ''`)).toBe(`""`);
  });

  it("braces variables where simple interpolation would change the value", () => {
    expect(forwardExpr(`$a . '1'`)).toBe(`"{$a}1"`);
    expect(forwardExpr(`$a . '_x'`)).toBe(`"{$a}_x"`);
    expect(forwardExpr(`$a . '->b'`)).toBe(`"{$a}->b"`);
    expect(forwardExpr(`$a . '?->b'`)).toBe(`"{$a}?->b"`);
    expect(forwardExpr(`$a . '[0]'`)).toBe(`"{$a}[0]"`);
    expect(forwardExpr(`$a . '-' . '>b'`)).toBe(`"{$a}->b"`);
    expect(forwardExpr(`$a . '?' . '->b'`)).toBe(`"{$a}?->b"`);
    expect(forwardExpr(`$a . ' b'`)).toBe(`"$a b"`);
    expect(forwardExpr(`$a . '-'`)).toBe(`"$a-"`);
    expect(forwardExpr(`$a . '' . $b`)).toBe(`"$a$b"`);
    expect(forwardExpr(`'{' . $a`)).toBe(`"{{$a}"`);
    expect(forwardExpr(`'a{' . $b`)).toBe(`"a{{$b}"`);
    expect(forwardExpr(`$a . '{' . $b`)).toBe(`"$a{{$b}"`);
  });

  it("escapes single-quoted literals for the double-quoted result", () => {
    expect(forwardExpr(String.raw`'it\'s ' . $name`)).toBe(`"it's $name"`);
    expect(forwardExpr(`'say "hi" ' . $name`)).toBe(String.raw`"say \"hi\" $name"`);
    expect(forwardExpr(`'$5 ' . $name`)).toBe(String.raw`"\$5 $name"`);
    expect(forwardExpr(`'a{$b}c' . $x`)).toBe(String.raw`"a{\$b}c$x"`);
    expect(forwardExpr(String.raw`'C:\Users\new' . $name`)).toBe(String.raw`"C:\Users\\new$name"`);
    expect(forwardExpr(String.raw`'dir\\' . $name`)).toBe(String.raw`"dir\\$name"`);
    expect(forwardExpr(String.raw`'a\\b' . $name`)).toBe(String.raw`"a\b$name"`);
    expect(forwardExpr(`"$" . $a . 'c'`)).toBe('"\\${$a}c"');
  });

  it("keeps double-quoted literal escapes verbatim", () => {
    expect(forwardExpr(String.raw`"a\n" . $b`)).toBe(String.raw`"a\n$b"`);
    expect(forwardExpr(String.raw`"\x41" . $b`)).toBe(String.raw`"\x41$b"`);
    expect(forwardExpr(String.raw`"\u{41}" . $b`)).toBe(String.raw`"\u{41}$b"`);
    expect(forwardExpr(String.raw`"\101" . $b`)).toBe(String.raw`"\101$b"`);
    expect(forwardExpr(String.raw`"say \"hi\"" . $b`)).toBe(String.raw`"say \"hi\"$b"`);
    expect(forwardExpr(String.raw`"costs \$5" . $b`)).toBe(String.raw`"costs \$5$b"`);
    expect(forwardExpr(String.raw`"\\x41" . $b`)).toBe(String.raw`"\\x41$b"`);
    expect(forwardExpr(String.raw`"$5" . $b`)).toBe(String.raw`"\$5$b"`);
  });

  it("accepts the caret anywhere in the chain", () => {
    expect(converted(`|'a' . $b;`)).toBe(`"a$b";`);
    expect(converted(`'a'| . $b;`)).toBe(`"a$b";`);
    expect(converted(`'a' |. $b;`)).toBe(`"a$b";`);
    expect(converted(`'a' . |$b;`)).toBe(`"a$b";`);
    expect(converted(`'a' . $b|;`)).toBe(`"a$b";`);
  });

  it("leaves other operands and operators alone", () => {
    for (const code of [
      `|foo() . 'a';`,
      `|'a' . foo();`,
      `|$o->p . 'a';`,
      `|$a[0] . 'b';`,
      `|Foo::BAR . 'a';`,
      `|'a' . 1;`,
      `|'a' . 1.5;`,
      `|'a' . true;`,
      `|'a' . null;`,
      `|'a' . $a + $b;`,
      `|'a' + $b . 'c';`,
      `|'a' . $b . foo();`,
      `|$a . $$b;`,
      "|$a . ${b};",
      `|'a' . "hi $name";`,
      `|"hi $name" . 'b';`,
      `|'a' . ("b");`,
      `|('a') . $b;`,
      `|('a' . $b);`,
      `|'a' . ($b . 'c');`,
      `|$a + $b;`,
      `|$a .= 'b';`,
      `|$a .= $b;`,
      `|$a += 'b';`,
      `|$a;`,
      `|'a';`,
      `|'';`,
      `|"a";`,
      `|"$a";`,
    ]) {
      expect(forward(code), code).toBeNull();
    }
    expect(forward(`('a' . |$b);`)).toBeNull();
    expect(forward(`(|'a' . $b);`)).toBeNull();
    expect(forward(`"{$a . |$b}";`)).toBeNull();
  });

  it("leaves comments, multiline chains, heredoc and nowdoc alone", () => {
    for (const code of [
      `|'a' /* c */ . $b;`,
      `|'a' . /* c */ $b;`,
      `|'a' . // c\n    $b;`,
      `|'a' .\n    $b;`,
      `|'a' . $b\n    . $c;`,
      `|'a' . <<<EOT\nhi\nEOT;`,
      `|'a' . <<<'EOT'\nhi\nEOT;`,
    ]) {
      expect(forward(code), code).toBeNull();
    }
  });

  it("converts simple string interpolation to concatenation", () => {
    expect(reverseExpr(`"Hello $name"`)).toBe(`'Hello ' . $name`);
    expect(reverseExpr(`"$a b"`)).toBe(`$a . ' b'`);
    expect(reverseExpr(`"a{$b}c"`)).toBe(`'a' . $b . 'c'`);
    expect(reverseExpr('"a${b}c"')).toBe(`'a' . $b . 'c'`);
    expect(reverseExpr(`"$a$b"`)).toBe(`$a . $b`);
    expect(reverseExpr(`"$a$b$c"`)).toBe(`$a . $b . $c`);
    expect(reverseExpr(`"$a{$b}"`)).toBe(`$a . $b`);
    expect(reverseExpr('"${a}${b}"')).toBe(`$a . $b`);
    expect(reverseExpr(`"a$b"`)).toBe(`'a' . $b`);
    expect(reverseExpr(`"$a b$c"`)).toBe(`$a . ' b' . $c`);
    expect(reverseExpr(`"a$b c$d"`)).toBe(`'a' . $b . ' c' . $d`);
    expect(reverseExpr(`"$a-$b"`)).toBe(`$a . '-' . $b`);
    expect(reverseExpr(`"$a "`)).toBe(`$a . ' '`);
    expect(reverseExpr(`" $a"`)).toBe(`' ' . $a`);
    expect(reverseExpr(`"{ $a}"`)).toBe(`'{ ' . $a . '}'`);
    expect(reverseExpr(`"{{$a}}"`)).toBe(`'{' . $a . '}'`);
    expect(reverseExpr(`"{{$a}"`)).toBe(`'{' . $a`);
    expect(reverseExpr(`"$a}"`)).toBe(`$a . '}'`);
    expect(reverseExpr(`b"Hello $name"`)).toBe(`'Hello ' . $name`);
  });

  it("re-escapes literal parts for single quotes", () => {
    expect(reverseExpr(`"it's $name"`)).toBe(String.raw`'it\'s ' . $name`);
    expect(reverseExpr(String.raw`"say \"hi\" $name"`)).toBe(`'say "hi" ' . $name`);
    expect(reverseExpr(String.raw`"a\"b$c"`)).toBe(`'a"b' . $c`);
    expect(reverseExpr(String.raw`"costs \$5 for $name"`)).toBe(`'costs $5 for ' . $name`);
    expect(reverseExpr(String.raw`"a\$b$c"`)).toBe(`'a$b' . $c`);
    expect(reverseExpr(String.raw`"a\\b $name"`)).toBe(String.raw`'a\b ' . $name`);
    expect(reverseExpr(String.raw`"a\\nb$c"`)).toBe(String.raw`'a\nb' . $c`);
    expect(reverseExpr(String.raw`"C:\\Users\\$name"`)).toBe(String.raw`'C:\Users\\' . $name`);
    expect(reverseExpr(String.raw`"a\q$b"`)).toBe(String.raw`'a\q' . $b`);
    expect(reverseExpr(String.raw`"a\xZ$b"`)).toBe(String.raw`'a\xZ' . $b`);
  });

  it("leaves complex interpolation and unsupported escapes alone", () => {
    for (const literal of [
      `"Hello "`,
      `""`,
      `"$a"`,
      `"{$a}"`,
      '"${a}"',
      `'Hello $name'`,
      `"$"`,
      `"$5"`,
      `"$a->b"`,
      `"$a?->b $c"`,
      `"$a[0] $b"`,
      `"{$a->b} $c"`,
      `"{$a[0]} $c"`,
      `"{$a + 1} $c"`,
      `"{$a } $c"`,
      '"${$a} $c"',
      '"${a[0]} $c"',
      '"${a . b} $c"',
      '"${a->b} $c"',
      String.raw`"a\n$b"`,
      String.raw`"a\r$b"`,
      String.raw`"a\t$b"`,
      String.raw`"a\v$b"`,
      String.raw`"a\e$b"`,
      String.raw`"a\f$b"`,
      String.raw`"a\0$b"`,
      String.raw`"a\101$b"`,
      String.raw`"a\x41$b"`,
      String.raw`"a\u{41}$b"`,
      String.raw`"a\{b$c"`,
      String.raw`"a\{$b"`,
    ]) {
      expect(reverseExpr(literal), literal).toBeNull();
    }
    expect(reverseExpr(`<<<EOT\nHello $name\nEOT`)).toBeNull();
    expect(reverseExpr(`<<<'EOT'\nHello $name\nEOT`)).toBeNull();
  });

  it("converts interpolation where concatenation keeps the grouping", () => {
    expect(converted(`$x = |"Hello $name";`)).toBe(`$x = 'Hello ' . $name;`);
    expect(converted(`return |"Hello $name";`)).toBe(`return 'Hello ' . $name;`);
    expect(converted(`echo |"Hello $name";`)).toBe(`echo 'Hello ' . $name;`);
    expect(converted(`foo(|"Hello $name");`)).toBe(`foo('Hello ' . $name);`);
    expect(converted(`foo(msg: |"Hello $name");`)).toBe(`foo(msg: 'Hello ' . $name);`);
    expect(converted(`[|"Hello $name"];`)).toBe(`['Hello ' . $name];`);
    expect(converted(`array(|"Hello $name");`)).toBe(`array('Hello ' . $name);`);
    expect(converted(`$x = "Hel|lo $name";`)).toBe(`$x = 'Hello ' . $name;`);
    expect(converted(`|"Hello $name" . $x;`)).toBe(`'Hello ' . $name . $x;`);
    expect(converted(`$x . |"Hello $name";`)).toBe(`$x . 'Hello ' . $name;`);
    expect(converted(`$x == |"Hello $name";`)).toBe(`$x == 'Hello ' . $name;`);
    expect(converted(`|"Hello $name" == $x;`)).toBe(`'Hello ' . $name == $x;`);
    expect(converted(`$x ?? |"Hello $name";`)).toBe(`$x ?? 'Hello ' . $name;`);
    expect(converted(`$x ? |"Hello $name" : $y;`)).toBe(`$x ? 'Hello ' . $name : $y;`);
    expect(converted(`(|"Hello $name")[0];`)).toBe(`('Hello ' . $name)[0];`);
    expect(converted(`$x .= |"Hello $name";`)).toBe(`$x .= 'Hello ' . $name;`);
    expect(converted(`match ($x) { 1 => |"Hello $name", default => "Bye $name" };`)).toBe(
      `match ($x) { 1 => 'Hello ' . $name, default => "Bye $name" };`,
    );
  });

  it("leaves contexts where concatenation would regroup alone", () => {
    for (const code of [
      `|"Hello $name"[0];`,
      `|"Hello $name"->prop;`,
      `(int) |"Hello $name";`,
      `!|"Hello $name";`,
      `@|"Hello $name";`,
      `-|"Hello $name";`,
      `|"Hello $name" + 1;`,
      `|"Hello $name" << 1;`,
      `|"Hello $name" instanceof Foo;`,
      `clone |"Hello $name";`,
      `|"Hello $name"();`,
      `[...|"Hello $name"];`,
      `foo(...|"Hello $name");`,
      `"{$a["Hello $na|me"]}";`,
    ]) {
      expect(converted(code), code).toBeNull();
    }
  });

  it("is offered only at the caret on a chain or interpolated string", () => {
    expect(converted(`$x = |1 + 2;`)).toBeNull();
    expect(converted(`$x = |1; 'a' . $b;`)).toBeNull();
    expect(converted(`$x = 'a' . $b;|`)).toBeNull();
    expect(converted(`$x = "Hello $name";|`)).toBeNull();
    expect(converted(`|'a' . $b;`)).toBe(`"a$b";`);
    expect(converted(`$x = |"Hello $name";`)).toBe(`$x = 'Hello ' . $name;`);
    expect(converted(`$x = "Hel|lo $name";`)).toBe(`$x = 'Hello ' . $name;`);
  });

  it("preserves the runtime string value in both directions", () => {
    const forwardExpressions = [
      `'Hello ' . $name`,
      `$a . ' b'`,
      `'a' . $b . 'c'`,
      `'a' . $b . ' c'`,
      `$a . $b`,
      `'a' . 'b'`,
      String.raw`'it\'s ' . $name`,
      `'say "hi" ' . $name`,
      `'$5 ' . $name`,
      String.raw`'C:\Users\new' . $name`,
      String.raw`'dir\\' . $name`,
      String.raw`'a\\b' . $name`,
      `'a{$b}c' . $x`,
      `'{' . $a`,
      `'a{' . $b`,
      `'' . $a`,
      `$a . ''`,
      `'' . ''`,
      `$a . '1'`,
      `$a . '->b'`,
      `$a . '[0]'`,
      `$a . '-' . '>b'`,
      `'$' . $a`,
      `"$" . $a . 'c'`,
      String.raw`"a\n" . $b`,
      String.raw`"\x41" . $b`,
      String.raw`"\u{41}" . $b`,
      String.raw`"\101" . $b`,
      String.raw`"say \"hi\"" . $b`,
      String.raw`"costs \$5" . $b`,
      String.raw`"$5" . $b`,
      String.raw`"\\x41" . $b`,
      `b'Hello ' . $name`,
      String.raw`b"a\t" . $b`,
    ];
    for (const expr of forwardExpressions) {
      const result = forwardExpr(expr);
      expect(result, expr).not.toBeNull();
      expect(evalPhp(result!, VARS), expr).toBe(evalPhp(expr, VARS));
    }

    const reverseExpressions = [
      `"Hello $name"`,
      `"$a b"`,
      `"a{$b}c"`,
      '"a${b}c"',
      `"$a$b"`,
      `"a$b"`,
      `"$a b$c"`,
      `"$a-$b"`,
      `"$a "`,
      `" $a"`,
      `"it's $name"`,
      String.raw`"say \"hi\" $name"`,
      String.raw`"costs \$5 for $name"`,
      String.raw`"a\\b $name"`,
      String.raw`"a\\nb$c"`,
      String.raw`"C:\\Users\\$name"`,
      String.raw`"a\q$b"`,
      `"{ $a}"`,
      `"{{$a}}"`,
      `"{{$a}"`,
      `"$a}"`,
      `b"Hello $name"`,
    ];
    for (const expr of reverseExpressions) {
      const result = reverseExpr(expr);
      expect(result, expr).not.toBeNull();
      expect(evalPhp(result!, VARS), expr).toBe(evalPhp(expr, VARS));
    }
  });

  it("round-trips values forwards and backwards", () => {
    for (const concat of [
      `'Hello ' . $name`,
      `$a . ' b'`,
      `'a' . $b . 'c'`,
      `'a' . $b`,
      `$a . $b`,
      String.raw`'it\'s ' . $name`,
      `'say "hi" ' . $name`,
      `'$5 ' . $name`,
      `'a{' . $b`,
      `'{' . $a`,
      `'$' . $a`,
      `"$" . $a . 'c'`,
    ]) {
      const middle = forwardExpr(concat)!;
      expect(middle, concat).not.toBeNull();
      expect(evalPhp(middle, VARS), concat).toBe(evalPhp(concat, VARS));
      const back = reverseExpr(middle);
      expect(back, concat).not.toBeNull();
      expect(evalPhp(back!, VARS), concat).toBe(evalPhp(concat, VARS));
      expect(forwardExpr(back!)).toBe(middle);
    }

    for (const interpolated of [
      `"Hello $name"`,
      `"$a b"`,
      `"a{$b}c"`,
      '"a${b}c"',
      `"$a$b"`,
      `"it's $name"`,
      String.raw`"say \"hi\" $name"`,
      String.raw`"costs \$5 for $name"`,
      String.raw`"a\\b $name"`,
      `"{ $a}"`,
      `"{{$a}}"`,
      `b"Hello $name"`,
    ]) {
      const chain = reverseExpr(interpolated)!;
      expect(chain, interpolated).not.toBeNull();
      expect(evalPhp(chain, VARS), interpolated).toBe(evalPhp(interpolated, VARS));
      const back = forwardExpr(chain);
      expect(back, interpolated).not.toBeNull();
      expect(evalPhp(back!, VARS), interpolated).toBe(evalPhp(interpolated, VARS));
      expect(reverseExpr(back!)).toBe(chain);
    }
  });

  it("does not offer the same conversion twice", () => {
    const forwardState = stateOf(`|'a' . $b;`);
    const forwardChanges = concatenationToInterpolationChanges(forwardState, OPEN.length)!;
    const afterForward = completedSyntaxState(forwardState.update({ changes: forwardChanges }).state);
    expect(concatenationToInterpolationChanges(afterForward, OPEN.length)).toBeNull();
    expect(interpolationToConcatenationChanges(afterForward, OPEN.length)).not.toBeNull();

    const reverseState = stateOf(`|"a $b";`);
    const reverseChanges = interpolationToConcatenationChanges(reverseState, OPEN.length)!;
    const afterReverse = completedSyntaxState(reverseState.update({ changes: reverseChanges }).state);
    expect(interpolationToConcatenationChanges(afterReverse, OPEN.length)).toBeNull();
    expect(concatenationToInterpolationChanges(afterReverse, OPEN.length)).not.toBeNull();
  });

  it("is registered as a PHP intention in both directions", () => {
    const forwardView = new EditorView({ state: stateOf(`'Hello ' |. $name;`) });
    expect(phpConcatInterpolationIntentions(forwardView).map((i) => [i.id, i.label, i.icon])).toEqual([
      ["php.concatenationToInterpolation", "Convert concatenation to string interpolation", "bulb"],
    ]);
    expect(languageSemantics("php")!.intentions!(forwardView).map((i) => i.id)).toContain(
      "php.concatenationToInterpolation",
    );
    forwardView.destroy();

    const reverseView = new EditorView({ state: stateOf(`"Hello $na|me";`) });
    expect(phpConcatInterpolationIntentions(reverseView).map((i) => [i.id, i.label, i.icon])).toEqual([
      ["php.interpolationToConcatenation", "Convert string interpolation to concatenation", "bulb"],
    ]);
    expect(languageSemantics("php")!.intentions!(reverseView).map((i) => i.id)).toContain(
      "php.interpolationToConcatenation",
    );
    reverseView.destroy();
  });

  it("is a PHP intention that works on the text at the time it runs", () => {
    const view = new EditorView({ state: stateOf(`|'a' . $b;`) });
    const intentions = phpConcatInterpolationIntentions(view);
    expect(intentions.map((i) => [i.id, i.label])).toEqual([
      ["php.concatenationToInterpolation", "Convert concatenation to string interpolation"],
    ]);
    view.dispatch({ changes: { from: OPEN.length, insert: "$x = 1; " } });
    view.dispatch({ selection: { anchor: OPEN.length + "$x = 1; ".length } });
    void intentions[0]!.run();
    expect(view.state.doc.toString()).toBe(`<?php $x = 1; "a$b";`);
    view.destroy();

    const switched = new EditorView({ state: stateOf(`|'a' . $b;`) });
    const stale = phpConcatInterpolationIntentions(switched);
    switched.dispatch({
      changes: { from: OPEN.length, to: switched.state.doc.length, insert: `"a $b";` },
      selection: { anchor: OPEN.length },
    });
    expect(phpConcatInterpolationIntentions(switched).map((i) => i.id)).toEqual(["php.interpolationToConcatenation"]);
    void stale[0]!.run();
    expect(switched.state.doc.toString()).toBe(`<?php "a $b";`);
    switched.destroy();
  });

  it("is not offered in a read-only editor or for a selection", () => {
    for (const code of [`|'a' . $b;`, `|"a $b";`]) {
      const readOnly = new EditorView({ state: stateOf(code, true) });
      expect(phpConcatInterpolationIntentions(readOnly)).toEqual([]);
      readOnly.destroy();
    }
    const view = new EditorView({ state: stateOf(`|'a' . $b;`) });
    view.dispatch({ selection: { anchor: OPEN.length, head: OPEN.length + 3 } });
    expect(phpConcatInterpolationIntentions(view)).toEqual([]);
    view.destroy();
  });

  it("leaves strings of embedded HTML and JavaScript alone", () => {
    const doc = `<script>var a = "x $y"; var b = 'x' . y;</script>\n<?php $b = "x $y";\n`;
    const state = completedSyntaxState(EditorState.create({ doc, extensions: [support!] }));
    expect(interpolationToConcatenationChanges(state, doc.indexOf(`"x $y"`))).toBeNull();
    expect(concatenationToInterpolationChanges(state, doc.indexOf(`'x' . y`))).toBeNull();
    const phpString = doc.lastIndexOf(`"x $y"`);
    const changes = interpolationToConcatenationChanges(state, phpString);
    expect(changes).not.toBeNull();
    expect(state.update({ changes: changes! }).state.doc.toString()).toBe(
      `<script>var a = "x $y"; var b = 'x' . y;</script>\n<?php $b = 'x ' . $y;\n`,
    );
  });
});
