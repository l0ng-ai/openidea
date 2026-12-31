/**
 * Settings › Python › External Documentation: prefix → URL mappings for the
 * External Documentation action (Shift+F1) and Quick Documentation, PyCharm's
 * External Documentation page.
 */
import {
  normalizeExternalDocMappings,
  updateExternalDocsSettings,
  useExternalDocsSettings,
} from "@/platform/externalDocsSettings";
import { useTx } from "@/platform/i18n";
import { Row, Section } from "../components/Form";
import { usePageContext, useSettingsFormFor } from "../components/context";
import { TableEditor, type TableColumn } from "../pages/workflowControls";

/** Examples of the table fields, the same in every language. */
const PREFIX_EXAMPLE = "numpy.linalg";
const URL_EXAMPLE = "https://docs.example.com/{qname}";

export function ExternalDocumentationPage() {
  const page = usePageContext();
  const form = useSettingsFormFor(page.pageId, page.scope);
  const saved = useExternalDocsSettings((s) => s.mappings);
  const mappings = form.useExternal("mappings", saved, async (value) => {
    updateExternalDocsSettings({ mappings: value });
    return value;
  });
  const t = useTx();
  const columns: readonly TableColumn[] = [
    { key: "prefix", title: t("Prefix"), placeholder: PREFIX_EXAMPLE, mono: true },
    { key: "url", title: t("URL template"), placeholder: URL_EXAMPLE, mono: true },
  ];
  return (
    <Section>
      <Row
        label="Mappings"
        stacked
        hint="Longer prefixes win over shorter ones, and these mappings take precedence over the built-in Python documentation. In a URL, {name} is the symbol path after the prefix, {qname} is the full qualified name and {module} is the matched prefix."
      >
        <TableEditor
          rows={mappings.value.map(({ prefix, url }) => ({ prefix, url }))}
          columns={columns}
          onChange={(rows) => mappings.set(normalizeExternalDocMappings(rows))}
          empty={t("No mappings")}
          aria-label={t("External Documentation mappings")}
        />
      </Row>
    </Section>
  );
}
