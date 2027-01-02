/** The outputs of the action or reusable workflow of this repository that a `uses:` names. */
import { Text } from "@codemirror/state";
import type { Parser } from "@lezer/common";
import { editorsFor } from "@/editor/api";
import { localUsesFile } from "@/editor/lsp/githubWorkflows";
import { call, commands } from "@/platform/ipc";
import { pairs, rootOf, valueAt } from "./yaml";

/** The outputs that `uses`, written in the file at `path`, declares; none when it has no file to read. */
export async function usedOutputs(uses: string, path: string, parser: Parser): Promise<string[]> {
  const file = await localUsesFile(uses, path);
  if (!file) return [];
  let doc = editorsFor(file)[0]?.view.state.doc;
  doc ??= Text.of((await call(commands.fsReadText(file)).catch(() => "")).split(/\r\n?|\n/));
  const root = rootOf(parser.parse(doc.toString()));
  // An action has only the first, a workflow only the second.
  return [["outputs"], ["on", "workflow_call", "outputs"]].flatMap((at) => [
    ...pairs(doc, valueAt(doc, root, at)).keys(),
  ]);
}
