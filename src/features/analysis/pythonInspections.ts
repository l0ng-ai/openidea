/** The Python inspections the IDE computes itself; they load with the first Python editor. */
import { registerEditorContribution } from "@/editor/api";
import { pythonInheritanceExtension } from "./inheritanceInspections";
import { pythonAugmentAssignmentInspection } from "./pythonAugmentAssignment";
import { pythonBroadExceptionInspection } from "./pythonBroadException";
import { pythonChainedComparisonsInspection } from "./pythonChainedComparisons";
import { pythonComparisonWithNoneInspection } from "./pythonComparisonWithNone";
import { pythonDecoratorOutsideClassInspection } from "./pythonDecoratorOutsideClass";
import { pythonDefaultArgumentInspection } from "./pythonDefaultArgument";
import { pythonDictCreationInspection } from "./pythonDictCreation";
import { pythonDivisionByZeroInspection } from "./pythonDivisionByZero";
import { pythonDuplicateDictKeysInspection } from "./pythonDuplicateDictKeys";
import { pythonIncorrectDocstringInspection } from "./pythonIncorrectDocstring";
import { pythonListCreationInspection } from "./pythonListCreation";
import { pythonLoopTargetInspection } from "./pythonLoopTargetInspection";
import { pythonMethodFirstArgAssignmentInspection } from "./pythonMethodFirstArgAssignment";
import { pythonMissingDocstringInspection } from "./pythonMissingDocstring";
import { pythonNestedDecoratorsInspection } from "./pythonNestedDecorators";
import { pythonPropertyDefinitionInspection } from "./pythonPropertyDefinition";
import { pythonRedundantParenthesesInspection } from "./pythonRedundantParentheses";
import { pythonSetFunctionToLiteralInspection } from "./pythonSetFunctionToLiteral";
import { pythonShadowingExtension } from "./pythonShadowing";
import { pythonShadowingBuiltinsInspection } from "./pythonShadowingBuiltins";
import { pythonSimplifyBooleanCheckInspection } from "./pythonSimplifyBooleanCheck";
import { pythonSingleQuotedDocstringInspection } from "./pythonSingleQuotedDocstring";
import { pythonSyntaxExtensions } from "./pythonSyntaxRunner";
import { pythonTrailingSemicolonInspection } from "./pythonTrailingSemicolon";
import { pythonUnnecessaryBackslashInspection } from "./pythonUnnecessaryBackslash";

/** The syntax-only inspections run together in one pass per editor view. */
const syntaxInspections = [
  pythonSimplifyBooleanCheckInspection,
  pythonLoopTargetInspection,
  pythonSingleQuotedDocstringInspection,
  pythonUnnecessaryBackslashInspection,
  pythonMethodFirstArgAssignmentInspection,
  pythonChainedComparisonsInspection,
  pythonRedundantParenthesesInspection,
  pythonComparisonWithNoneInspection,
  pythonListCreationInspection,
  pythonIncorrectDocstringInspection,
  pythonMissingDocstringInspection,
  pythonNestedDecoratorsInspection,
  pythonDictCreationInspection,
  pythonShadowingBuiltinsInspection,
  pythonAugmentAssignmentInspection,
  pythonDecoratorOutsideClassInspection,
  pythonDefaultArgumentInspection,
  pythonDivisionByZeroInspection,
  pythonSetFunctionToLiteralInspection,
  pythonBroadExceptionInspection,
  pythonPropertyDefinitionInspection,
  pythonDuplicateDictKeysInspection,
  pythonTrailingSemicolonInspection,
];

export function activate(): () => void {
  const disposers = [
    registerEditorContribution({ id: "analysis.python-inheritance", extensions: pythonInheritanceExtension }),
    registerEditorContribution({
      id: "analysis.python-syntax-inspections",
      extensions: (ctx) => pythonSyntaxExtensions(ctx, syntaxInspections),
    }),
    registerEditorContribution({ id: "analysis.python-shadowing", extensions: pythonShadowingExtension }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
