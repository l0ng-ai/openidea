import { registerLanguageSemantics } from "../languages";
import { yamlCollectionIntentions } from "./collections";
import { yamlMissingPropertyFixes } from "./missingProperties";

registerLanguageSemantics("yaml", {
  intentions: (view) => {
    const { from, to } = view.state.selection.main;
    return [...yamlMissingPropertyFixes(view, from, to), ...yamlCollectionIntentions(view)];
  },
  quickFixes: yamlMissingPropertyFixes,
});
