/**
 * Metals' semantic tokens as Scala's declaration roles: classes, traits, objects, enums and
 * their cases, type aliases, type parameters and implicit parameters get the Scala colour
 * attributes (unset, each keeps the colour of the role it refines). Everything else — keywords,
 * modifiers, operators, literals and Scaladoc — keeps the syntax highlighting.
 */
import type { Text } from "@codemirror/state";
import { registerLanguageSemantics, type LanguageSemantics } from "../languages";

/** The word before `from` on the same line (`class` in `final class Box`, `object` in `object Main`). */
function wordBefore(doc: Text, from: number): string {
  const line = doc.lineAt(from);
  const m = /([A-Za-z_]\w*)\s*$/.exec(doc.sliceString(line.from, from));
  return m ? m[1]! : "";
}

/** Whether `from` lies in a parameter clause that begins with `implicit` (`(implicit x: Int, y: String)`). */
function isImplicitParameter(doc: Text, from: number): boolean {
  const before = doc.sliceString(Math.max(0, from - 400), from);
  // The innermost unclosed `(` before the name.
  let depth = 0;
  let open = -1;
  for (let i = before.length - 1; i >= 0; i--) {
    const ch = before[i];
    if (ch === ")") depth++;
    else if (ch === "(") {
      if (depth === 0) {
        open = i;
        break;
      }
      depth--;
    }
  }
  if (open < 0) return false;
  return /\bimplicit\b/.test(before.slice(open + 1));
}

const scalaSemantics: LanguageSemantics = {
  tokenClasses({ type, modifiers, classes, from, doc }) {
    const remove = (name: string) => {
      const i = classes.indexOf(name);
      if (i >= 0) classes.splice(i, 1);
    };
    if (type === "class") {
      remove("cm-sem-type");
      classes.push(wordBefore(doc, from) === "object" ? "cm-sem-scala-object" : "cm-sem-scala-class");
    } else if (type === "interface") {
      remove("cm-sem-type");
      classes.push("cm-sem-scala-trait");
    } else if (type === "enum") {
      remove("cm-sem-type");
      // Metals marks the enum type `abstract`; its cases carry no modifier.
      classes.push(modifiers.includes("abstract") ? "cm-sem-scala-enum" : "cm-sem-scala-enum-entry");
    } else if (type === "enumMember") {
      remove("cm-sem-constant");
      classes.push("cm-sem-scala-enum-entry");
    } else if (type === "type" && (modifiers.includes("definition") || modifiers.includes("declaration"))) {
      classes.push("cm-sem-scala-type-alias");
    } else if (type === "typeParameter") {
      classes.push("cm-sem-scala-type-parameter");
    } else if (type === "parameter" && isImplicitParameter(doc, from)) {
      classes.push("cm-sem-scala-implicit-parameter");
    }
  },
};

registerLanguageSemantics("scala", scalaSemantics);
