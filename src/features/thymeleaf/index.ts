/**
 * Thymeleaf navigation: Go to Declaration (⌘-click, ⌘B) on a fragment expression's template
 * name opens the template, on its selector the `th:fragment` defining it, and on a message
 * expression's key that key in each of the message bundle's `.properties` files; and a warning on
 * template and fragment names that resolve to nothing.
 */
import { Text, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import {
  invalidateNavigationProviders,
  offsetsToRange,
  onEditorEvent,
  registerEditorContribution,
  registerNavigationProvider,
  type EditorDocContext,
} from "@/editor/api";
import { setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { docOf } from "@/editor/lsp/lsp";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri, onIdeEvent, type Location } from "@/platform/ipc";
import { projectFolder, useProject } from "@/platform/project";
import {
  type ApplicationConfig,
  fragmentDefinition,
  inBundle,
  messageBasenames,
  propertyDefinition,
  resourcesRoot,
  templateLocations,
  templatePath,
  templatesRoot,
  thymeleafReferenceAt,
  unresolvedThymeleafReferences,
} from "./references";

const TEMPLATE_FILE = /\.(?:x?html|htm)$/i;

async function read(path: string): Promise<string | null> {
  try {
    return await call(commands.fsReadText(path));
  } catch {
    return null;
  }
}

function location(path: string, text: string, from: number, to: number, name?: string): Location & { name?: string } {
  return { path, range: offsetsToRange(Text.of(text.split("\n")), from, to), name };
}

const APPLICATION_CONFIGS = ["application.properties", "application.yml", "application.yaml"] as const;

const APPLICATION_CONFIG = /(?:^|\/)application(?:-[^/]+)?\.(?:properties|ya?ml)$/;

/** The Spring Boot `application.properties` / `.yml` text in the `resources` folder, and that of its profiles. */
async function applicationConfig(resources: string): Promise<ApplicationConfig> {
  const entries = await call(commands.fsReadDir(resources)).catch(() => []);
  const profiles = entries.filter(
    ({ kind, name }) => kind === "file" && name.startsWith("application-") && APPLICATION_CONFIG.test(name),
  );
  const [[properties, ...yaml], profileTexts] = await Promise.all([
    Promise.all(APPLICATION_CONFIGS.map((name) => read(`${resources}/${name}`))),
    Promise.all(profiles.map(async ({ name, path }) => ({ name, text: (await read(path)) ?? "" }))),
  ]);
  const inProfiles = (properties: boolean) =>
    profileTexts.filter(({ name }) => name.endsWith(".properties") === properties).map(({ text }) => text);
  return {
    properties: properties ?? "",
    yaml: yaml.map((text) => text ?? ""),
    profiles: { properties: inProfiles(true).join("\n"), yaml: inProfiles(false) },
  };
}

/** The files `template` may name in the template at `path`: where the application config puts templates, then the default. */
async function templateFiles(path: string, template: string): Promise<string[]> {
  const resources = resourcesRoot(path);
  if (!resources) return [];
  const { locations } = templateLocations(resources, await applicationConfig(resources));
  const nearest = templatesRoot(path);
  const root = nearest?.startsWith(`${resources}/`) ? nearest : `${resources}/templates`;
  const fallback = { prefix: `${root}/`, suffix: ".html" };
  return [...new Set([...locations, fallback].map((location) => templatePath(location, template)))];
}

/** The definitions of `key` in the message bundles of the `resources` folder. */
async function messageTargets(resources: string, key: string): Promise<Array<Location & { name?: string }>> {
  const bases = messageBasenames(await applicationConfig(resources));
  const listings = await Promise.all(
    bases.map((base) =>
      call(
        commands.fsReadDir(base.includes("/") ? `${resources}/${base.slice(0, base.lastIndexOf("/"))}` : resources),
      ).catch(() => null),
    ),
  );
  const groups = await Promise.all(
    bases.map(async (base, i) => {
      const entries = listings[i];
      if (!entries) return [];
      const files = entries.filter((entry) => entry.kind === "file" && inBundle(entry.name, base));
      const texts = await Promise.all(files.map((entry) => read(entry.path)));
      const targets: Array<Location & { name?: string }> = [];
      files.forEach((entry, j) => {
        const text = texts[j] ?? null;
        const at = text === null ? -1 : propertyDefinition(text, key);
        if (text !== null && at >= 0) targets.push(location(entry.path, text, at, at + key.length, entry.name));
      });
      return targets;
    }),
  );
  return groups.flat();
}

const SOURCE = "thymeleaf-references";
const INSPECT_DELAY = 600;

function inDir(candidate: string, dir: string): boolean {
  return candidate === dir || candidate.startsWith(`${dir}/`);
}

/** Warns about template and fragment references that resolve to nothing; re-checked on edits and file changes. */
function unresolvedReferences(ctx: EditorDocContext): Extension {
  return ViewPlugin.define((view: EditorView) => {
    const { path } = ctx;
    const spring = path.lastIndexOf("/src/main/resources/");
    if (ctx.virtual || !TEMPLATE_FILE.test(path) || spring < 0 || !isTauri()) return {};
    const resources = path.slice(0, spring + "/src/main/resources".length);
    let templates = `${resources}/templates`;
    const affectsTarget = (p: string) =>
      p !== path &&
      (inDir(p, templates) || (p.slice(0, p.lastIndexOf("/")) === resources && APPLICATION_CONFIG.test(p)));
    const readApplication = async () => {
      const config = await applicationConfig(resources);
      const prefix = templateLocations(resources, config).locations[0]?.prefix;
      if (prefix) templates = prefix.slice(0, prefix.lastIndexOf("/"));
      return config;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let seq = 0;
    let lastKey = "";
    const run = async () => {
      const mine = ++seq;
      const doc = view.state.doc;
      const text = doc.toString();
      const refs =
        text.includes("th:") || text.includes("data-th-")
          ? await unresolvedThymeleafReferences(
              path,
              text,
              readApplication,
              projectFolder(useProject.getState().project, path)?.root ?? null,
              read,
            )
          : [];
      if (mine !== seq) return;
      const diagnostics = refs.map((r) => ({
        range: offsetsToRange(doc, r.from, r.to),
        severity: "warning" as const,
        message:
          r.kind === "fragment"
            ? tx`Cannot resolve fragment '${r.fragment}'`
            : tx`Cannot resolve template '${r.template}'`,
        source: "Thymeleaf",
        code: null,
      }));
      const key = diagnostics
        .map((d) => `${d.range.start.line}:${d.range.start.col}-${d.range.end.line}:${d.range.end.col}:${d.message}`)
        .join("\n");
      if (key === lastKey) return;
      lastKey = key;
      setFileDiagnostics(path, SOURCE, diagnostics);
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void run(), INSPECT_DELAY);
    };
    schedule();
    const offFs = onIdeEvent("fsChanged", (e) => {
      if (
        e.created.some((p) => affectsTarget(p) || inDir(templates, p)) ||
        e.removed.some((p) => affectsTarget(p) || inDir(templates, p)) ||
        e.modified.some(affectsTarget)
      )
        schedule();
    });
    return {
      update: (u) => {
        if (u.docChanged) schedule();
      },
      destroy: () => {
        clearTimeout(timer);
        offFs();
        seq++;
        if (lastKey) {
          lastKey = "";
          setFileDiagnostics(path, SOURCE, []);
        }
      },
    };
  });
}

export function activate(): () => void {
  const offUnresolved = registerEditorContribution({ id: "thymeleaf.unresolved", extensions: unresolvedReferences });
  // Results are cached per document, and the application config decides where they lead.
  const offFiles = onIdeEvent("fsChanged", (e) => {
    if ([...e.created, ...e.modified, ...e.removed].some((p) => APPLICATION_CONFIG.test(p)))
      invalidateNavigationProviders();
  });
  // A save may have no watcher event.
  const offSaves = onEditorEvent((e) => {
    if (e.type === "docSaved" && APPLICATION_CONFIG.test(e.path)) invalidateNavigationProviders();
  });
  const offNavigation = registerNavigationProvider(async (view, offset) => {
    const doc = docOf(view);
    if (!doc || doc.virtual || !TEMPLATE_FILE.test(doc.path)) return null;
    const text = view.state.doc.toString();
    if (!text.includes("th:") && !text.includes("data-th-")) return null;
    const ref = thymeleafReferenceAt(text, offset);
    if (!ref) return null;
    const match = (targets: Array<Location & { name?: string }>) =>
      targets.length ? { from: ref.from, to: ref.to, targets } : null;
    if (ref.kind === "message") {
      const resources = resourcesRoot(doc.path);
      return resources ? match(await messageTargets(resources, ref.key)) : null;
    }
    const files = ref.template ? await templateFiles(doc.path, ref.template) : [doc.path];
    const texts = await Promise.all(files.map((file) => (file === doc.path ? text : read(file))));
    for (const [i, path] of files.entries()) {
      const target = texts[i] ?? null;
      if (target === null) continue;
      if (ref.kind === "template") return match([location(path, target, 0, 0)]);
      const at = fragmentDefinition(target, ref.fragment);
      if (at >= 0) return match([location(path, target, at, at + ref.fragment.length)]);
    }
    return null;
  });
  return () => {
    offUnresolved();
    offNavigation();
    offFiles();
    offSaves();
  };
}
