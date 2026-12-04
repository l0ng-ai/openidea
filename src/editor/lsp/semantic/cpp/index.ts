import { editorPrefs } from "@/platform/editorSettings";
import { registerLanguageSemantics } from "../languages";
import { cppGenerateEntries } from "./generate";

/**
 * clangd sends the code an `#if` / `#ifdef` leaves out as `comment` tokens (its inactive regions,
 * for clients without the `textDocument/inactiveRegions` extension): it is greyed out, unless
 * Color Scheme › Language Defaults › Dim inactive preprocessor code is off.
 */
function inactiveCode({ type, classes }: { type: string; classes: string[] }) {
  if (type === "comment" && editorPrefs().dimInactiveCode) classes.push("cm-sem-inactive");
}

for (const language of ["c", "objective-c", "objective-cpp"])
  registerLanguageSemantics(language, { tokenClasses: inactiveCode });

registerLanguageSemantics("cpp", {
  tokenClasses({ type, classes }) {
    inactiveCode({ type, classes });
    // clangd marks std and other library namespaces as defaultLibrary; keep their namespace colour.
    if (type !== "namespace") return;
    const builtin = classes.indexOf("cm-sem-builtin");
    if (builtin >= 0) classes.splice(builtin, 1);
  },
});

// `.h` files open as C: their classes get the C++ entries too (`cppGenerateEntries` checks the code).
for (const language of ["cpp", "objective-cpp", "c"])
  registerLanguageSemantics(language, {
    generate: (view) => cppGenerateEntries(view, language),
    generateWithServer: true,
  });
