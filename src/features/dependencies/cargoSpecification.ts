/** Expand / Simplify dependency specification (⌥↵ on `serde = "1.0"` or `serde = { version = "1.0" }` in Cargo.toml). */
import { isolateHistory } from "@codemirror/commands";
import type { EditorState, Line } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";

const STRING = String.raw`"(?:[^"\\]|\\.)*"|'[^']*'`;
const STRING_OR_COMMENT = new RegExp(`${STRING}|#.*`, "g");
const KEY = String.raw`(?:[\w-]+|${STRING})`;
const HEADER = new RegExp(String.raw`^\s*\[\[?\s*${KEY}(?:\s*\.\s*${KEY})*\s*\]\]?\s*(?:#|$)`);
/** The tables whose keys are crate names; `[package.metadata.x.dependencies]` belongs to another tool. */
const DEPENDENCIES = new RegExp(
  String.raw`^\s*\[\s*(?:workspace\s*\.\s*|target\s*\.\s*${KEY}\s*\.\s*)?(?:dev-|build-)?dependencies\s*\]`,
);
const VERSION_ONLY = new RegExp(String.raw`^(\s*)(${KEY}\s*=\s*)(${STRING})\s*(?:#|$)`);
const VERSION_TABLE = new RegExp(String.raw`^(\s*)(${KEY}\s*=\s*)(\{\s*version\s*=\s*(${STRING})\s*\})\s*(?:#|$)`);

/** Whether `line` starts an entry of a dependency table, not a line of an inline table or array still open above it. */
function inDependencies(state: EditorState, line: Line): boolean {
  for (let n = line.number - 1; n > 0; n--) {
    const header = state.doc.line(n);
    if (!HEADER.test(header.text)) continue;
    if (!DEPENDENCIES.test(header.text)) return false;
    const above = state.sliceDoc(header.to, line.from).replace(STRING_OR_COMMENT, "");
    return (above.match(/[[{]/g)?.length ?? 0) === (above.match(/[\]}]/g)?.length ?? 0);
  }
  return false;
}

export function cargoSpecificationIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly) return [];
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos);
  const table = VERSION_TABLE.exec(line.text);
  const match = table ?? VERSION_ONLY.exec(line.text);
  if (!match) return [];
  const [, indent = "", key = "", value = "", version] = match;
  const start = line.from + indent.length;
  const from = start + key.length;
  const to = from + value.length;
  if (pos < start || pos > to || !inDependencies(state, line)) return [];
  const insert = version ?? `{ version = ${value} }`;
  return [
    {
      id: table ? "cargo.simplifySpecification" : "cargo.expandSpecification",
      label: table ? tx`Simplify dependency specification` : tx`Expand dependency specification`,
      run: () => {
        if (view.state.doc !== state.doc || view.state.readOnly) return;
        view.dispatch({
          changes: { from, to, insert },
          selection: { anchor: from + insert.length },
          userEvent: "input.dependency",
          annotations: isolateHistory.of("full"),
          scrollIntoView: true,
        });
      },
    },
  ];
}
