/** The C and C++ inspections the editor runs itself; `lsp/index.ts` loads them with the first such file. */
import type { Extension } from "@codemirror/state";
import { unimplementedFunctionsExtension } from "./unimplemented";

export const cppInspections = (): Extension => [unimplementedFunctionsExtension()];
