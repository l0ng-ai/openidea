import { editorService, type EditorInput } from "@/workbench/contributions";
import { DiffEditor } from "./DiffEditor";
import type { DiffData } from "./diffInput";

export function DiffEditorTab({ input }: { input: EditorInput }) {
  if ((input.data as DiffData).embedded) return <DiffEditor input={input} tabInput={input} />;
  return <DiffEditor input={input} tabInput={input} onClose={() => void editorService().closeInput?.(input.key)} />;
}
