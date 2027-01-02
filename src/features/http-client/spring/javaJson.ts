import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { activeEditor, editorsFor } from "@/editor/api";
import { showHint } from "@/editor/lsp/hint";
import { registerActions } from "@/platform/actions";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { bodyLookup, skeleton, type SourceReader } from "./request";
import { parseSource, tokenize, type Annotation, type Tok } from "./source";
import { sourceReader } from "./sourceReader";

/** Only a complete type reference or declaration, never a variable, comment or string. */
export function selectedJavaType(state: EditorState): string | null {
  const { from, to } = state.selection.main;
  if (from === to || state.selection.ranges.length !== 1) return null;
  const node = syntaxTree(state).resolveInner(from, 1);
  if (node.from !== from || node.to !== to) return null;
  if (
    node.name === "TypeName" ||
    (node.name === "Definition" &&
      (node.parent?.name === "ClassDeclaration" || node.parent?.name === "RecordDeclaration"))
  )
    return state.sliceDoc(from, to);
  return null;
}

/** Look past earlier type arguments without accepting ordinary function arguments. */
function inTypeArguments(tokens: Tok[], comma: number): boolean {
  let depth = 0;
  for (let i = comma - 1; i >= 0; i--) {
    const token = tokens[i]!;
    if (token.text === ">") depth++;
    else if (token.text === "<") {
      if (depth === 0) return tokens[i - 1]?.kind === "id";
      depth--;
    } else if (token.kind !== "id" && ![".", ",", "?", "*"].includes(token.text)) return false;
  }
  return false;
}

/** Kotlin's stream highlighter lacks type nodes. Check whole tokens and their context to exclude comments, strings and variable names. */
export function selectedKotlinType(state: EditorState): string | null {
  const { from, to } = state.selection.main;
  if (from === to || state.selection.ranges.length !== 1) return null;
  const name = state.sliceDoc(from, to);
  if (!/^[A-Za-z_]\w*$/.test(name)) return null;
  const source = state.doc.toString();
  const tokens = tokenize(source, true);
  const index = tokens.findIndex((t) => t.start === from && t.end === to && t.kind === "id");
  if (index < 1 || tokens[index + 1]?.text === ".") return null;
  let start = index;
  while (tokens[start - 1]?.text === "." && tokens[start - 2]?.kind === "id") start -= 2;
  const before = tokens[start - 1]?.text;
  const after = tokens[index + 1]?.text;
  if (before === "class") {
    const modifier = tokens[index - 2]?.text;
    return modifier === "enum" || modifier === "annotation" ? null : name;
  }
  // The colon in @field:JsonProperty marks a use-site target, so the annotation name is not a property type.
  if (before === "@" || (before === ":" && tokens[start - 3]?.text === "@")) return null;
  const type = tokens
    .slice(start, index + 1)
    .map((t) => t.text)
    .join("");
  const safeCast = before === "?" && tokens[start - 2]?.text === "as";
  if (before === ":" || before === "is" || before === "as" || safeCast) return type;
  const delimiter = after === "?" ? tokens[index + 2]?.text : after;
  if (delimiter === ">" || delimiter === ",") {
    if (before === "<" || (before === "," && inTypeArguments(tokens, start - 1))) return type;
  }
  // Constructors and functions share the same call syntax. Exclude function declarations and member calls.
  if (after === "(" && /^[A-Z]/.test(name) && before !== "fun" && start === index) return name;
  return null;
}

/** Only literal annotation arguments are safe to interpret without running project code. */
function jsonProperties<T extends { annotations?: Annotation[]; name: string; isTransient?: boolean }>(fields: T[]) {
  return fields.flatMap((field) => {
    const ignored = field.annotations?.find((a) => a.name === "JsonIgnore");
    if (field.isTransient || (ignored && ignored.args.get("value")?.[0]?.text !== "false")) return [];
    const value = field.annotations?.find((a) => a.name === "JsonProperty")?.args.get("value");
    const name = value?.length === 1 ? value[0]?.value : undefined;
    return name ? [{ ...field, name }] : [field];
  });
}

/** Use the same DTO lookup and example values as generated HTTP request bodies. */
export async function javaJson(path: string, text: string, reference: string, reader: SourceReader) {
  const file = parseSource(text, /\.kts?$/.test(path));
  const dot = reference.lastIndexOf(".");
  const name = reference.slice(dot + 1);
  // Resolve a qualified type before same-named imports or local declarations from another package.
  if (dot >= 0) {
    file.imports.unshift(reference);
    if (reference.slice(0, dot) !== file.packageName) file.classes = [];
  }
  const lookup = await bodyLookup(path, file, [{ bodyType: name }], reader);
  const type = lookup(name);
  if (!type || type.isAnnotation || (type.kind !== "class" && type.kind !== "record")) return null;
  const example = skeleton(name, (key) => {
    const cls = lookup(key);
    if (!cls) return null;
    const properties = cls.ctorParams.filter((param) => !param.constructorOnly);
    return { ...cls, fields: jsonProperties(cls.fields), ctorParams: jsonProperties(properties) };
  });
  return JSON.stringify(example, null, 2);
}

function selectedClass() {
  const editor = activeEditor();
  if (!editor || editor.ctx.large) return null;
  const language = editor.ctx.language;
  if (language !== "java" && language !== "kotlin") return null;
  const name = language === "kotlin" ? selectedKotlinType(editor.view.state) : selectedJavaType(editor.view.state);
  return name ? { editor, name } : null;
}

/** Snapshot the selection before resolving imports. Never overwrite the clipboard on a lookup miss. */
async function copyJavaJson() {
  const selected = selectedClass();
  if (!selected) return;
  const {
    editor: { ctx, view },
    name,
  } = selected;
  try {
    const json = await javaJson(ctx.path, view.state.doc.toString(), name, {
      ...sourceReader,
      read: async (path) => editorsFor(path)[0]?.view.state.doc.toString() ?? sourceReader.read(path),
    });
    if (json === null) {
      const message =
        ctx.language === "kotlin"
          ? tx("Cannot find the selected Kotlin class")
          : tx("Cannot find the selected Java class");
      showHint(view, message, { tone: "error" });
      return;
    }
    await writeClipboardText(json);
    showHint(view, tx("JSON copied to clipboard"));
  } catch {
    showHint(view, tx("Cannot generate or copy JSON"), { tone: "error" });
  }
}

/** Reuse the Java action ID so Kotlin shares its shortcuts and Find Action entry. */
export function registerJavaJson() {
  return registerActions([
    {
      id: "java.generateJson",
      title: "Generate JSON",
      category: "Code",
      when: "textEditorActive && (editorLangId == java || editorLangId == kotlin) && editorHasSelection && !embeddedEditorFocus",
      enabled: () => !!selectedClass(),
      run: copyJavaJson,
    },
  ]);
}
