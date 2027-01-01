import { registerLanguageSemantics, type LanguageSemantics } from "../languages";
import { goGenerateEntries } from "./generateFromJson";
import { goTagStyleIntentions } from "./tagStyle";
import { goStructLayoutIntentions } from "./structLayout";

const goSemantics: LanguageSemantics = {
  tokenClasses({ type, modifiers, classes }) {
    const builtin = modifiers.includes("defaultLibrary");
    if (type === "namespace") classes.push("cm-sem-go-package");
    if (!builtin && (classes.includes("cm-sem-type") || type === "typeParameter")) classes.push("cm-sem-go-type");
    if (!builtin && classes.includes("cm-sem-function") && !classes.includes("cm-sem-declaration"))
      classes.push("cm-sem-go-call");
    if (type === "variable") {
      if (modifiers.includes("readonly") && !classes.includes("cm-sem-constant")) classes.push("cm-sem-constant");
      else if (modifiers.includes("static") && !classes.includes("cm-sem-constant")) classes.push("cm-sem-global");
      else if (!builtin && !classes.includes("cm-sem-constant") && !classes.includes("cm-sem-global"))
        classes.push("cm-sem-variable");
    }
  },
  isLocal: ({ type, modifiers }) => type === "parameter" || (type === "variable" && !modifiers.includes("readonly")),
  renameRelated: async (context) => (await import("./renameTags")).renameGoTags(context),
  generate: goGenerateEntries,
  generateWithServer: true,
  intentions: (view) => [...goTagStyleIntentions(view), ...goStructLayoutIntentions(view)],
};

registerLanguageSemantics("go", goSemantics);
