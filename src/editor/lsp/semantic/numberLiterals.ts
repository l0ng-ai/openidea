/**
 * IDEA's number intentions for Java, JavaScript and TypeScript: write the integer literal at the
 * caret in another base, and add or remove the underscores between digit groups.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../lsp";

type Family = "java" | "javascript";
type Radix = 2 | 8 | 10 | 16;

const NODES: Record<Family, ReadonlySet<string>> = {
  java: new Set(["IntegerLiteral", "FloatingPointLiteral"]),
  javascript: new Set(["Number"]),
};
const PREFIX: Record<Family, Record<Radix, string>> = {
  java: { 2: "0b", 8: "0", 10: "", 16: "0x" },
  javascript: { 2: "0b", 8: "0o", 10: "", 16: "0x" },
};
const DIGITS: Record<Radix, RegExp> = { 2: /^[01]+$/, 8: /^[0-7]+$/, 10: /^\d+$/, 16: /^[\da-f]+$/i };

interface IntegerLiteral {
  radix: Radix;
  prefix: string;
  /** Without underscores. */
  digits: string;
  /** `L` of a Java long, `n` of a BigInt. */
  suffix: string;
}

function parseInteger(text: string, family: Family): IntegerLiteral | null {
  const [, prefix, body, suffix] = /^(0[xbo]|0(?=[\d_]))?([\da-f_]+)([ln]?)$/i.exec(text) ?? [];
  if (!body) return null;
  // `017` is octal in Java; in JavaScript it is a legacy form that takes no underscores.
  if (prefix === "0" && family === "javascript") return null;
  const radix = !prefix ? 10 : /x/i.test(prefix) ? 16 : /b/i.test(prefix) ? 2 : 8;
  const digits = body.replaceAll("_", "");
  return DIGITS[radix].test(digits) ? { radix, prefix: prefix ?? "", digits, suffix: suffix! } : null;
}

/** `1234567` → `1_234_567`; hexadecimal and binary digits go in fours. */
const grouped = (digits: string, radix: Radix) =>
  digits.replace(radix === 16 || radix === 2 ? /\B(?=(?:.{4})+$)/g : /\B(?=(?:.{3})+$)/g, "_");

/** `text` in base `radix`, or null when it isn't an integer or can't be written that way. */
function converted(text: string, radix: Radix, family: Family): string | null {
  const literal = parseInteger(text, family);
  if (!literal || literal.radix === radix) return null;
  const from = { 2: "0b", 8: "0o", 10: "", 16: "0x" }[literal.radix];
  const value = BigInt(from + literal.digits);
  // Zero reads the same in every base.
  if (!value) return null;
  if (family === "java") {
    const sign = 1n << (literal.suffix ? 63n : 31n);
    if (value >= sign * 2n) return null;
    // A decimal literal has no sign bit: `0xFFFFFFFF` is -1. `2147483648` is only valid after a minus.
    if (radix === 10 ? value >= sign : literal.radix === 10 && value > sign) return null;
  }
  const digits = value.toString(radix);
  return PREFIX[family][radix] + (text.includes("_") ? grouped(digits, radix) : digits) + literal.suffix;
}

/** `text` with underscores between its digit groups, or null when it has no group to split off. */
function withUnderscores(text: string, family: Family): string | null {
  const integer = parseInteger(text, family);
  let out: string;
  if (integer) out = integer.prefix + grouped(integer.digits, integer.radix) + integer.suffix;
  else {
    const [, whole, fraction = "", rest] = /^(0|[1-9]\d*|(?=\.\d))(\.\d*)?((?:e[+-]?\d+)?[fd]?)$/i.exec(text) ?? [];
    if (whole === undefined) return null;
    out = grouped(whole, 10) + fraction.replace(/\d{3}(?=\d)/g, "$&_") + rest!;
  }
  return out === text ? null : out;
}

function literalAt(state: EditorState, pos: number, family: Family) {
  for (const side of [1, -1] as const) {
    const { name, from, to } = syntaxTree(state).resolveInner(pos, side);
    // The Java grammar ends `0x1__0` at the double underscore.
    if (NODES[family].has(name) && !/^[\w$]/.test(state.sliceDoc(to, to + 1)))
      return { from, to, text: state.sliceDoc(from, to) };
  }
  return null;
}

export function numberLiteralIntentions(view: EditorView, family: Family): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const literal = literalAt(state, state.selection.main.head, family);
  if (!literal) return [];

  const intention = (id: string, label: string, rewrite: (text: string) => string | null): ContributedIntention[] =>
    rewrite(literal.text) === null
      ? []
      : [
          {
            id: `number.${id}`,
            label,
            icon: "bulb",
            run: () => {
              // The document may have changed while the popup waited for the language server.
              const caret = view.state.selection.main.head;
              const now = literalAt(view.state, caret, family);
              const insert = now && rewrite(now.text);
              if (!insert) return;
              const { from, to } = now;
              view.dispatch({
                changes: { from, to, insert },
                selection: { anchor: Math.min(caret, from + insert.length) },
                userEvent: "input",
                scrollIntoView: true,
              });
            },
          },
        ];

  // `0xff.toString()` is a call; `255.toString()` is a syntax error.
  const beforeDot = state.sliceDoc(literal.to, literal.to + 1) === ".";
  return [
    ...(beforeDot ? [] : intention("toDecimal", tx("Convert to decimal"), (text) => converted(text, 10, family))),
    ...intention("toHex", tx("Convert to hex"), (text) => converted(text, 16, family)),
    ...intention("toBinary", tx("Convert to binary"), (text) => converted(text, 2, family)),
    ...intention("toOctal", tx("Convert to octal"), (text) => converted(text, 8, family)),
    ...(literal.text.includes("_")
      ? intention("removeUnderscores", tx("Remove underscores from number"), (text) => text.replaceAll("_", ""))
      : intention("insertUnderscores", tx("Insert underscores into number"), (text) => withUnderscores(text, family))),
  ];
}
