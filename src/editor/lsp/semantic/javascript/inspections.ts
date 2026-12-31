/** The JavaScript and TypeScript inspections the editor runs itself; `lsp/index.ts` loads them with the first such file. */
import type { Extension } from "@codemirror/state";
import { arrowFunctionBracesExtension } from "./arrowFunctionBraces";
import { operatorAssignmentExtension } from "./operatorAssignment";
import { shorthandPropertyExtension } from "./shorthandProperty";
import { stringConcatenationExtension } from "./stringConcatenation";
import { duplicateAlternationBranchExtension } from "./duplicateAlternationBranch";
import { emptyAlternationBranchExtension } from "./emptyAlternationBranch";
import { repeatedSpaceExtension } from "./repeatedSpace";
import { duplicateClassCharacterExtension } from "./duplicateClassCharacter";
import { suspiciousBackReferenceExtension } from "./suspiciousBackReference";
import { octalEscapeExtension } from "./octalEscape";
import { singleCharAlternationExtension } from "./singleCharAlternation";
import { unnecessaryNonCapturingGroupExtension } from "./unnecessaryNonCapturingGroup";
import { redundantEscapeExtension } from "./redundantEscape";
import { simplifiableRegExpExtension } from "./simplifiableRegExp";
import { unexpectedAnchorExtension } from "./unexpectedAnchor";

export const javascriptInspections = (): Extension => [
  arrowFunctionBracesExtension(),
  operatorAssignmentExtension(),
  shorthandPropertyExtension(),
  stringConcatenationExtension(),
  duplicateAlternationBranchExtension(),
  emptyAlternationBranchExtension(),
  repeatedSpaceExtension(),
  duplicateClassCharacterExtension(),
  suspiciousBackReferenceExtension(),
  octalEscapeExtension(),
  singleCharAlternationExtension(),
  unnecessaryNonCapturingGroupExtension(),
  redundantEscapeExtension(),
  simplifiableRegExpExtension(),
  unexpectedAnchorExtension(),
];
