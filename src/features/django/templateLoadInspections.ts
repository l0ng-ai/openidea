/**
 * Django template load inspection: tags and filters used without `{% load %}` when a project
 * app's `templatetags` library or a bundled Django library defines them, with a quick fix that
 * inserts `{% load <library> %}` after `{% extends %}` or at the top of the template. Libraries
 * the settings list in `TEMPLATES['OPTIONS']['builtins']` count as loaded.
 */
import type { Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import {
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import { onIndexListChanged } from "@/platform/indexState";
import {
  DJANGO_UNLOADED_FILTER_INSPECTION,
  DJANGO_UNLOADED_FILTER_PRODUCER,
  DJANGO_UNLOADED_TAG_INSPECTION,
  DJANGO_UNLOADED_TAG_PRODUCER,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { onIdeEvent } from "@/platform/ipc";
import { isSettings } from "./settings";
import { templateText, templateTree } from "./templateSnapshot";
import {
  DJANGO_BUNDLED_LIBRARIES,
  forgetTemplateLibraries,
  matchesLibrary,
  projectBuiltinModules,
  templateLibraries,
  type TemplateLibrary,
} from "./templatetags";
import { DJANGO_BUILTIN_FILTERS, DJANGO_BUILTIN_TAGS, parseTemplateUsage, type TemplateUsage } from "./templateUsage";

/** Larger templates are not parsed after each edit. */
const MAX_LENGTH = 200_000;
const DELAY_MS = 300;
const TEMPLATETAGS_PATH = /[\\/]templatetags[\\/]/;

export interface UnloadedUse {
  kind: "tag" | "filter";
  name: string;
  from: number;
  to: number;
  /** Project and bundled libraries that define the name. */
  libraries: string[];
}

interface LibraryNames {
  name: string;
  tags: Set<string>;
  filters: Set<string>;
}

/** Project and bundled libraries by name; a project library's names join a same-named bundled library's. */
function libraryNames(libraries: readonly TemplateLibrary[]): LibraryNames[] {
  const byName = new Map<string, LibraryNames>();
  const add = (name: string, tags: Iterable<string>, filters: Iterable<string>) => {
    let library = byName.get(name);
    if (!library) {
      library = { name, tags: new Set(), filters: new Set() };
      byName.set(name, library);
    }
    for (const tag of tags) library.tags.add(tag);
    for (const filter of filters) library.filters.add(filter);
  };
  for (const library of libraries) add(library.name, library.tags, library.filters);
  for (const library of DJANGO_BUNDLED_LIBRARIES) add(library.name, library.tags, library.filters);
  return [...byName.values()];
}

/**
 * Uses in `usage` that no preceding load makes available but a project or bundled library
 * defines; `builtins` are the modules the settings load into every template.
 */
export function unresolvedTemplateUses(
  usage: TemplateUsage,
  libraries: readonly TemplateLibrary[],
  enabled: { tag: boolean; filter: boolean } = { tag: true, filter: true },
  builtins: readonly string[] = [],
): UnloadedUse[] {
  const sources = libraryNames(libraries);
  const loadedNames = new Set<string>();
  const loadedLibraries = new Set<string>(builtins);
  const out: UnloadedUse[] = [];
  for (const event of usage.events) {
    if (event.kind === "load") {
      if (event.library !== null) for (const name of event.tokens) loadedNames.add(name);
      else for (const token of event.tokens) loadedLibraries.add(token);
      continue;
    }
    if (!enabled[event.kind]) continue;
    if (event.kind === "tag" ? DJANGO_BUILTIN_TAGS.has(event.name) : DJANGO_BUILTIN_FILTERS.has(event.name)) continue;
    if (loadedNames.has(event.name)) continue;
    const candidates = sources.filter((library) =>
      (event.kind === "tag" ? library.tags : library.filters).has(event.name),
    );
    if (!candidates.length) continue;
    if (candidates.some((library) => [...loadedLibraries].some((token) => matchesLibrary(token, library.name))))
      continue;
    const names: string[] = [];
    for (const library of candidates) if (!names.includes(library.name)) names.push(library.name);
    out.push({ kind: event.kind, name: event.name, from: event.from, to: event.to, libraries: names });
  }
  return out;
}

/** Where and what to insert for `{% load <library> %}`: after `{% extends %}` or at the top. */
export function loadInsertion(doc: Text, eol: string, library: string): { from: number; insert: string } {
  const text = templateText(doc);
  const insert = `{% load ${library} %}${eol}`;
  const { extendsTag } = parseTemplateUsage(text, templateTree(doc));
  if (extendsTag) {
    const line = doc.lineAt(extendsTag.to);
    const after = doc.sliceString(extendsTag.to, line.to);
    if (/^[ \t]*$/.test(after)) {
      if (line.number < doc.lines) return { from: doc.line(line.number + 1).from, insert };
      // The extends tag is the last line without a line break: put the load on a new line after it.
      return { from: doc.length, insert: `${eol}{% load ${library} %}` };
    }
    return { from: extendsTag.to, insert };
  }
  const from = text.startsWith("\uFEFF") ? 1 : 0;
  return { from, insert };
}

export function templateLoadInspectionExtension(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "django-html" || ctx.virtual) return [];
  const path = ctx.path;
  const plugin = ViewPlugin.define((view) => {
    const releases = [DJANGO_UNLOADED_TAG_PRODUCER, DJANGO_UNLOADED_FILTER_PRODUCER].map((producer) =>
      holdFileDiagnostics(path, producer),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    let generation = 0;
    let offFs = () => {};
    let offIndex = () => {};
    let offRoots = () => {};
    let offProfile = () => {};

    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => void check(), delay);
    };

    const publish = (doc: Text, found: UnloadedUse[]) => {
      const publishKind = (kind: UnloadedUse["kind"], producer: string) =>
        setFileDiagnostics(
          path,
          producer,
          found
            .filter((problem) => problem.kind === kind)
            .map((problem) => ({
              range: offsetsToRange(doc, problem.from, problem.to),
              severity: "warning",
              message: kind === "tag" ? tx`Unresolved tag '${problem.name}'` : tx`Unresolved filter '${problem.name}'`,
              source: "Django",
              code: null,
            })),
        );
      publishKind("tag", DJANGO_UNLOADED_TAG_PRODUCER);
      publishKind("filter", DJANGO_UNLOADED_FILTER_PRODUCER);
    };

    const check = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      const enabled = {
        tag: profile[DJANGO_UNLOADED_TAG_INSPECTION]?.enabled !== false,
        filter: profile[DJANGO_UNLOADED_FILTER_INSPECTION]?.enabled !== false,
      };
      let found: UnloadedUse[] = [];
      if ((enabled.tag || enabled.filter) && doc.length <= MAX_LENGTH) {
        const usage = parseTemplateUsage(templateText(doc), templateTree(doc));
        const hasUse = usage.events.some((event) => {
          if (event.kind === "load") return false;
          if (event.kind === "tag") return enabled.tag && !DJANGO_BUILTIN_TAGS.has(event.name);
          return enabled.filter && !DJANGO_BUILTIN_FILTERS.has(event.name);
        });
        if (hasUse) {
          const [libraries, builtins] = await Promise.all([templateLibraries(), projectBuiltinModules()]);
          if (destroyed || current !== generation || view.state.doc !== doc) return;
          found = unresolvedTemplateUses(usage, libraries, enabled, builtins);
        }
      }
      if (destroyed || current !== generation || view.state.doc !== doc) return;
      value.found = found;
      publish(doc, found);
    };

    const value = {
      /** What the last check found; none from an edit until the next one. */
      found: [] as UnloadedUse[],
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
        for (const release of releases) release();
      },
    };

    offFs = onIdeEvent("fsChanged", (event) => {
      const changed = [...event.created, ...event.modified, ...event.removed].map(String);
      if (!changed.some((path) => TEMPLATETAGS_PATH.test(path) || isSettings(path))) return;
      forgetTemplateLibraries();
      schedule(DELAY_MS);
    });
    offIndex = onIndexListChanged(() => {
      forgetTemplateLibraries();
      schedule(0);
    });
    offRoots = onIdeEvent("projectRootsChanged", () => {
      forgetTemplateLibraries();
      schedule(0);
    });
    offProfile = subscribeInspectionProfile(() => schedule(0));
    void check();
    return value;
  });

  /** The "Load from …" quick fix of each problem that `from`–`to` touches, once per library. */
  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    if (view.state.readOnly) return [];
    const profile = inspectionProfile();
    const doc = view.state.doc;
    const out: ContributedIntention[] = [];
    const seen = new Set<string>();
    for (const problem of view.plugin(plugin)?.found ?? []) {
      const inspectionId = problem.kind === "tag" ? DJANGO_UNLOADED_TAG_INSPECTION : DJANGO_UNLOADED_FILTER_INSPECTION;
      if (profile[inspectionId]?.enabled === false) continue;
      if (from > problem.to || to < problem.from) continue;
      for (const library of problem.libraries) {
        if (seen.has(library)) continue;
        seen.add(library);
        out.push({
          id: `django.loadLibrary:${library}`,
          label: tx`Load from ${library}`,
          quickFix: true,
          emphasis: true,
          run: () => {
            // The document may have changed while the popup was open.
            if (view.state.readOnly || view.state.doc !== doc) return;
            const { from: at, insert } = loadInsertion(doc, view.state.lineBreak, library);
            view.dispatch({ changes: { from: at, insert }, userEvent: "input" });
          },
        });
      }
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
