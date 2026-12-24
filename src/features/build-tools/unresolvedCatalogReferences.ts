/** IDEA's "Unresolved reference" in Gradle version catalogs: a `version.ref` or bundle member without an entry. */
import type { Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { offsetsToRange, type EditorDocContext } from "@/editor/api";
import { gatedGradleCatalogExtension } from "@/editor/gradleCatalogGate";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { enclosingBuild } from "@/platform/gradleCatalogs";
import { tx } from "@/platform/i18n";
import { GRADLE_CATALOG_REFERENCE_PRODUCER } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { parseCatalog, unresolvedReferences, type CatalogReference } from "./versionCatalog";

const DELAY_MS = 300;

/** Gradle's spelling of an alias, whichever separators it is written with. */
const normalized = (alias: string) => alias.replace(/[-_]/g, ".");

/** Leaves out names the settings script mentions: it can add entries, `library("x", …)` next to `from(…)`. */
async function withoutSettingsEntries(path: string, found: CatalogReference[]): Promise<CatalogReference[]> {
  const root = useProject.getState().project?.root;
  if (!found.length || !root) return found;
  const { settings } = await enclosingBuild(path, root);
  const mentioned = new Set(settings.literals.map(normalized));
  return found.filter((r) => !mentioned.has(normalized(r.name)));
}

function inspection(path: string): Extension {
  return ViewPlugin.define((view) => {
    const release = holdFileDiagnostics(path, GRADLE_CATALOG_REFERENCE_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    const check = async () => {
      const { doc } = view.state;
      const found = await withoutSettingsEntries(path, unresolvedReferences(parseCatalog("", path, doc.toString())));
      if (destroyed || view.state.doc !== doc) return;
      setFileDiagnostics(
        path,
        GRADLE_CATALOG_REFERENCE_PRODUCER,
        found.map(({ section, name, from, to }) => ({
          range: offsetsToRange(doc, from, to),
          severity: "warning",
          message:
            section === "versions"
              ? tx`Version '${name}' is not declared in this catalog`
              : tx`Library '${name}' is not declared in this catalog`,
          source: "Gradle",
          code: null,
        })),
      );
    };
    void check();
    return {
      update: (u) => {
        if (!u.docChanged) return;
        clearTimeout(timer);
        timer = setTimeout(() => void check(), DELAY_MS);
      },
      destroy: () => {
        destroyed = true;
        clearTimeout(timer);
        release();
      },
    };
  });
}

export function unresolvedCatalogReferences({ path, virtual, readOnly }: EditorDocContext): Extension {
  if (virtual || readOnly || !path.endsWith(".toml")) return [];
  return gatedGradleCatalogExtension(path, () => inspection(path));
}
