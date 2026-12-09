/**
 * C#'s kinds of type: csharp-ls (Roslyn) reports interface, enum, struct and
 * type parameter as their own token types, and each gets its own colour (unset,
 * the class name's, as in Rider's defaults). The predefined types (`int`,
 * `string`, …) colour as keywords, the way Rider and Visual Studio show them.
 */
import type { Text } from "@codemirror/state";
import { registerLanguageSemantics, type LanguageSemantics } from "../languages";

const TYPE_KIND_CLASS: Record<string, string> = {
  interface: "cm-sem-csharp-interface",
  enum: "cm-sem-csharp-enum",
  struct: "cm-sem-csharp-struct",
  typeParameter: "cm-sem-csharp-type-parameter",
};

/** The kinds of type whose name can be a predefined type. */
const TYPE_TOKENS = new Set(["type", "class", "struct", "interface", "enum", "builtinType"]);

/** C#'s predefined type names, which Rider and Visual Studio colour as keywords. */
const PREDEFINED_TYPES = new Set([
  "bool",
  "byte",
  "char",
  "decimal",
  "double",
  "dynamic",
  "float",
  "int",
  "long",
  "nint",
  "nuint",
  "object",
  "sbyte",
  "short",
  "string",
  "uint",
  "ulong",
  "ushort",
]);

/** Longest name in `PREDEFINED_TYPES`, so a word of this length can be one. */
const MAX_PREDEFINED = 7;

/** Whether the name at `from` is a predefined type (`integerQueue` is not `int`). */
const predefinedAt = (doc: Text, from: number): boolean => {
  const word = /^\w+/.exec(doc.sliceString(from, from + MAX_PREDEFINED))?.[0];
  return !!word && word.length <= MAX_PREDEFINED && PREDEFINED_TYPES.has(word);
};

/**
 * C#'s control-flow keywords, which Rider and Visual Studio colour apart from
 * other keywords. csharp-ls sends them all as plain `keyword` tokens, so they
 * are told apart by text, the way the predefined types above are.
 */
const CONTROL_FLOW_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "foreach",
  "while",
  "switch",
  "case",
  "return",
  "break",
  "continue",
  "throw",
  "try",
  "catch",
  "finally",
  "yield",
  "goto",
]);

/** Whether the word at `from` is one of the control-flow keywords. */
const controlFlowAt = (doc: Text, from: number): boolean => {
  const word = /^\w+/.exec(doc.sliceString(from, from + "continue".length))?.[0];
  return !!word && CONTROL_FLOW_KEYWORDS.has(word);
};

const csharpSemantics: LanguageSemantics = {
  tokenClasses({ type, classes, from, doc }) {
    // The predefined types (`int`, `string`, …) colour as keywords, not as the
    // class or struct name they would otherwise take: the generic mapping gave
    // the token the type colour, Roslyn's `defaultLibrary` modifier the builtin
    // one, and a `struct`/`interface`/… token its kind's — all go. Since
    // csharp-ls 0.28 the names also arrive as plain `keyword` tokens, which the
    // generic mapping leaves unclassed; the text check recolours them the same.
    if ((TYPE_TOKENS.has(type) || type === "keyword") && predefinedAt(doc, from)) {
      for (const cls of ["cm-sem-type", "cm-sem-builtin", ...Object.values(TYPE_KIND_CLASS)]) {
        const i = classes.indexOf(cls);
        if (i >= 0) classes.splice(i, 1);
      }
      classes.push("cm-sem-csharp-predefined-type");
      return;
    }
    // The control-flow keywords take their own attribute; other keywords stay
    // unclassed and keep the Keyword colour from the syntax highlighting.
    if (type === "keyword" && controlFlowAt(doc, from)) {
      classes.push("cm-sem-csharp-control-flow");
      return;
    }
    if (Object.hasOwn(TYPE_KIND_CLASS, type)) classes.push(TYPE_KIND_CLASS[type]!);
  },
};

registerLanguageSemantics("csharp", csharpSemantics);
