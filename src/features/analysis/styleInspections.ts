/** The IDE's own style sheet inspections; they load with the first editor that has style sheet code. */
import { registerEditorContribution } from "@/editor/api";
import { cssGenericFontFamilyExtension } from "./cssGenericFontFamily";
import { cssMisplacedImportExtension } from "./cssMisplacedImport";
import { cssOverwrittenPropertyExtension } from "./cssOverwrittenProperty";
import { cssRedundantUnitExtension } from "./cssRedundantUnit";

export function activate(): () => void {
  return registerEditorContribution({
    id: "analysis.styles",
    extensions: (ctx) => [
      cssRedundantUnitExtension(ctx),
      cssOverwrittenPropertyExtension(ctx),
      cssGenericFontFamilyExtension(ctx),
      cssMisplacedImportExtension(ctx),
    ],
  });
}
