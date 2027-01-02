/** Flask endpoint names in Python and Jinja editors; loads with the first of them. */
import { invalidateNavigationProviders, registerEditorContribution, registerNavigationProvider } from "@/editor/api";
import { docOf } from "@/editor/lsp/lsp";
import { onIdeEvent } from "@/platform/ipc";
import { isUrlForLanguage, urlForCompletionExtension, urlForNavigation } from "./urlFor";

export function activate(): () => void {
  const disposers = [
    registerNavigationProvider(async (view, offset) => {
      const doc = docOf(view);
      if (!doc || doc.virtual || !isUrlForLanguage(doc.language)) return null;
      const line = view.state.doc.lineAt(offset);
      // With what comes before the line: `url_for(` may end the one above.
      const base = Math.max(0, line.from - 200);
      return urlForNavigation(view.state.doc.sliceString(base, line.to), base, offset);
    }),
    onIdeEvent("fsChanged", (e) => {
      if ([...e.created, ...e.modified, ...e.removed].some((path) => String(path).endsWith(".py")))
        invalidateNavigationProviders();
    }),
    registerEditorContribution({ id: "http.pythonUrlFor", order: 61, extensions: urlForCompletionExtension }),
  ];
  return () => disposers.reverse().forEach((dispose) => dispose());
}
