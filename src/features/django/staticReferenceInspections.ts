/**
 * Django template static reference inspection: quoted `{% static '…' %}` paths that resolve to
 * no file under the project's static roots (the apps' `static` folders and `STATICFILES_DIRS`,
 * excluding `STATIC_ROOT`). A path in a folder that none of them has is left alone: it may come
 * from an installed app.
 */
import type { Extension, Text } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import { offsetsToRange, type EditorDocContext } from "@/editor/api";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import { onIndexListChanged } from "@/platform/indexState";
import {
  DJANGO_UNRESOLVED_STATIC_REFERENCE_INSPECTION,
  DJANGO_UNRESOLVED_STATIC_REFERENCE_PRODUCER,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { onIdeEvent } from "@/platform/ipc";
import {
  forgetStaticFiles,
  isStaticFilesChange,
  projectStaticRoots,
  relativeStaticPath,
  staticFileExists,
  staticFolderExists,
  staticRefs,
  type StaticReference,
} from "./staticFiles";
import { templateText, templateTree } from "./templateSnapshot";

/** Larger templates are not parsed after each edit. */
const MAX_LENGTH = 200_000;
const DELAY_MS = 300;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const hasControl = (text: string) => [...text].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

export interface UnresolvedStaticReference {
  /** The quoted path, without its quotes. */
  name: string;
  /** Offsets of the path inside its quotes. */
  from: number;
  to: number;
}

/** The path of a quoted `{% static %}` name under a static root, or null when it names no project file. */
function staticReferencePath(name: string): string | null {
  if (!name || name.startsWith("/") || SCHEME.test(name) || hasControl(name)) return null;
  return relativeStaticPath(name);
}

/** Quoted `{% static %}` paths in `text` that name a relative static file, in source order. */
export function staticReferenceCandidates(text: string, tree?: Tree): StaticReference[] {
  const out: StaticReference[] = [];
  for (const ref of staticRefs(text, tree)) {
    // An unclosed string still being typed has no quote at the end of its name.
    if (text[ref.to] !== ref.quote) continue;
    if (ref.name.includes("%}") || /[\r\n]/.test(ref.name) || ref.name.includes("{{") || ref.name.includes("{%"))
      continue;
    if (!staticReferencePath(ref.name)) continue;
    out.push(ref);
  }
  return out;
}

/** Quoted `{% static %}` paths in `text` that resolve to no file under `roots`, in source order. */
export async function unresolvedStaticReferences(
  text: string,
  roots: readonly string[],
  exists: (path: string) => Promise<boolean> = staticFileExists,
  hasFolder: (path: string) => Promise<boolean> = staticFolderExists,
  tree?: Tree,
): Promise<UnresolvedStaticReference[]> {
  if (!roots.length) return [];
  const candidates = staticReferenceCandidates(text, tree);
  if (!candidates.length) return [];
  const checked = new Map<string, Promise<boolean>>();
  const resolves = (relative: string) => {
    let pending = checked.get(relative);
    if (!pending) {
      pending = Promise.all(roots.map((root) => exists(`${root}/${relative}`).catch(() => false))).then((found) =>
        found.some(Boolean),
      );
      checked.set(relative, pending);
    }
    return pending;
  };
  const folders = new Map<string, Promise<boolean>>();
  const known = (name: string) => {
    let pending = folders.get(name);
    if (!pending) {
      pending = Promise.all(roots.map((root) => hasFolder(`${root}/${name}`).catch(() => false))).then((found) =>
        found.some(Boolean),
      );
      folders.set(name, pending);
    }
    return pending;
  };
  const found = await Promise.all(
    candidates.map(async (ref) => {
      const relative = staticReferencePath(ref.name);
      if (!relative || (await resolves(relative))) return null;
      // An installed app (`admin/…`) or a build brings folders of its own: only the project's are known.
      const slash = relative.indexOf("/");
      if (slash > 0 && !(await known(relative.slice(0, slash)))) return null;
      return { name: ref.name, from: ref.from, to: ref.to };
    }),
  );
  return found.filter((problem): problem is UnresolvedStaticReference => problem !== null);
}

export function staticReferenceInspectionExtension(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "django-html" || ctx.virtual) return [];
  const path = ctx.path;
  const plugin = ViewPlugin.define((view) => {
    const release = holdFileDiagnostics(path, DJANGO_UNRESOLVED_STATIC_REFERENCE_PRODUCER);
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

    const publish = (doc: Text, found: UnresolvedStaticReference[]) => {
      setFileDiagnostics(
        path,
        DJANGO_UNRESOLVED_STATIC_REFERENCE_PRODUCER,
        found.map((problem) => ({
          range: offsetsToRange(doc, problem.from, problem.to),
          severity: "warning",
          message: tx`Unresolved static reference '${problem.name}'`,
          source: "Django",
          code: null,
        })),
      );
    };

    const check = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const enabled = inspectionProfile()[DJANGO_UNRESOLVED_STATIC_REFERENCE_INSPECTION]?.enabled !== false;
      let found: UnresolvedStaticReference[] = [];
      if (enabled && doc.length <= MAX_LENGTH) {
        const text = templateText(doc);
        if (text.includes("static")) {
          const roots = await projectStaticRoots();
          if (destroyed || current !== generation || view.state.doc !== doc) return;
          // The static folders may still be loading or unreadable: report nothing rather than every reference missing.
          if (roots.length)
            found = await unresolvedStaticReferences(
              text,
              roots,
              staticFileExists,
              staticFolderExists,
              templateTree(doc),
            );
        }
      }
      if (destroyed || current !== generation || view.state.doc !== doc) return;
      publish(doc, found);
    };

    const value = {
      update: (u: { docChanged: boolean }) => {
        if (!u.docChanged) return;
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
        release();
      },
    };

    offFs = onIdeEvent("fsChanged", (event) => {
      const changed = [...event.created, ...event.modified, ...event.removed].map(String);
      if (!changed.some(isStaticFilesChange)) return;
      forgetStaticFiles();
      schedule(DELAY_MS);
    });
    offIndex = onIndexListChanged(() => {
      forgetStaticFiles();
      schedule(0);
    });
    offRoots = onIdeEvent("projectRootsChanged", () => {
      forgetStaticFiles();
      schedule(0);
    });
    offProfile = subscribeInspectionProfile(() => schedule(0));
    void check();
    return value;
  });

  return [plugin];
}
