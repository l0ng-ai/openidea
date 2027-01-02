import { createMemoryBackend } from "@/editor/core/backend";
import { EditorController } from "@/editor/core/controller";
import { provideEditorService } from "@/workbench/contributions";

/** The real editor over in-memory `files`, provided as the editor service, with the first file open. */
export async function openTestEditor(files: Record<string, string>) {
  const controller = new EditorController(createMemoryBackend(files));
  controller.start();
  provideEditorService({
    openFile: (path, options) => controller.openFile(path, options),
    openInput: async () => {},
    activePath: () => null,
    activeCursor: () => null,
    saveAll: async () => {},
  });
  await controller.openFile(Object.keys(files)[0]!);
  const slot = () => controller.activeSlot!;
  slot().mount(document.createElement("div"));
  return {
    controller,
    /** Inserts `text` at the start of the active file. */
    prepend: (text: string) => slot().dispatchLocal({ changes: { from: 0, insert: text } }),
    view: () => slot().view!,
    /** The text from the caret to the end of its line. */
    atCaret: () => {
      const { doc } = slot().currentState();
      const { line, col } = slot().caret();
      return doc.line(line + 1).text.slice(col);
    },
  };
}
