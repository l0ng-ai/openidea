import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { activeEditor, editorsFor } from "@/editor/api";
import { showHint } from "@/editor/lsp/hint";
import { registerActions } from "@/platform/actions";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { registerMenuGroup } from "@/workbench/contributions";
import { bodyLookup, skeleton, type SourceReader } from "./request";
import { parseSource, type Annotation } from "./source";
import { sourceReader } from "./sourceReader";

const GENERATE_JSON = "java.generateJson";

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
export async function javaJson(path: string, text: string, name: string, reader: SourceReader) {
  const lookup = await bodyLookup(path, parseSource(text), [{ bodyType: name }], reader);
  const type = lookup(name);
  if (!type || (type.kind !== "class" && type.kind !== "record")) return null;
  const example = skeleton(name, (key) => {
    const cls = lookup(key);
    return cls && { ...cls, fields: jsonProperties(cls.fields), ctorParams: jsonProperties(cls.ctorParams) };
  });
  return JSON.stringify(example, null, 2);
}

function selectedClass() {
  const editor = activeEditor();
  if (editor?.ctx.language !== "java" || editor.ctx.large) return null;
  const name = selectedJavaType(editor.view.state);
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
      showHint(view, tx("Cannot find the selected Java class"), { tone: "error" });
      return;
    }
    await writeClipboardText(json);
    showHint(view, tx("JSON copied to clipboard"));
  } catch {
    showHint(view, tx("Cannot generate or copy JSON"), { tone: "error" });
  }
}

/** Contribute the same action to the Java editor popup and Find Action. */
export function registerJavaJson() {
  const disposeAction = registerActions([
    {
      id: GENERATE_JSON,
      title: "Generate JSON",
      category: "Code",
      when: "textEditorActive && editorLangId == java && editorHasSelection && !embeddedEditorFocus",
      enabled: () => !!selectedClass(),
      run: copyJavaJson,
    },
  ]);
  const disposeMenu = registerMenuGroup({
    id: GENERATE_JSON,
    menus: ["editor"],
    top: true,
    items: (_menu, { paths }) => {
      const selected = selectedClass();
      return selected && selected.editor.ctx.path === paths[0] ? [{ kind: "action", action: GENERATE_JSON }] : [];
    },
  });
  return () => {
    disposeMenu();
    disposeAction();
  };
}
