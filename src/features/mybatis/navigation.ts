import { javaLanguage } from "@codemirror/lang-java";
import { EditorState, type Extension, type Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { forNamespace, loadBindings, matchesLocation, searchFiles } from "./config";
import {
  CONTRIBUTED_DEFINITION,
  CONTRIBUTED_IMPLEMENTATION,
  attachDocument,
  editorsFor,
  openEditorPaths,
  type ContributedDefinition,
  type EditorDocContext,
  type DocumentAttachment,
} from "@/editor/api";
import { executeAction } from "@/platform/actions";
import { gitRevisionOf, gitRevisionUri } from "@/platform/virtualDocs";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { editorService, notifications, type DeclarationChoice } from "@/workbench/contributions";

type Revision = ReturnType<typeof gitRevisionOf>;
const mapperPath = /(?:\/mapper\/|(?:Mapper|Dao)\.java$)/i;
type Side = "java" | "xml";
type Reference = { namespace: string; method?: string };
interface Site extends Reference {
  from: number;
  to: number;
}

export function javaSites(text: string): Site[] {
  const root = javaLanguage.parser.parse(text).topNode;
  const pkg = root.getChild("PackageDeclaration");
  const prefix = pkg
    ? text
        .slice(pkg.from, pkg.to)
        .replace(/^package\s+|\s*;$/g, "")
        .trim() + "."
    : "";
  const sites: Site[] = [];
  for (const type of root.getChildren("InterfaceDeclaration")) {
    const def = type.getChild("Definition");
    if (!def) continue;
    const namespace = prefix + text.slice(def.from, def.to);
    sites.push({ namespace, from: def.from, to: def.to });
    for (const method of type.getChild("InterfaceBody")?.getChildren("MethodDeclaration") ?? []) {
      const name = method.getChild("Definition");
      if (name) sites.push({ namespace, method: text.slice(name.from, name.to), from: name.from, to: name.to });
    }
  }
  return sites;
}

export function xmlSites(text: string): Site[] {
  const sites: Site[] = [];
  // Skip comments, CDATA and quoted '>' within attributes. Keep UTF-16 source offsets.
  const tags =
    /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<(mapper|insert|update|delete|select)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let namespace = "";
  for (const tag of text.matchAll(tags)) {
    if (!tag[1]) continue;
    const root = tag[1] === "mapper";
    for (const attr of tag[2]!.matchAll(/\s([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
      if (attr[1] !== (root ? "namespace" : "id")) continue;
      const name = attr[3] ?? attr[4]!;
      if (root) namespace = name;
      if (!namespace || !name) break;
      const from = tag.index + 1 + tag[1].length + attr.index + attr[0].length - name.length - 1;
      sites.push({ namespace, method: root ? undefined : name, from, to: from + name.length });
      break;
    }
  }
  return sites;
}

async function targets(paths: string[], ref: Reference, side: Side, rev: Revision) {
  const found: DeclarationChoice[] = [];
  if (!paths.length) return found;
  const rules = side === "xml" ? await loadBindings() : [];
  const unique = [...new Set(paths)];
  const disk = rev ? unique : unique.filter((path) => !editorsFor(path).length);
  const texts = rev
    ? await Promise.all(disk.map((path) => call(commands.vcsFileAt(path, rev.revision))))
    : disk.length
      ? await call(commands.fsReadTexts(disk))
      : [];
  for (const path of unique) {
    const text = (!rev ? editorsFor(path)[0]?.view.state.doc.toString() : undefined) ?? texts[disk.indexOf(path)];
    if (!text) continue;
    for (const site of side === "java" ? javaSites(text) : xmlSites(text)) {
      if (site.namespace !== ref.namespace || site.method !== ref.method) continue;
      const locations = forNamespace(rules, site.namespace).flatMap((r) => r.locations);
      if (side === "xml" && locations.length && !locations.some((pattern) => matchesLocation(path, pattern))) continue;
      const before = text.slice(0, site.from);
      const line = before.split("\n").length - 1;
      const col = site.from - before.lastIndexOf("\n") - 1;
      found.push({
        path: rev ? gitRevisionUri(rev.repo, rev.revision, path) : path,
        name: site.method ?? site.namespace,
        kind: site.method ? "method" : "interface",
        container: site.namespace,
        range: { start: { line, col }, end: { line, col: col + site.to - site.from } },
      });
    }
  }
  return found;
}

async function showCalls(
  view: EditorView,
  path: string,
  word: string,
  pos: { line: number; col: number },
  doc?: number,
) {
  const revision = gitRevisionOf(path);
  // revision_references maps the blob through an open working document.
  const working = revision ? await attachDocument(revision.path) : null;
  let attachment: DocumentAttachment | undefined;
  try {
    if (doc == null || doc < 0) attachment = await attachDocument(path);
    return await executeAction("find.showUsages", { view, path, word, ...pos, doc: attachment?.doc ?? doc });
  } finally {
    attachment?.release();
    working?.release();
  }
}

async function jump(
  ref: Reference,
  side: Side,
  anchor: { x: number; y: number },
  options: {
    revision?: Revision;
    onMatch?: (target: DeclarationChoice) => Promise<boolean>;
    superseded?: () => boolean;
    fallback?: boolean;
  } = {},
) {
  const root = useProject.getState().project?.root;
  const name = ref.namespace.split(".").at(-1) + "." + side;
  const rev = options.revision ?? null;
  try {
    const paths = [
      ...openEditorPaths().filter((p) => !p.startsWith("git-revision:") && p.endsWith("/" + name)),
      ...(await call(commands.findFilesNamed(name))),
    ].filter((p) => !rev || p.startsWith(rev.repo + "/"));
    let found = await targets(paths, ref, side, rev);
    // Only enumerate the Git tree if this revision used different paths.
    if (!found.length && rev && !options.superseded?.()) {
      const historical = (await call(commands.vcsRevisionFiles(rev.repo, rev.revision)))
        .filter((p) => p === name || p.endsWith("/" + name))
        .map((p) => rev.repo.replace(/\/$/, "") + "/" + p)
        .filter((p) => !paths.includes(p));
      found = await targets(historical, ref, side, rev);
    }
    if (!found.length && side === "xml") {
      const xml = await searchFiles(ref.namespace.split(".").at(-1)!, "*.xml");
      found = await targets(
        xml.filter((p) => !paths.includes(p) && (!rev || p.startsWith(rev.repo + "/"))),
        ref,
        side,
        rev,
      );
    }
    if (useProject.getState().project?.root !== root || options.superseded?.()) return true;
    if (found.length > 1 && editorService().chooseDeclaration) {
      await editorService().chooseDeclaration!(found, ref.method ?? ref.namespace, anchor);
    } else if (found.length === 1) {
      const {
        path,
        range: { start, end },
      } = found[0]!;
      if (options.onMatch) return await options.onMatch(found[0]!);
      await editorService().openFile(path, {
        focus: true,
        selection: { ...start, endLine: end.line, endCol: end.col },
      });
    } else {
      if (options.fallback) return false;
      notifications().notify({
        level: "info",
        title: tx("MyBatis mapping not found"),
        body: [ref.namespace, ref.method].filter(Boolean).join("."),
      });
    }
  } catch (error) {
    notifications().notify({ level: "error", title: tx("Cannot open MyBatis mapping"), body: String(error) });
  }
  return true;
}

export function mapperNavigation(ctx: EditorDocContext): Extension {
  const revision = gitRevisionOf(ctx.path);
  const path = revision?.path ?? ctx.path;
  const xml = path.toLowerCase().endsWith(".xml");
  const cache = new WeakMap<Text, Site[]>();
  const sites = (doc: Text) => {
    let value = cache.get(doc);
    if (!value) {
      const text = doc.toString();
      value = xml
        ? text.includes("<mapper")
          ? xmlSites(text)
          : []
        : mapperPath.test(path) || /@(?:org\.apache\.ibatis\.annotations\.)?Mapper\b/.test(text)
          ? javaSites(text)
          : [];
      cache.set(doc, value);
    }
    return value;
  };
  const at = (state: EditorState, pos: number) => sites(state.doc).find((s) => s.from <= pos && pos <= s.to);
  const implementation: ContributedDefinition = (view, pos, superseded) => {
    const site = at(view.state, pos);
    if (!site) return false;
    const rect = view.coordsAtPos(pos);
    return jump(
      site,
      xml ? "java" : "xml",
      { x: rect?.left ?? 0, y: rect?.bottom ?? 0 },
      {
        revision,
        superseded,
        fallback: !xml,
      },
    );
  };
  const definition: ContributedDefinition = (view, pos, superseded) => {
    const site = at(view.state, pos);
    if (!site) return false;
    if (!site.method) return xml && implementation(view, pos, superseded);
    if (!xml) {
      const line = view.state.doc.lineAt(site.from);
      return showCalls(view, ctx.path, site.method, { line: line.number - 1, col: site.from - line.from }, ctx.doc);
    }
    const rect = view.coordsAtPos(pos);
    return jump(
      site,
      "java",
      { x: rect?.left ?? 0, y: rect?.bottom ?? 0 },
      {
        revision,
        onMatch: (java) => showCalls(view, java.path, java.name, java.range.start),
        superseded,
      },
    );
  };
  if (!xml) {
    // Trust the Java server's exact declaration, never a receiver name guessed from source text.
    const fromCall =
      (calls: boolean): NonNullable<ContributedDefinition["onTarget"]> =>
      async (view, pos, target, superseded) => {
        const file = gitRevisionOf(target.path)?.path ?? target.path;
        if (!file.endsWith(".java") || !mapperPath.test(file) || file === path) return false;
        const uri = revision ? gitRevisionUri(revision.repo, revision.revision, file) : target.path;
        const java = await attachDocument(uri).catch(() => null);
        if (!java) return false;
        try {
          const { line, col } = target.range.start;
          const text = java.contents();
          if (line < 0 || line >= text.lines) return false;
          const offset = text.line(line + 1).from + col;
          const site = javaSites(java.text()).find((s) => s.method && s.from <= offset && offset <= s.to);
          const word = view.state.wordAt(pos);
          if (!site?.method || !word || site.method !== view.state.sliceDoc(word.from, word.to) || superseded())
            return false;
          const method = site.method;
          const rect = view.coordsAtPos(pos);
          return await jump(
            site,
            "xml",
            { x: rect?.left ?? 0, y: rect?.bottom ?? 0 },
            {
              revision,
              superseded,
              fallback: true,
              onMatch: calls ? () => showCalls(view, uri, method, { line, col }, java.doc) : undefined,
            },
          );
        } finally {
          java.release();
        }
      };
    implementation.onTarget = fromCall(false);
    definition.onTarget = fromCall(true);
  }
  definition.canHandle = (state, pos) => !!at(state, pos);
  definition.referenceAt = (state, pos) => at(state, pos) ?? null;
  return [
    EditorState.languageData.of(() => [
      { [CONTRIBUTED_DEFINITION]: definition, [CONTRIBUTED_IMPLEMENTATION]: implementation },
    ]),
  ];
}
