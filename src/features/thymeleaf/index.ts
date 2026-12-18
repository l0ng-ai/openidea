/**
 * Thymeleaf navigation: Go to Declaration (⌘-click, ⌘B) on a fragment expression's template
 * name opens the template, on its selector the `th:fragment` defining it, and on a message
 * expression's key that key in each of the message bundle's `.properties` files; and a warning on
 * template and fragment names that resolve to nothing.
 */
import { Text, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import {
  offsetsToRange,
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
  templatePath,
  templatesRoot,
  thymeleafReferenceAt,
  unresolvedThymeleafReferences,
} from "./references";

const TEMPLATE_FILE = /\.html?$/i;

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

/** The Spring Boot `application.properties` / `.yml` text in the `resources` folder. */
async function applicationConfig(resources: string): Promise<ApplicationConfig> {
  const [properties, ...yaml] = await Promise.all(APPLICATION_CONFIGS.map((name) => read(`${resources}/${name}`)));
  return { properties: properties ?? "", yaml: yaml.map((text) => text ?? "") };
}

/** The definitions of `key` in the message bundles next to the templates `root`. */
async function messageTargets(root: string, key: string): Promise<Array<Location & { name?: string }>> {
  const resources = root.slice(0, root.lastIndexOf("/"));
  const { properties, yaml } = await applicationConfig(resources);
  const bases = messageBasenames([properties, ...yaml].join("\n"));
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
    const spring = path.lastIndexOf("/src/main/resources/templates/");
    if (ctx.virtual || !TEMPLATE_FILE.test(path) || spring < 0 || !isTauri()) return {};
    const resources = path.slice(0, spring + "/src/main/resources".length);
    const templates = `${resources}/templates`;
    const configs = new Set(APPLICATION_CONFIGS.map((name) => `${resources}/${name}`));
    const affectsTarget = (p: string) => p !== path && (inDir(p, templates) || configs.has(p));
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
              () => applicationConfig(resources),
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
  const offNavigation = registerNavigationProvider(async (view, offset) => {
    const doc = docOf(view);
    if (!doc || doc.virtual || !TEMPLATE_FILE.test(doc.path)) return null;
    const text = view.state.doc.toString();
    if (!text.includes("th:") && !text.includes("data-th-")) return null;
    const ref = thymeleafReferenceAt(text, offset);
    if (!ref) return null;
    const root = templatesRoot(doc.path);
    const match = (targets: Array<Location & { name?: string }>) =>
      targets.length ? { from: ref.from, to: ref.to, targets } : null;
    if (ref.kind === "message") return root ? match(await messageTargets(root, ref.key)) : null;
    const path = ref.template ? (root ? templatePath(root, ref.template) : null) : doc.path;
    if (!path) return null;
    const target = path === doc.path ? text : await read(path);
    if (target === null) return null;
    if (ref.kind === "template") return match([location(path, target, 0, 0)]);
    const at = fragmentDefinition(target, ref.fragment);
    return at < 0 ? null : match([location(path, target, at, at + ref.fragment.length)]);
  });
  return () => {
    offUnresolved();
    offNavigation();
  };
}
