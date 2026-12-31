import type { Text } from "@codemirror/state";
import type { Tree } from "@lezer/common";
import type { LanguageSemantics, SemanticRange } from "../languages";
import { registerLanguageSemantics } from "../languages";
import { phpArrayPushSingleElementFixes, phpArrayPushSingleElementIntentions } from "./arrayPushSingleElement";
import { phpArrowFunctionIntentions } from "./arrowFunction";
import { phpConcatInterpolationIntentions } from "./concatInterpolation";
import { phpConstructAt, phpConstructDocumentation } from "./constructs";
import { phpGenerateEntries } from "./generate";
import { phpHighlight } from "./highlighting";
import { phpIfStatementIntentions } from "./ifStatements";
import { phpStatementIntentions } from "./statementIntentions";
import { phpInvertIfIntentions } from "./invertIf";
import { phpIssetNestedAccessFixes, phpIssetNestedAccessIntentions } from "./issetNestedAccess";
import { phpMissingKeywords } from "./keywords";
import { phpModernCallFixes, phpModernCallIntentions } from "./modernCalls";
import { phpLocalName } from "./locals";
import { phpDocIntentions } from "./phpDoc";
import { phpPromotePropertyIntentions } from "./promoteProperty";
import { phpPropertyIntentions } from "./propertyActions";
import { phpReplaceQuotesIntentions } from "./replaceQuotes";
import { phpShortArrayIntentions } from "./shortArray";
import { phpTraditionalArrayLiteralFixes, phpTraditionalArrayLiteralIntentions } from "./traditionalArrayLiteral";
import { phpUnnecessaryDoubleQuotesFixes } from "./unnecessaryDoubleQuotes";
import { phpUnnecessaryElseBranchFixes, phpUnnecessaryElseBranchIntentions } from "./unnecessaryElseBranch";
import { phpShortListIntentions } from "./shortList";
import { phpSwitchMatchFixes, phpSwitchMatchIntentions } from "./switchMatch";
import { phpVoidReturnValueFixes, phpVoidReturnValueIntentions } from "./voidReturnValue";
import { phpUnnecessaryStopStatementFixes, phpUnnecessaryStopStatementIntentions } from "./unnecessaryStopStatement";

const STYLE = {
  namedArgument: "cm-sem-php-named-argument",
  this: "cm-sem-php-this",
  variable: "cm-sem-variable",
  promotedProperty: "cm-sem-php-promoted-property",
  enumCase: "cm-sem-php-enum-case",
  classConstant: "cm-sem-php-class-constant",
  classReference: "cm-sem-php-class-reference",
  cast: "cm-sem-php-cast",
  attributeBracket: "cm-sem-php-attribute-bracket",
  metadata: "cm-sem-annotation",
  predefinedType: "cm-sem-type cm-sem-builtin",
  keyword: "cm-sem-keyword",
  parameter: "cm-sem-parameter",
  field: "cm-sem-property",
  staticField: "cm-sem-property cm-sem-static",
  functionCall: "cm-sem-function",
  constant: "cm-sem-constant",
};

/** One pass for local syntax and rainbow names, only where the server left gaps. */
function phpRanges(tree: Tree, doc: Text, rainbow?: (name: string) => string, from = 0, to = doc.length) {
  const ranges: SemanticRange[] = [];
  tree.iterate({
    from,
    to,
    enter(cursor) {
      if (cursor.from === cursor.to) return;
      const node = cursor.node;
      const style = phpHighlight(node, doc);
      const local = rainbow && node.name === "VariableName" && phpLocalName(node, doc);
      if (!style && !local) return;
      let className = style ? STYLE[style] : "";
      if (local && rainbow) className = className ? `${className} ${rainbow(local)}` : rainbow(local);
      ranges.push({ from: node.from, to: node.to, className, source: "fallback" });
    },
  });
  return ranges;
}

const phpSemantics: LanguageSemantics = {
  constructAt: (state, pos) => phpConstructAt(state, pos, "php"),
  constructDocumentation: (name) => phpConstructDocumentation("php", name),
  missingKeywords: phpMissingKeywords,
  fallbackRanges: (tree, doc, rainbow) => phpRanges(tree, doc, rainbow),
  rangesIn: (tree, doc, windows, rainbow) => ({
    syntax: [],
    fallback: windows.flatMap(({ from, to }) => phpRanges(tree, doc, rainbow, from, to)),
  }),
  tokenClasses(token) {
    const { tree, doc, from, classes, type } = token;
    const node = tree?.resolveInner(from, 1);
    const style = node && phpHighlight(node, doc);
    // `Foo::BAR` alone cannot distinguish a class constant from an enum case.
    if (type === "enumMember" && style !== "classConstant") classes.push(STYLE.enumCase);
    else if (style === "constant") {
      if (classes.includes("cm-sem-constant") || type === "classConstant") classes.push(STYLE.classConstant);
      else if (!classes.length) classes.push(STYLE.constant);
    } else if (style) {
      // A server can report the same name as a method, a builtin or a field.
      // Keep its role and modifiers, adding finer PHP roles where syntax is conclusive.
      switch (style) {
        case "functionCall":
        case "parameter":
        case "field":
        case "staticField":
        case "variable":
          if (!classes.length) classes.push(STYLE[style]);
          break;
        default:
          classes.push(STYLE[style]);
      }
    }
    if (
      style === "namedArgument" ||
      style === "constant" ||
      (node?.name === "VariableName" && !phpLocalName(node, doc))
    )
      token.local = false;
  },
  intentions: (view) => [
    ...phpReplaceQuotesIntentions(view),
    ...phpConcatInterpolationIntentions(view),
    ...phpShortArrayIntentions(view),
    ...phpTraditionalArrayLiteralIntentions(view),
    ...phpShortListIntentions(view),
    ...phpArrowFunctionIntentions(view),
    ...phpPromotePropertyIntentions(view),
    ...phpPropertyIntentions(view),
    ...phpInvertIfIntentions(view),
    ...phpIfStatementIntentions(view),
    ...phpStatementIntentions(view),
    ...phpDocIntentions(view),
    ...phpUnnecessaryStopStatementIntentions(view),
    ...phpUnnecessaryElseBranchIntentions(view),
    ...phpSwitchMatchIntentions(view),
    ...phpIssetNestedAccessIntentions(view),
    ...phpArrayPushSingleElementIntentions(view),
    ...phpModernCallIntentions(view),
    ...phpVoidReturnValueIntentions(view),
  ],
  // Alt+Enter lists local rows from `intentions`, not `quickFixes`: the caret intention covers
  // `array` to `(`, and `phpTraditionalArrayLiteralIntentions` adds the row elsewhere without
  // duplicating it. The quick fixes serve hover, Alt+Shift+Enter and the Problems view.
  quickFixes: (view, from, to) => [
    ...phpUnnecessaryStopStatementFixes(view, from, to),
    ...phpUnnecessaryElseBranchFixes(view, from, to),
    ...phpSwitchMatchFixes(view, from, to),
    ...phpIssetNestedAccessFixes(view, from, to),
    ...phpTraditionalArrayLiteralFixes(view, from, to),
    ...phpUnnecessaryDoubleQuotesFixes(view, from, to),
    ...phpArrayPushSingleElementFixes(view, from, to),
    ...phpModernCallFixes(view, from, to),
    ...phpVoidReturnValueFixes(view, from, to),
  ],
  generate: phpGenerateEntries,
};

registerLanguageSemantics("php", phpSemantics);
