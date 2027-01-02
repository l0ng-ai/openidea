/**
 * PhpStorm's context actions on a property: add its getter, setter or fluent setter, change its
 * visibility, and declare the type its default value has.
 */
import type { ChangeSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { docOf } from "../../lsp";
import { addAccessors, lacksAccessor, phpClassAt, type PhpAccessor, type PhpProperty } from "./generate";

const ACCESSOR_ACTIONS: readonly { id: string; label: string; accessors: readonly PhpAccessor[] }[] = [
  { id: "php.addGetter", label: "Add getter", accessors: ["getter"] },
  { id: "php.addSetter", label: "Add setter", accessors: ["setter"] },
  { id: "php.addGetterAndSetter", label: "Add getter and setter", accessors: ["getter", "setter"] },
  { id: "php.addFluentSetter", label: "Add fluent setter", accessors: ["fluentSetter"] },
];
const VISIBILITIES = ["private", "protected", "public"] as const;
const VALUE_TYPES: Record<string, string> = {
  String: "string",
  Integer: "int",
  Float: "float",
  Boolean: "bool",
  ArrayExpression: "array",
};

/** The instance property whose declaration is at the caret, with its class. */
function propertyAt(view: EditorView) {
  const pos = view.state.selection.main.head;
  const cls = phpClassAt(view);
  const here = cls?.properties.filter((p) => p.node.from <= pos && pos <= p.node.to) ?? [];
  const inDeclarator = (p: PhpProperty) => {
    const node = p.promoted ? p.node : p.variable.parent!;
    return node.from <= pos && pos <= node.to;
  };
  const property = here.find(inDeclarator) ?? here[0];
  return cls && property ? { cls, property } : null;
}

const phpLevel = () => Number(useProject.getState().settings?.languages?.php?.languageLevel) || null;

function visibilityChange(view: EditorView, node: SyntaxNode, to: (typeof VISIBILITIES)[number]): ChangeSpec | null {
  const written = node.getChild("Visibility") ?? node.getChild("var");
  if (written) {
    const now = view.state.sliceDoc(written.from, written.to).toLowerCase();
    if ((now === "var" ? "public" : now) === to) return null;
    return { from: written.from, to: written.to, insert: to };
  }
  if (to === "public") return null;
  let first = node.firstChild;
  while (first && (first.name === "Attributes" || first.name.endsWith("Comment"))) first = first.nextSibling;
  return first && { from: first.from, insert: `${to} ` };
}

/** Whether PHP 8.4's `private(set)` can restrict who writes the property: it needs a type. */
function canWritePrivately(view: EditorView, p: PhpProperty): boolean {
  const visibility = p.node.getChild("Visibility");
  if (!visibility || !p.type || p.readonly || (phpLevel() ?? 0) < 8.4) return false;
  return view.state.sliceDoc(visibility.from, visibility.to).toLowerCase() !== "private";
}

/** The type of the property's default value when it declares none. */
function valueType(p: PhpProperty): string | null {
  if (p.type || p.promoted || p.node.getChildren("VariableDeclarator").length !== 1) return null;
  const value = p.variable.parent!.lastChild;
  return (value && VALUE_TYPES[value.name]) ?? null;
}

export function phpPropertyIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const at = propertyAt(view);
  if (!at) return [];
  // The document may have changed while the popup waited for the language server: look again.
  const again = (run: (at: NonNullable<ReturnType<typeof propertyAt>>) => void) => () => {
    const now = propertyAt(view);
    if (now?.property.name === at.property.name) run(now);
  };
  const intentions: ContributedIntention[] = [];
  const type = valueType(at.property);
  if (type && (phpLevel() ?? 8) >= 7.4)
    intentions.push({
      id: "php.addPropertyType",
      label: tx`Add '${type}' as the property's type`,
      icon: "bulb",
      run: again(({ property }) => {
        if (valueType(property) === type)
          view.dispatch({ changes: { from: property.variable.from, insert: `${type} ` }, userEvent: "input" });
      }),
    });
  for (const { id, label, accessors } of ACCESSOR_ACTIONS) {
    const possible = () => {
      const now = propertyAt(view);
      return !!now && accessors.every((accessor) => lacksAccessor(now.cls, now.property, accessor));
    };
    if (possible())
      intentions.push({
        id,
        label: tx(label),
        icon: "bulb",
        run: again(({ cls, property }) => possible() && addAccessors(view, cls, property, accessors)),
      });
  }
  // The parser reads `private(set)` as `private`: its visibility is left alone.
  const { from, to } = at.property.node;
  if (/\(\s*set\s*\)/i.test(state.sliceDoc(from, to))) return intentions;
  if (canWritePrivately(view, at.property))
    intentions.push({
      id: "php.make.privateSet",
      label: tx`Make '${"private(set)"}'`,
      icon: "bulb",
      run: again(({ property }) => {
        const visibility = property.node.getChild("Visibility");
        if (visibility && canWritePrivately(view, property))
          view.dispatch({ changes: { from: visibility.to, insert: " private(set)" }, userEvent: "input" });
      }),
    });
  for (const visibility of VISIBILITIES) {
    if (!visibilityChange(view, at.property.node, visibility)) continue;
    intentions.push({
      id: `php.make.${visibility}`,
      label: tx`Make '${visibility}'`,
      icon: "bulb",
      run: again(({ property }) => {
        const changes = visibilityChange(view, property.node, visibility);
        if (changes) view.dispatch({ changes, userEvent: "input" });
      }),
    });
  }
  return intentions;
}
