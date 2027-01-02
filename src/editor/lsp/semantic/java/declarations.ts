import type { SyntaxNode, Tree } from "@lezer/common";
import type { SemanticRange } from "../languages";

// The classes jdtls's token for the declared name produces: [instance, static].
const DECLARATIONS: Record<string, readonly [string, string]> = {
  FieldDeclaration: ["cm-sem-property cm-sem-declaration", "cm-sem-property cm-sem-static cm-sem-declaration"],
  // Interface fields: implicitly `static final`.
  ConstantDeclaration: [
    "cm-sem-property cm-sem-static cm-sem-declaration",
    "cm-sem-property cm-sem-static cm-sem-declaration",
  ],
  // Enum constants: coloured as `static final` fields, like IntelliJ.
  EnumConstant: [
    "cm-sem-property cm-sem-static cm-sem-declaration",
    "cm-sem-property cm-sem-static cm-sem-declaration",
  ],
  MethodDeclaration: ["cm-sem-function cm-sem-declaration", "cm-sem-function cm-sem-static cm-sem-declaration"],
  ConstructorDeclaration: ["cm-sem-function cm-sem-declaration", "cm-sem-function cm-sem-declaration"],
};

const isStatic = (decl: SyntaxNode) => decl.getChild("Modifiers")?.getChild("static") != null;
const isFinal = (decl: SyntaxNode) => decl.getChild("Modifiers")?.getChild("final") != null;

/** IntelliJ's Java › Class Fields kind of a field (jdtls: the `static` and `readonly` modifiers). */
export function javaFieldClass(isStaticField: boolean, isFinalField: boolean): string {
  if (isStaticField) return isFinalField ? "cm-sem-java-constant" : "cm-sem-java-static-field";
  return isFinalField ? "cm-sem-java-instance-final-field" : "cm-sem-java-instance-field";
}

/**
 * Declaration names coloured from the parse tree while jdtls has not answered (startup, project import,
 * jdtls missing), with the classes its tokens give them, so nothing changes colour when they arrive.
 * References are left alone: a bare name can be a field or a local, and only jdtls knows which.
 */
export function javaDeclarationRanges(tree: Tree, from?: number, to?: number): SemanticRange[] {
  const out: SemanticRange[] = [];
  tree.iterate({
    from,
    to,
    enter(cursor) {
      const classes = Object.hasOwn(DECLARATIONS, cursor.name) ? DECLARATIONS[cursor.name] : undefined;
      if (!classes) return;
      const decl = cursor.node;
      const staticDecl = isStatic(decl);
      // Interface fields and enum constants are implicitly `static final`.
      const field =
        cursor.name === "ConstantDeclaration" || cursor.name === "EnumConstant"
          ? javaFieldClass(true, true)
          : cursor.name === "FieldDeclaration"
            ? javaFieldClass(staticDecl, isFinal(decl))
            : null;
      const className = field ? `${classes[staticDecl ? 1 : 0]} ${field}` : classes[staticDecl ? 1 : 0];
      const declarators = decl.getChildren("VariableDeclarator");
      for (const owner of declarators.length ? declarators : [decl]) {
        const name = owner.getChild("Definition");
        // A declaration being typed has a zero-width recovery node for its missing name. A declaration
        // reaching into the range from outside is entered for each range: only names in the range count.
        if (name && name.from < name.to && name.to >= (from ?? 0) && name.from <= (to ?? name.from))
          out.push({ from: name.from, to: name.to, className, source: "fallback" });
      }
    },
  });
  return out;
}
