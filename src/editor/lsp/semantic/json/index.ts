import { registerLanguageSemantics } from "../languages";
import { jsonMissingPropertyFixes } from "./missingProperties";
import { jsonSortIntentions } from "./sortProperties";

registerLanguageSemantics(["json", "jsonc"], {
  intentions: (view) => {
    const { from, to } = view.state.selection.main;
    return [...jsonMissingPropertyFixes(view, from, to), ...jsonSortIntentions(view)];
  },
  quickFixes: jsonMissingPropertyFixes,
});
