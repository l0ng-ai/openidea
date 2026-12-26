/** The Python inspections the IDE computes itself; they load with the first Python editor. */
import { registerEditorContribution } from "@/editor/api";
import { pythonInheritanceExtension } from "./inheritanceInspections";
import { pythonAugmentAssignmentExtension } from "./pythonAugmentAssignment";
import { pythonChainedComparisonsExtension } from "./pythonChainedComparisons";
import { pythonComparisonWithNoneExtension } from "./pythonComparisonWithNone";
import { pythonDecoratorOutsideClassExtension } from "./pythonDecoratorOutsideClass";
import { pythonDefaultArgumentExtension } from "./pythonDefaultArgument";
import { pythonDictCreationExtension } from "./pythonDictCreation";
import { pythonDivisionByZeroExtension } from "./pythonDivisionByZero";
import { pythonIncorrectDocstringExtension } from "./pythonIncorrectDocstring";
import { pythonListCreationExtension } from "./pythonListCreation";
import { pythonLoopTargetInspectionExtension } from "./pythonLoopTargetInspection";
import { pythonMethodFirstArgAssignmentExtension } from "./pythonMethodFirstArgAssignment";
import { pythonNestedDecoratorsExtension } from "./pythonNestedDecorators";
import { pythonRedundantParenthesesExtension } from "./pythonRedundantParentheses";
import { pythonShadowingExtension } from "./pythonShadowing";
import { pythonShadowingBuiltinsExtension } from "./pythonShadowingBuiltins";
import { pythonSimplifyBooleanCheckExtension } from "./pythonSimplifyBooleanCheck";
import { pythonSingleQuotedDocstringExtension } from "./pythonSingleQuotedDocstring";
import { pythonUnnecessaryBackslashExtension } from "./pythonUnnecessaryBackslash";

export function activate(): () => void {
  const disposers = [
    registerEditorContribution({ id: "analysis.python-inheritance", extensions: pythonInheritanceExtension }),
    registerEditorContribution({
      id: "analysis.python-simplify-boolean",
      extensions: pythonSimplifyBooleanCheckExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-loop-target-inspection",
      extensions: pythonLoopTargetInspectionExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-single-quoted-docstring",
      extensions: pythonSingleQuotedDocstringExtension,
    }),
    registerEditorContribution({ id: "analysis.python-shadowing", extensions: pythonShadowingExtension }),
    registerEditorContribution({
      id: "analysis.python-unnecessary-backslash",
      extensions: pythonUnnecessaryBackslashExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-method-first-arg-assignment",
      extensions: pythonMethodFirstArgAssignmentExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-chained-comparisons",
      extensions: pythonChainedComparisonsExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-redundant-parentheses",
      extensions: pythonRedundantParenthesesExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-comparison-with-none",
      extensions: pythonComparisonWithNoneExtension,
    }),
    registerEditorContribution({ id: "analysis.python-list-creation", extensions: pythonListCreationExtension }),
    registerEditorContribution({
      id: "analysis.python-incorrect-docstring",
      extensions: pythonIncorrectDocstringExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-nested-decorators",
      extensions: pythonNestedDecoratorsExtension,
    }),
    registerEditorContribution({ id: "analysis.python-dict-creation", extensions: pythonDictCreationExtension }),
    registerEditorContribution({
      id: "analysis.python-shadowing-builtins",
      extensions: pythonShadowingBuiltinsExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-augment-assignment",
      extensions: pythonAugmentAssignmentExtension,
    }),
    registerEditorContribution({
      id: "analysis.python-decorator-outside-class",
      extensions: pythonDecoratorOutsideClassExtension,
    }),
    registerEditorContribution({ id: "analysis.python-default-argument", extensions: pythonDefaultArgumentExtension }),
    registerEditorContribution({ id: "analysis.python-division-by-zero", extensions: pythonDivisionByZeroExtension }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
