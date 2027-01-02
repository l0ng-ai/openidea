/** The Java inspections the editor runs itself; `lsp/index.ts` loads them with the first such file. */
import type { Extension } from "@codemirror/state";
import { unnecessaryBlockStatementExtension } from "./unnecessaryBlockStatement";
import { multipleVariablesInDeclarationExtension } from "./multipleVariablesInDeclaration";
import { defaultNotLastCaseInSwitchExtension } from "./defaultNotLastCaseInSwitch";
import { missortedModifiersExtension } from "./missortedModifiers";
import { longLiteralLowercaseLExtension } from "./longLiteralLowercaseL";
import { textLabelInSwitchStatementExtension } from "./textLabelInSwitchStatement";
import { unnecessaryLabelOnBreakStatementExtension } from "./unnecessaryLabelOnBreakStatement";
import { forLoopReplaceableByWhileExtension } from "./forLoopReplaceableByWhile";
import { cStyleArrayDeclarationExtension } from "./cStyleArrayDeclaration";
import { unnecessarySemicolonExtension } from "./unnecessarySemicolon";

export const javaInspections = (): Extension => [
  unnecessaryBlockStatementExtension(),
  multipleVariablesInDeclarationExtension(),
  defaultNotLastCaseInSwitchExtension(),
  longLiteralLowercaseLExtension(),
  missortedModifiersExtension(),
  textLabelInSwitchStatementExtension(),
  unnecessaryLabelOnBreakStatementExtension(),
  forLoopReplaceableByWhileExtension(),
  cStyleArrayDeclarationExtension(),
  unnecessarySemicolonExtension(),
];
