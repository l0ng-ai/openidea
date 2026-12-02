import { registerLanguageSemantics } from "../languages";
import { cppGenerateEntries } from "./generate";

registerLanguageSemantics("cpp", {
  tokenClasses({ type, classes }) {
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
