/**
 * Python's semantic highlighting beyond the LSP tokens (PyCharm's category
 * colours): symbol kinds from the parse tree, syntax ranges the server never
 * reports, and fallbacks while the server is pending.
 */
import type { LanguageSemantics } from "../languages";
import { registerLanguageSemantics } from "../languages";
import {
  pythonFallbackRanges,
  pythonRangesIn,
  pythonSymbolClasses,
  pythonSymbolKindAt,
  pythonSymbolKinds,
  pythonSyntaxRanges,
  type PythonSymbolKind,
} from "./highlight";
import { implementPythonAbstractMethods, overridePythonMethods, pythonMemberIntentions } from "./members";
import { pythonGenerateEntries } from "./generate";
import { pythonCreateFixes } from "./createFromUsage";
import { pythonTypeHintIntentions } from "./typeHints";
import { pythonStringIntentions } from "./stringFormat";
import { pythonQuoteIntentions } from "./quotes";
import { pythonRawStringIntentions } from "./rawString";
import { pythonCopyStringIntentions } from "./copyString";
import { pythonTripleQuotedIntentions } from "./tripleQuoted";
import { pythonCollectionIntentions } from "./collections";
import { pythonDictFormIntentions } from "./dictForm";
import { pythonDocstringIntentions } from "./docstring";
import { pythonDocstringTypeIntentions } from "./docstringTypes";
import { pythonInvertIfIntentions } from "./invertIf";
import { pythonDeMorganIntentions } from "./deMorgan";
import { pythonFlipComparisonIntentions } from "./flipComparison";
import { pythonNegateComparisonIntentions } from "./negateComparison";
import { pythonConditionalIntentions } from "./conditional";
import { pythonSplitIfIntentions } from "./splitIf";
import { pythonLambdaIntentions } from "./lambdaToFunction";
import { pythonComprehensionIntentions } from "./comprehension";
import { pythonForToComprehensionIntentions } from "./forToComprehension";
import { pythonLibraryImports } from "./libraryImports";
import { pythonImportStyleIntentions } from "./relativeImport";
import { pythonImportFormIntentions } from "./importForm";
import { pythonImportAliasIntentions } from "./importAlias";
import { pythonYieldFromIntentions } from "./yieldFrom";
import { pythonTypeCommentIntentions } from "./typeComment";
import { pythonMethodToPropertyIntentions } from "./methodToProperty";
import { pythonTemplateStringIntentions } from "./templateString";

/** Server tokens these kinds override: the kind's own classes replace the generic ones. */
const VARIABLE_KINDS = new Set<PythonSymbolKind>([
  "localVariable",
  "globalVariable",
  "instanceAttribute",
  "classAttribute",
  "constant",
  "property",
  "typeParameter",
  "unusedParameter",
]);
const SYMBOL_BASES = new Set([
  "cm-sem-variable",
  "cm-sem-global",
  "cm-sem-property",
  "cm-sem-constant",
  "cm-sem-type",
  "cm-sem-typeParameter",
  "cm-sem-parameter",
  "cm-sem-builtin",
]);

const pythonSemantics: LanguageSemantics = {
  symbolKinds: pythonSymbolKinds,
  symbolKindAt: pythonSymbolKindAt,
  syntaxRanges: (tree, doc, symbols, format) =>
    pythonSyntaxRanges(tree, doc, symbols as Map<string, PythonSymbolKind>, format),
  fallbackRanges: (tree, doc, rainbow, symbols) =>
    pythonFallbackRanges(tree, doc, rainbow, symbols as Map<string, PythonSymbolKind>),
  rangesIn: (tree, doc, windows, rainbow, format) => pythonRangesIn(tree, doc, windows, rainbow, format),
  // Decorators and the first statement of a body can sit some text before the node they classify.
  rangesReach: 300,
  tokenClasses({ type, modifiers, kind, classes }) {
    if (modifiers.includes("static")) classes.push("cm-sem-python-static");
    if (type === "method") classes.push("cm-sem-python-method-call");
    if (modifiers.includes("defaultLibrary")) classes.push("cm-sem-python-builtin");
    if (kind && VARIABLE_KINDS.has(kind as PythonSymbolKind)) {
      for (let j = classes.length - 1; j >= 0; j--) if (SYMBOL_BASES.has(classes[j]!)) classes.splice(j, 1);
      classes.push(...pythonSymbolClasses(kind as PythonSymbolKind).split(" "));
    }
  },
  isLocal: ({ type, kind }) => (kind ? kind === "localVariable" || kind === "parameter" : type === "parameter"),
  intentions: (view) => {
    const { from, to } = view.state.selection.main;
    return [
      ...pythonCreateFixes(view, from, to),
      ...pythonMemberIntentions(view),
      ...pythonStringIntentions(view),
      ...pythonQuoteIntentions(view),
      ...pythonRawStringIntentions(view),
      ...pythonCopyStringIntentions(view),
      ...pythonTripleQuotedIntentions(view),
      ...pythonCollectionIntentions(view),
      ...pythonDictFormIntentions(view),
      ...pythonDocstringIntentions(view),
      ...pythonDocstringTypeIntentions(view),
      ...pythonInvertIfIntentions(view),
      ...pythonDeMorganIntentions(view),
      ...pythonFlipComparisonIntentions(view),
      ...pythonNegateComparisonIntentions(view),
      ...pythonConditionalIntentions(view),
      ...pythonSplitIfIntentions(view),
      ...pythonLambdaIntentions(view),
      ...pythonYieldFromIntentions(view),
      ...pythonMethodToPropertyIntentions(view),
      ...pythonComprehensionIntentions(view),
      ...pythonForToComprehensionIntentions(view),
    ];
  },
  quickFixes: pythonCreateFixes,
  asyncIntentions: async (view, signal) =>
    (
      await Promise.all([
        pythonTypeHintIntentions(view, signal),
        pythonTypeCommentIntentions(view, signal),
        pythonLibraryImports(view, signal),
        pythonImportStyleIntentions(view, signal),
        pythonImportFormIntentions(view, signal),
        pythonImportAliasIntentions(view, signal),
        pythonTemplateStringIntentions(view, signal),
      ])
    ).flat(),
  implementMethods: implementPythonAbstractMethods,
  overrideMethods: overridePythonMethods,
  generate: pythonGenerateEntries,
};

registerLanguageSemantics("python", pythonSemantics);
