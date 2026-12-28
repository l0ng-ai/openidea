/** Go error-handling postfix templates: the `return` of the enclosing function, with zero values beside the error. */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";

type SyntaxNode = ReturnType<typeof syntaxTree>["topNode"];

const BASIC_ZERO: Record<string, string> = { string: '""', bool: "false", any: "nil", error: "nil" };
const NUMERIC = /^(u?int(8|16|32|64)?|uintptr|byte|rune|float(32|64)|complex(64|128))$/;
const NIL_TYPE = /^(Pointer|Slice|Map|Channel|Function|Interface)Type$/;

/** The type `name` is declared as in this file. */
function declaredType(state: EditorState, name: string): SyntaxNode | null {
  for (const decl of syntaxTree(state).topNode.getChildren("TypeDecl")) {
    const specs = [decl, ...decl.getChildren("SpecList")].flatMap((n) => n.getChildren("TypeSpec"));
    for (const spec of specs) {
      const def = spec.getChild("DefName");
      if (def && state.sliceDoc(def.from, def.to) === name) return spec.lastChild;
    }
  }
  return null;
}

/** The zero value of a type, or null when it can't be told from this file; `seen` ends an invalid `type A A`. */
function zeroValue(state: EditorState, type: SyntaxNode, seen: string[] = []): string | null {
  const text = state.sliceDoc(type.from, type.to);
  if (NIL_TYPE.test(type.name)) return "nil";
  if (type.name === "StructType" || type.name === "ArrayType") return `${text}{}`;
  if (type.name === "ParenthesizedType") {
    const inner = type.firstChild?.nextSibling;
    return inner ? zeroValue(state, inner, seen) : null;
  }
  const nameNode = type.name === "ParameterizedType" ? type.firstChild : type;
  if (nameNode?.name !== "TypeName") return null;
  const name = state.sliceDoc(nameNode.from, nameNode.to);
  const declared = seen.includes(name) ? null : declaredType(state, name);
  if (declared) {
    const zero = zeroValue(state, declared, [...seen, name]);
    return zero?.endsWith("{}") ? `${text}{}` : zero;
  }
  return NUMERIC.test(name) ? "0" : (BASIC_ZERO[name] ?? null);
}

/** Result types of the function around `pos`, one per value; null when no function is found. */
function resultTypes(state: EditorState, pos: number): SyntaxNode[] | null {
  let block: SyntaxNode | null = (ensureSyntaxTree(state, pos, 100) ?? syntaxTree(state)).resolveInner(pos, -1);
  while (block && !(block.name === "Block" && /^(FunctionDecl|MethodDecl|FunctionLiteral)$/.test(block.parent!.name)))
    block = block.parent;
  if (!block) return null;
  const signature: SyntaxNode[] = [];
  for (let n = block.prevSibling; n; n = n.prevSibling) if (!n.name.endsWith("Comment")) signature.push(n);
  const [result, params] = signature;
  if (!result) return [];
  if (result.name !== "Parameters") return [result];
  // A single list is the parameters: the function returns nothing.
  if (params?.name !== "Parameters") return [];
  return result.getChildren("Parameter").flatMap((p) => {
    const names = p.getChildren("DefName").length;
    return Array<SyntaxNode>(Math.max(1, names)).fill(p.lastChild!);
  });
}

/** `return 0, err` for the function around `pos`; `*new(T)` is the zero value of any type. */
export function goErrorReturn(state: EditorState, pos: number, error: string): string {
  const types = resultTypes(state, pos)?.map((node) => ({ node, text: state.sliceDoc(node.from, node.to) }));
  if (!types) return `return ${error}`;
  // Without a plain `error`, a type named like one (`*AppError`) takes it: `nil` there would hide the failure.
  const errorType = types.some((t) => t.text === "error") ? /^error$/ : /err(or)?$/i;
  const values = types.map(({ node, text }) =>
    errorType.test(text) ? error : (zeroValue(state, node) ?? `*new(${text})`),
  );
  return ["return", values.join(", ")].filter(Boolean).join(" ");
}
