/**
 * rust-analyzer's tokens as RustRover colours them: its macros, `self`, enums and their
 * variants, traits, type parameters, lifetimes and attributes get the keys of its Rust page
 * (unset, they keep the colours the generic mapping gives them), doc comments the doc comment
 * colour, and trait methods italic. RustRover gives the standard library no colour of its own:
 * only primitive types keep the Predefined type colour.
 */
import { registerLanguageSemantics, type LanguageSemantics } from "../languages";

const RUST_CLASS: Record<string, string> = {
  macro: "cm-sem-rust-macro",
  selfKeyword: "cm-sem-rust-self",
  selfParameter: "cm-sem-rust-self",
  enum: "cm-sem-rust-enum",
  enumMember: "cm-sem-rust-enum-variant",
  interface: "cm-sem-rust-trait",
  typeParameter: "cm-sem-rust-type-parameter",
  lifetime: "cm-sem-rust-lifetime",
  attribute: "cm-sem-annotation",
  attributeBracket: "cm-sem-annotation",
  builtinAttribute: "cm-sem-annotation",
  deriveHelper: "cm-sem-annotation",
};

const rustSemantics: LanguageSemantics = {
  tokenClasses({ type, modifiers, classes }) {
    const builtin = classes.indexOf("cm-sem-builtin");
    if (type === "builtinType") {
      if (builtin < 0) classes.push("cm-sem-builtin");
    } else if (builtin >= 0) classes.splice(builtin, 1);
    if (Object.hasOwn(RUST_CLASS, type)) classes.push(RUST_CLASS[type]!);
    // `#[derive(Debug, Error)]`: a standard derive names its trait, another one its macro.
    if (type === "derive")
      classes.push(modifiers.includes("defaultLibrary") ? "cm-sem-rust-trait" : "cm-sem-rust-macro");
    if (type === "comment" && modifiers.includes("documentation")) classes.push("cm-sem-rust-doc-comment");
    if (modifiers.includes("trait") && (type === "method" || type === "function"))
      classes.push("cm-sem-rust-trait-method");
  },
};

registerLanguageSemantics("rust", rustSemantics);
