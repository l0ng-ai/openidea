import { registerLanguageSemantics } from "../languages";
import { yamlMissingPropertyFixes } from "./missingProperties";

registerLanguageSemantics("yaml", {
  intentions: (view) => {
    const { from, to } = view.state.selection.main;
    return yamlMissingPropertyFixes(view, from, to);
  },
  quickFixes: yamlMissingPropertyFixes,
});
