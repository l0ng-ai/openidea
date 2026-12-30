/** IDEA's breakpoint intentions: ⌥↵ on a line with a breakpoint removes, disables / enables or edits it. */
import type { Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { intentionProviders, type ContributedIntention, type EditorDocContext } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { removeSpecial, specialAt, updateSpecial } from "../breakpoints/special";
import { breakpointsOf, removeBreakpoint, updateBreakpoint } from "../breakpoints/store";
import { openBreakpointPopover } from "../ui/popoverStore";

function intentionsAt(view: EditorView, path: string): ContributedIntention[] {
  const caret = view.state.selection.main.head;
  const line = view.state.doc.lineAt(caret).number - 1;
  // Of two on one line, the one the gutter shows.
  const special = specialAt(path).find((b) => b.line === line);
  const bp = special ?? breakpointsOf(path).find((b) => b.line === line);
  if (!bp) return [];
  const { id, enabled } = bp;
  const setEnabled = (on: boolean) =>
    special ? updateSpecial(id, { enabled: on }) : updateBreakpoint(path, id, { enabled: on });
  return [
    {
      id: "debugger.removeBreakpoint",
      label: tx("Remove Breakpoint"),
      gutter: true,
      run: () => (special ? removeSpecial(id) : removeBreakpoint(path, id)),
    },
    {
      id: "debugger.toggleBreakpointEnabled",
      label: enabled ? tx("Disable Breakpoint") : tx("Enable Breakpoint"),
      gutter: true,
      run: () => setEnabled(!enabled),
    },
    {
      id: "debugger.editBreakpoint",
      label: tx("Edit Breakpoint"),
      gutter: true,
      run: () => {
        // The properties give the focus back to what had it, and the list is about to go.
        view.focus();
        const at = view.coordsAtPos(caret);
        const editor = view.dom.getBoundingClientRect();
        openBreakpointPopover(path, id, at ? { x: at.left, y: at.bottom } : { x: editor.left, y: editor.top });
      },
    },
  ];
}

export const breakpointIntentions = (ctx: EditorDocContext): Extension =>
  intentionProviders.of((view) => intentionsAt(view, ctx.path));
