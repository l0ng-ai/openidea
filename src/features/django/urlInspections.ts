/**
 * Django template inspection: quoted URL names in `{% url %}` tags that no project URLconf
 * defines. Names under unknown or dynamic URL configuration are left alone.
 */
import type { Extension, Text } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import { offsetsToRange, type EditorDocContext } from "@/editor/api";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import { onIndexListChanged } from "@/platform/indexState";
import {
  DJANGO_UNRESOLVED_URL_INSPECTION,
  DJANGO_UNRESOLVED_URL_PRODUCER,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { templateText, templateTree } from "./templateSnapshot";
import { parseDjangoTemplate } from "./templates";
import { forgetUrlNames, onUrlNamesForgotten, projectUrlIndex, type UrlIndex } from "./urls";

/** Larger templates are not parsed after each edit. */
const MAX_LENGTH = 200_000;
const DELAY_MS = 300;
const URL_NAME = /^[A-Za-z0-9_:.-]+$/;

export interface UnresolvedUrlName {
  name: string;
  /** Offsets of the name inside its quotes. */
  from: number;
  to: number;
}

/**
 * Quoted `{% url %}` names in `text` that `index` does not define. Only reported when the URL
 * configuration proves the name missing: a bare name needs a complete index, a namespaced name a
 * known namespace with no open prefix or bare uncertainty. Anything the static scan could not read
 * stays silent.
 */
export function unresolvedUrlNames(_path: string, text: string, index: UrlIndex, tree?: Tree): UnresolvedUrlName[] {
  if (!index.names.length || index.readFailed) return [];
  const names = new Set(index.names.map((url) => url.name));
  // Every namespace prefix some project URL name lives under.
  const known = new Set<string>();
  for (const name of names) {
    const parts = name.split(":");
    for (let i = 1; i < parts.length; i++) known.add(parts.slice(0, i).join(":"));
  }
  const opened = new Set(index.openNamespaces);
  const out: UnresolvedUrlName[] = [];
  for (const ref of parseDjangoTemplate(text, tree).urls) {
    const quote = text[ref.from - 1];
    if ((quote !== "'" && quote !== '"') || text[ref.to] !== quote) continue;
    // `{% url 'name'|filter %}` is not a plain name.
    if (/^\s*\|/.test(text.slice(ref.to + 1))) continue;
    const { name } = ref;
    if (!URL_NAME.test(name) || names.has(name)) continue;
    const colon = name.lastIndexOf(":");
    if (colon < 0) {
      if (index.complete) out.push({ name, from: ref.from, to: ref.to });
      continue;
    }
    const namespace = name.slice(0, colon);
    if (!namespace || colon === name.length - 1) continue;
    // An open bare configuration may itself include namespaced URLconfs.
    if (index.openBare || !known.has(namespace)) continue;
    const parts = namespace.split(":");
    let open = false;
    for (let i = 1; i <= parts.length; i++) open ||= opened.has(parts.slice(0, i).join(":"));
    if (!open) out.push({ name, from: ref.from, to: ref.to });
  }
  return out;
}

export function urlInspectionExtension(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "django-html" || ctx.virtual) return [];
  const path = ctx.path;
  const plugin = ViewPlugin.define((view) => {
    const release = holdFileDiagnostics(path, DJANGO_UNRESOLVED_URL_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    let generation = 0;
    let offFs = () => {};
    let offIndex = () => {};
    let offRoots = () => {};
    let offProject = () => {};
    let offProfile = () => {};
    let offForgotten = () => {};

    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => void check(), delay);
    };

    const publish = (doc: Text, found: UnresolvedUrlName[]) => {
      setFileDiagnostics(
        path,
        DJANGO_UNRESOLVED_URL_PRODUCER,
        found.map((problem) => ({
          range: offsetsToRange(doc, problem.from, problem.to),
          severity: "warning",
          message: tx`URL name '${problem.name}' not found`,
          source: "Django",
          code: null,
        })),
      );
    };

    const check = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const enabled = inspectionProfile()[DJANGO_UNRESOLVED_URL_INSPECTION]?.enabled !== false;
      let found: UnresolvedUrlName[] = [];
      if (enabled && doc.length <= MAX_LENGTH) {
        const text = templateText(doc);
        if (text.includes("url")) {
          const index = await projectUrlIndex();
          if (destroyed || current !== generation || view.state.doc !== doc) return;
          found = unresolvedUrlNames(path, text, index, templateTree(doc));
        }
      }
      if (destroyed || current !== generation || view.state.doc !== doc) return;
      value.found = found;
      publish(doc, found);
    };

    const value = {
      /** What the last check found; none from an edit until the next one. */
      found: [] as UnresolvedUrlName[],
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
        offProject();
        offProfile();
        offForgotten();
        release();
      },
    };

    offFs = onIdeEvent("fsChanged", (event) => {
      const changed = [...event.created, ...event.modified, ...event.removed].map(String);
      if (!changed.some((p) => /[\\/](?:urls|manage)\.py$/.test(p))) return;
      forgetUrlNames();
      schedule(0);
    });
    offIndex = onIndexListChanged(() => {
      forgetUrlNames();
      schedule(0);
    });
    offRoots = onIdeEvent("projectRootsChanged", () => {
      forgetUrlNames();
      schedule(0);
    });
    offProject = useProject.subscribe((state, previous) => {
      if (state.project?.root === previous.project?.root) return;
      forgetUrlNames();
      schedule(0);
    });
    offProfile = subscribeInspectionProfile(() => schedule(0));
    offForgotten = onUrlNamesForgotten(() => schedule(0));
    void check();
    return value;
  });

  return [plugin];
}
