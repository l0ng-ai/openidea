/**
 * Settings › Python › Docstrings: the markup format the editor highlights in
 * documentation strings (PyCharm's "Python › Docstrings" page).
 */
import type { SelectOption } from "@/ui";
import { DOCSTRING_FORMATS, type DocstringFormat } from "@/platform/editorSettings";
import { Section, SettingSelect, SettingToggle } from "../components/Form";

const DOCSTRING_LABELS: Record<DocstringFormat, string> = {
  plain: "Plain",
  rest: "reStructuredText",
  epytext: "Epytext",
  google: "Google",
  numpy: "NumPy",
};
const DOCSTRING_OPTIONS: readonly SelectOption<DocstringFormat>[] = DOCSTRING_FORMATS.map((value) => ({
  value,
  label: DOCSTRING_LABELS[value],
}));

export function DocstringsPage() {
  return (
    <Section>
      <SettingSelect
        k="editor.docstringFormat"
        label="Documentation string format"
        hint={
          'The "Insert a documentation string stub" intention and Enter after """ write docstring stubs in this markup format. Docstring tags and keywords are highlighted according to it (Color Scheme › Python styles their colours).'
        }
        options={DOCSTRING_OPTIONS}
      />
      <SettingToggle
        k="editor.docstringTypePlaceholders"
        label="Insert type placeholders in the documentation comment stub"
        hint="Write the parameter and return annotations from the function signature into the docstring stub (reStructuredText :type and :rtype, Epytext @type and @rtype, Google and NumPy parameter and return types). Off by default: the annotation in the signature already says the type."
      />
    </Section>
  );
}
