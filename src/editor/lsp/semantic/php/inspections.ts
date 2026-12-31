/** The PHP inspections the editor runs itself; `lsp/index.ts` loads them with the first such file. */
import type { Extension } from "@codemirror/state";
import { traditionalArrayLiteralExtension } from "./traditionalArrayLiteral";
import { phpUnnecessaryDoubleQuotesExtension } from "./unnecessaryDoubleQuotes";
import { phpUnnecessaryElseBranchExtension } from "./unnecessaryElseBranch";
import { phpSwitchMatchExtension } from "./switchMatch";
import { phpIssetNestedAccessExtension } from "./issetNestedAccess";
import { arrayPushSingleElementExtension } from "./arrayPushSingleElement";
import { phpVoidReturnValueExtension } from "./voidReturnValue";
import { phpModernCallsExtension } from "./modernCalls";
import { phpUnnecessaryStopStatementExtension } from "./unnecessaryStopStatement";

export const phpInspections = (): Extension => [
  traditionalArrayLiteralExtension(),
  phpUnnecessaryDoubleQuotesExtension(),
  phpUnnecessaryElseBranchExtension(),
  phpSwitchMatchExtension(),
  phpIssetNestedAccessExtension(),
  arrayPushSingleElementExtension(),
  phpVoidReturnValueExtension(),
  phpModernCallsExtension(),
  phpUnnecessaryStopStatementExtension(),
];
