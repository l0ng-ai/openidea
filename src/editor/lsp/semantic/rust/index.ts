/**
 * rust-analyzer's tokens as RustRover colours them: its macros, `self`, enums and their
 * variants, traits, type parameters, lifetimes and attributes get the keys of its Rust page
 * (unset, they keep the colours the generic mapping gives them), doc comments the doc comment
 * colour, trait methods italic, and the braces of format string placeholders the Format specifier
 * colour. RustRover gives the standard library no colour of its own:
 * only primitive types keep the Predefined type colour.
 */
import { syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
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
  // The `{` `}` of a placeholder in a format string (`println!("{code}")`).
  formatSpecifier: "cm-sem-rust-format-specifier",
};

const rustSemantics: LanguageSemantics = {
  // rust-analyzer offers getters for fields covered by the request, but not at the struct name.
  generateRange(state) {
    const { from, to } = state.selection.main;
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(from, 1);
    while (node && node.name !== "StructItem") node = node.parent;
    const fields = node?.getChild("FieldDeclarationList");
    if (!fields || to > fields.from || !fields.getChild("FieldDeclaration") || !fields.getChild("}")) return;
    // Keep the start on the name for name-specific assists such as Generate single field `From`.
    return { from, to: fields.to };
  },
  tokenClasses({ type, modifiers, classes }) {
    const builtin = classes.indexOf("cm-sem-builtin");
    if (type === "builtinType") {
      if (builtin < 0) classes.push("cm-sem-builtin");
    } else if (builtin >= 0) classes.splice(builtin, 1);
    if (Object.hasOwn(RUST_CLASS, type)) classes.push(RUST_CLASS[type]!);
    // `#[derive(Debug, Error)]`: a standard derive names its trait, another one its macro.
    if (type === "derive")
      classes.push(modifiers.includes("defaultLibrary") ? "cm-sem-rust-trait" : "cm-sem-rust-macro");
    // rust-analyzer's own types for const items and const generic parameters: RustRover's Constant,
    // also for an associated const, which comes with the `static` modifier.
    if (type === "const" || type === "constParameter") {
      classes.unshift("cm-sem-constant");
      const isStatic = classes.indexOf("cm-sem-static");
      if (isStatic >= 0) classes.splice(isStatic, 1);
    }
    if (type === "comment" && modifiers.includes("documentation")) classes.push("cm-sem-rust-doc-comment");
    // A variable named in a format string lies inside the string literal: without a colour of its
    // own it would show the string's.
    if (type === "variable" && !classes.includes("cm-sem-variable")) classes.unshift("cm-sem-variable");
    if (modifiers.includes("trait") && (type === "method" || type === "function"))
      classes.push("cm-sem-rust-trait-method");
  },
};

registerLanguageSemantics("rust", rustSemantics);
