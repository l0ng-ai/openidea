/** The IDE's own style sheet inspections; they load with the first editor that has style sheet code. */
import { registerEditorContribution } from "@/editor/api";
import { cssRedundantUnitExtension } from "./cssRedundantUnit";

export function activate(): () => void {
  return registerEditorContribution({ id: "analysis.css-redundant-unit", extensions: cssRedundantUnitExtension });
}
