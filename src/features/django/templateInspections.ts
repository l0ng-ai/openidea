/**
 * Django template inspection: `{% extends %}` and `{% include %}` names that resolve to no
 * template in the project's or an app's `templates` folders, with a quick fix that creates the
 * missing template in the project's `templates` folder.
 */
import type { Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import {
  intentionProviders,
  offsetsToRange,
  onLibraryRootsChanged,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import {
  createTemplate,
  createTemplatePath,
  forgetTemplates,
  isTemplateFilesChange,
  isTemplateName,
  isTemplateRootSource,
  templateFiles,
  templatesElsewhere,
} from "@/editor/templateResolution";
import { tx } from "@/platform/i18n";
import { onIndexListChanged } from "@/platform/indexState";
import {
  DJANGO_MISSING_TEMPLATE_INSPECTION,
  DJANGO_MISSING_TEMPLATE_PRODUCER,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { templateText, templateTree } from "./templateSnapshot";
import { parseDjangoTemplate, resolveDjangoTemplate, templateFileOf, type TemplateReference } from "./templates";

export { createTemplate as createDjangoTemplate, createTemplatePath, isTemplateName, templatesElsewhere };

/** Larger templates are not parsed after each edit. */
const MAX_LENGTH = 200_000;
const DELAY_MS = 300;

const projectRoot = () => useProject.getState().project?.root ?? null;

export interface MissingTemplate {
  name: string;
  /** Offsets of the name inside its quotes. */
  from: number;
  to: number;
}

/** The creatable relative template names `{% extends %}` and `{% include %}` reference, in source order. */
export function djangoTemplateReferences(text: string, tree?: Tree): TemplateReference[] {
  const info = parseDjangoTemplate(text, tree);
  return [...(info.extends ? [info.extends] : []), ...info.includes]
    .filter((ref) => isTemplateName(ref.name))
    .sort((a, b) => a.from - b.from);
}

/** References in `text` that `files` does not resolve, in source order. */
export function missingTemplates(
  path: string,
  text: string,
  files: readonly string[],
  root: string | null = projectRoot(),
  tree?: Tree,
): MissingTemplate[] {
  if (!files.length) return [];
  const out: MissingTemplate[] = [];
  for (const ref of djangoTemplateReferences(text, tree)) {
    if (resolveDjangoTemplate(ref.name, path, files, root).length) continue;
    out.push({ name: templateFileOf(ref.name), from: ref.from, to: ref.to });
  }
  return out;
}

async function createMissingTemplate(root: string, name: string): Promise<void> {
  try {
    await createTemplate(root, name);
  } catch (e) {
    notifications().notify({
      level: "error",
      title: tx`Cannot create template '${name}'`,
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

export function templateInspectionExtension(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "django-html" || ctx.virtual) return [];
  const path = ctx.path;
  const plugin = ViewPlugin.define((view) => {
    const release = holdFileDiagnostics(path, DJANGO_MISSING_TEMPLATE_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    let generation = 0;
    let offFs = () => {};
    let offIndex = () => {};
    let offRoots = () => {};
    let offProfile = () => {};
    let offLibraries = () => {};

    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => void check(), delay);
    };

    const publish = (doc: Text, found: MissingTemplate[]) => {
      setFileDiagnostics(
        path,
        DJANGO_MISSING_TEMPLATE_PRODUCER,
        found.map((problem) => ({
          range: offsetsToRange(doc, problem.from, problem.to),
          severity: "warning",
          message: tx`Template '${problem.name}' not found`,
          source: "Django",
          code: null,
        })),
      );
    };

    const check = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const enabled = inspectionProfile()[DJANGO_MISSING_TEMPLATE_INSPECTION]?.enabled !== false;
      let found: MissingTemplate[] = [];
      if (enabled && doc.length <= MAX_LENGTH) {
        const text = templateText(doc);
        if (text.includes("extends") || text.includes("include")) {
          const files = await templateFiles();
          if (destroyed || current !== generation || view.state.doc !== doc) return;
          // The index may still be building: report nothing rather than every template as missing.
          if (files.length) found = missingTemplates(path, text, files, projectRoot(), templateTree(doc));
          if (found.length) {
            const elsewhere = await templatesElsewhere(new Set(found.map((problem) => problem.name)));
            found = found.filter((problem) => !elsewhere.has(problem.name));
          }
        }
      }
      if (destroyed || current !== generation || view.state.doc !== doc) return;
      value.found = found;
      publish(doc, found);
    };

    const value = {
      /** What the last check found; none from an edit until the next one. */
      found: [] as MissingTemplate[],
      update: (u: { docChanged: boolean }) => {
        if (!u.docChanged) return;
        value.found = [];
        schedule(DELAY_MS);
      },
      destroy: () => {
        destroyed = true;
        generation++;
        clearTimeout(timer);
        offFs();
        offIndex();
        offRoots();
        offProfile();
        offLibraries();
        release();
      },
    };

    offFs = onIdeEvent("fsChanged", (event) => {
      const changed = [...event.created, ...event.modified, ...event.removed].map(String);
      if (!changed.some((p) => isTemplateFilesChange(p))) return;
      if (
        [...event.created, ...event.removed].some((p) => isTemplateFilesChange(String(p))) ||
        event.modified.some((p) => isTemplateRootSource(String(p)))
      )
        forgetTemplates();
      schedule(DELAY_MS);
    });
    offIndex = onIndexListChanged(() => {
      forgetTemplates();
      schedule(0);
    });
    offRoots = onIdeEvent("projectRootsChanged", () => {
      forgetTemplates();
      schedule(0);
    });
    offProfile = subscribeInspectionProfile(() => schedule(0));
    offLibraries = onLibraryRootsChanged(() => schedule(0));
    void check();
    return value;
  });

  /** The fix of each problem that `from`–`to` touches, once per missing template. */
  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    if (view.state.readOnly || inspectionProfile()[DJANGO_MISSING_TEMPLATE_INSPECTION]?.enabled === false) return [];
    const root = projectRoot();
    if (!root) return [];
    const doc = view.state.doc;
    const out: ContributedIntention[] = [];
    const seen = new Set<string>();
    for (const problem of view.plugin(plugin)?.found ?? []) {
      if (from > problem.to || to < problem.from || seen.has(problem.name)) continue;
      seen.add(problem.name);
      out.push({
        id: `django.createTemplate:${problem.from}:${problem.name}`,
        label: tx`Create template '${problem.name}'`,
        quickFix: true,
        emphasis: true,
        run: async () => {
          // The document may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          const current = projectRoot();
          if (current) await createMissingTemplate(current, problem.name);
        },
      });
    }
    return out;
  };

  return [
    plugin,
    quickFixProviders.of((view, from, to) => fixes(view, from, to)),
    intentionProviders.of((view) => {
      const { head } = view.state.selection.main;
      return fixes(view, head, head);
    }),
  ];
}
