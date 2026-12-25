/** IDEA's "Unresolved reference" in Gradle version catalogs: a `version.ref` or bundle member without an entry. */
import type { Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { offsetsToRange, onEditorEvent, type EditorDocContext } from "@/editor/api";
import { gatedGradleCatalogExtension } from "@/editor/gradleCatalogGate";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { enclosingBuild, join } from "@/platform/gradleCatalogs";
import { tx } from "@/platform/i18n";
import { GRADLE_CATALOG_REFERENCE_PRODUCER } from "@/platform/inspections";
import { onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { parseCatalog, unresolvedReferences, type CatalogReference } from "./versionCatalog";

const DELAY_MS = 300;
const SETTINGS = /[\\/]settings\.gradle(?:\.kts)?$/;

/** Gradle's spelling of an alias, whichever separators it is written with. */
const normalized = (alias: string) => alias.replace(/[-_]/g, ".");

/**
 * Leaves out names a settings script mentions: it can add entries, `library("x", …)` next to `from(…)`.
 * The project's own settings can also import a catalog that lies in another build.
 */
async function withoutSettingsEntries(path: string, found: CatalogReference[]): Promise<CatalogReference[]> {
  const root = useProject.getState().project?.root;
  if (!found.length || !root) return found;
  const builds = await Promise.all([path, join(root, "settings.gradle")].map((file) => enclosingBuild(file, root)));
  const mentioned = new Set(builds.flatMap(({ settings }) => settings.literals.map(normalized)));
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
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void check(), DELAY_MS);
    };
    const offEditor = onEditorEvent((e) => {
      if (e.type === "docChanged" && SETTINGS.test(e.path)) schedule();
    });
    const offFiles = onIdeEvent("fsChanged", (e) => {
      if ([...e.created, ...e.modified, ...e.removed].some((file) => SETTINGS.test(file))) schedule();
    });
    void check();
    return {
      update: (u) => {
        if (u.docChanged) schedule();
      },
      destroy: () => {
        destroyed = true;
        offEditor();
        offFiles();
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
