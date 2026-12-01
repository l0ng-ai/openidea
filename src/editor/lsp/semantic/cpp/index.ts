import { registerLanguageSemantics } from "../languages";

/**
 * clangd sends the code an `#if` / `#ifdef` leaves out as `comment` tokens (its inactive regions,
 * for clients without the `textDocument/inactiveRegions` extension): it is greyed out.
 */
function inactiveCode({ type, classes }: { type: string; classes: string[] }) {
  if (type === "comment") classes.push("cm-sem-inactive");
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
