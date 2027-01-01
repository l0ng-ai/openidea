import type { Tree } from "@lezer/common";
import type { Text } from "@codemirror/state";
import { registerLanguageSemantics, type LanguageSemantics, type SemanticRange } from "../languages";
import { numberLiteralIntentions } from "../numberLiterals";
import { javaBreakStringIntentions } from "./breakString";
import { javaCStyleArrayDeclarationFixes, javaCStyleArrayDeclarationIntentions } from "./cStyleArrayDeclaration";
import { javaCopyStringIntentions } from "./copyString";
import { javaDeclarationRanges, javaFieldClass } from "./declarations";
import {
  javaDefaultNotLastCaseInSwitchFixes,
  javaDefaultNotLastCaseInSwitchIntentions,
} from "./defaultNotLastCaseInSwitch";
import { javaEscapeRanges } from "./escapes";
import { forLoopReplaceableByWhileFixes, forLoopReplaceableByWhileIntentions } from "./forLoopReplaceableByWhile";
import { javaLongLiteralLowercaseLFixes, javaLongLiteralLowercaseLIntentions } from "./longLiteralLowercaseL";
import { javaMissortedModifiersFixes, javaMissortedModifiersIntentions } from "./missortedModifiers";
import {
  javaMultipleVariablesInDeclarationFixes,
  javaMultipleVariablesInDeclarationIntentions,
} from "./multipleVariablesInDeclaration";
import { overrideJavaMethods } from "./overrideMethods";
import { reassignedAt } from "./reassigned";
import { javaSwapIfStatementsIntentions } from "./swapIfStatements";
import { javaTextBlockIntentions } from "./textBlock";
import {
  javaUnnecessaryBlockStatementFixes,
  javaUnnecessaryBlockStatementIntentions,
} from "./unnecessaryBlockStatement";
import {
  javaUnnecessaryLabelOnBreakStatementFixes,
  javaUnnecessaryLabelOnBreakStatementIntentions,
} from "./unnecessaryLabelOnBreakStatement";
import { javaUnnecessarySemicolonFixes, javaUnnecessarySemicolonIntentions } from "./unnecessarySemicolon";
import { javaUnterminatedLiteralRanges } from "./unterminated";

const TYPE_TOKENS = new Set(["class", "interface", "enum", "record", "annotation", "type", "typeParameter"]);

/** IntelliJ's Java kinds of type, each with its own colour (unset, the class name's). */
const TYPE_KIND_CLASS: Record<string, string> = {
  interface: "cm-sem-java-interface",
  enum: "cm-sem-java-enum",
  typeParameter: "cm-sem-java-type-parameter",
};

/** Contextual keywords `@lezer/java` parses as their own nodes but leaves uncoloured (`var` is coloured, but jdtls sends it as a type). */
const KEYWORD_NODES = new Set(["sealed", "permits", "record", "var"]);
const NAME_NODES = new Set(["Identifier", "Definition", "TypeName"]);
// What can follow `yield` when it names a variable: assignment, member access, an operand separator.
const NOT_YIELD_STATEMENT = /^\s*(?:[=.[;,)]|\+\+|--|[-+*/%&|^]=|<<=|>>>?=)/;
// A `case` label whose pattern ends here (a binding name or a record pattern's `)`): what follows is its guard.
const PATTERN_LABEL = /\bcase\s[^;{}]*[\w$)]\s*$/;

const keyword = (from: number, to: number): SemanticRange => ({
  from,
  to,
  className: "cm-sem-keyword",
  source: "syntax",
});

const wordAt = (doc: Text, from: number, word: string) =>
  doc.sliceString(from, from + word.length) === word &&
  !/^[\w$]/.test(doc.sliceString(from + word.length, from + word.length + 1));

/**
 * IntelliJ colours Java's contextual keywords as keywords. `yield` and `when` are identifiers to `@lezer/java`
 * (which doesn't parse switch rules or guards), so they are recognised from the surrounding text.
 */
export function javaKeywordRanges(tree: Tree, doc: Text, from?: number, to?: number): SemanticRange[] {
  const out: SemanticRange[] = [];
  const seen = new Set<number>();
  tree.iterate({
    from,
    to,
    enter(node) {
      if (KEYWORD_NODES.has(node.name)) {
        // `non-sealed` is one keyword; `@lezer/java` has nodes for `non` and `sealed` only.
        const nonSealed = node.name === "sealed" && doc.sliceString(Math.max(0, node.from - 4), node.from) === "non-";
        out.push(keyword(nonSealed ? node.from - 4 : node.from, node.to));
      } else if (NAME_NODES.has(node.name) && !seen.has(node.from)) {
        seen.add(node.from);
        const at = node.from;
        // One slice rules out both words for almost every name; `wordAt` then checks the rare match.
        const head = doc.sliceString(at, at + 5);
        // Text heuristics: a `yield` after a comment is missed. A grammar that parses Java 21 would replace them.
        if (head === "yield" && wordAt(doc, at, "yield")) {
          const before = doc.sliceString(Math.max(0, at - 200), at).trimEnd();
          if (/[;{}:]$|^$/.test(before) && !NOT_YIELD_STATEMENT.test(doc.sliceString(at + 5, at + 9)))
            out.push(keyword(at, at + 5));
        } else if (
          head.startsWith("when") &&
          wordAt(doc, at, "when") &&
          PATTERN_LABEL.test(doc.sliceString(Math.max(0, at - 300), at))
        ) {
          out.push(keyword(at, at + 4));
        }
      }
    },
  });
  return out;
}

const javaSemantics: LanguageSemantics = {
  overrideMethods: overrideJavaMethods,
  syntaxRanges: (tree, doc) => [
    ...javaKeywordRanges(tree, doc),
    ...javaEscapeRanges(tree, doc),
    ...javaUnterminatedLiteralRanges(tree, doc),
  ],
  fallbackRanges: (tree) => javaDeclarationRanges(tree),
  rangesIn: (tree, doc, windows) => ({
    syntax: [
      // Escapes are cached per literal and buffer, so the whole-tree pass stays cheap.
      ...javaEscapeRanges(tree, doc),
      ...windows.flatMap(({ from, to }) => [
        ...javaKeywordRanges(tree, doc, from, to),
        ...javaUnterminatedLiteralRanges(tree, doc, from, to),
      ]),
    ],
    fallback: windows.flatMap(({ from, to }) => javaDeclarationRanges(tree, from, to)),
  }),
  // `javaKeywordRanges` reads up to 300 characters before `yield` and `when`.
  rangesReach: 300,
  tokenClasses({ type, modifiers, classes, from, doc, tree }) {
    // Relies on jdtls sending only contextual keywords (`sealed`, `permits`, `record`, `non-sealed`) as `modifier` tokens.
    if (type === "modifier" || type === "keyword") classes.push("cm-sem-keyword");
    // Java colours JDK types and calls like any other: `defaultLibrary` (sent for JDK symbols) gets no colour of its own.
    const i = classes.indexOf("cm-sem-builtin");
    if (i >= 0) classes.splice(i, 1);
    // Nested types are `static` in Java, but IntelliJ italicises only static members, never type names.
    if (TYPE_TOKENS.has(type)) {
      const s = classes.indexOf("cm-sem-static");
      if (s >= 0) classes.splice(s, 1);
    }
    if (type === "property") classes.push(javaFieldClass(modifiers.includes("static"), modifiers.includes("readonly")));
    // IntelliJ colours an enum constant as a `static final` field (Class Fields › Constant), not a constant.
    if (type === "enumMember") {
      classes.splice(classes.indexOf("cm-sem-constant"), 1, "cm-sem-property");
      if (!classes.includes("cm-sem-static")) classes.push("cm-sem-static");
      classes.push(javaFieldClass(true, true));
    }
    if (Object.hasOwn(TYPE_KIND_CLASS, type)) classes.push(TYPE_KIND_CLASS[type]!);
    else if (type === "class" && modifiers.includes("abstract")) classes.push("cm-sem-java-abstract-class");
    const reassigned = tree && reassignedAt(tree, doc, from);
    if (reassigned) classes.push(`cm-sem-java-reassigned-${reassigned}`);
  },
  intentions: (view) => [
    ...javaBreakStringIntentions(view),
    ...javaTextBlockIntentions(view),
    ...javaCopyStringIntentions(view),
    ...numberLiteralIntentions(view, "java"),
    ...javaUnnecessaryLabelOnBreakStatementIntentions(view),
    ...forLoopReplaceableByWhileIntentions(view),
    ...javaLongLiteralLowercaseLIntentions(view),
    ...javaUnnecessaryBlockStatementIntentions(view),
    ...javaSwapIfStatementsIntentions(view),
    ...javaCStyleArrayDeclarationIntentions(view),
    ...javaMultipleVariablesInDeclarationIntentions(view),
    ...javaDefaultNotLastCaseInSwitchIntentions(view),
    ...javaMissortedModifiersIntentions(view),
    ...javaUnnecessarySemicolonIntentions(view),
  ],
  quickFixes: (view, from, to, problem) => [
    ...javaUnnecessaryLabelOnBreakStatementFixes(view, from, to),
    ...forLoopReplaceableByWhileFixes(view, from, to),
    ...javaLongLiteralLowercaseLFixes(view, from, to, problem),
    ...javaUnnecessaryBlockStatementFixes(view, from, to),
    // Before the split of the same declaration: Apply Quick Fix on the brackets takes the first.
    ...javaCStyleArrayDeclarationFixes(view, from, to),
    ...javaMultipleVariablesInDeclarationFixes(view, from, to),
    ...javaDefaultNotLastCaseInSwitchFixes(view, from, to),
    ...javaMissortedModifiersFixes(view, from, to),
    ...javaUnnecessarySemicolonFixes(view, from, to, problem),
  ],
};

registerLanguageSemantics("java", javaSemantics);
