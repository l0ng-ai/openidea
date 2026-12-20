/**
 * Java names in Spring bean XML and `web.xml`, as in IntelliJ IDEA: every segment of
 * `<bean class="com.acme.Outer$Inner">` or `<servlet-class>` is a reference. A type segment
 * opens its class, found by either Java server's workspace symbols; a package segment selects
 * the package's folder in the Project view, with a chooser when several source roots have it.
 */
import { EditorState, type Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import {
  CONTRIBUTED_DEFINITION,
  packageLibraryRoots,
  registerEditorContribution,
  registerNavigationProvider,
  type ContributedDefinition,
} from "@/editor/api";
import { symbols } from "@/editor/lsp/docLinks/symbols";
import { projectSourceRoots } from "@/editor/lsp/javaPackageNavigation";
import { docOf } from "@/editor/lsp/lsp";
import { caretAnchor, openPopup } from "@/editor/lsp/popupStore";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, type Location, type RootKind } from "@/platform/ipc";
import { isTestPath } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import {
  attachedProjectOf,
  currentDetectedRoots,
  currentRoots,
  projectRelative,
  useProjectRoots,
} from "@/platform/projectRoots";
import { projectScopeForPath } from "@/ui/folderPresentation";
import { gitRevisionOf } from "@/platform/virtualDocs";
import { isJavaXml, javaSegmentAt, type NameSegment } from "./names";

// JDT LS reports an annotation type as a property.
const TYPE_KINDS = new Set(["class", "interface", "enum", "struct", "property"]);

const javaXml = new WeakMap<Text, boolean>();
/** The segment at `pos` of a Spring bean XML or `web.xml` document; null in other XML. */
function segmentAt(state: EditorState, pos: number): NameSegment | null {
  let is = javaXml.get(state.doc);
  if (is === undefined) javaXml.set(state.doc, (is = isJavaXml(state.doc.sliceString(0, 16384))));
  if (!is) return null;
  // Names are short and on one line: read around `pos`, not the whole document.
  const line = state.doc.lineAt(pos);
  const from = Math.max(0, line.from - 4096);
  const segment = javaSegmentAt(state.doc.sliceString(from, Math.min(state.doc.length, line.to + 1)), pos - from);
  return segment && { ...segment, from: segment.from + from, to: segment.to + from };
}

/** The classes `name` (`com.acme.Outer$Inner`) names, from the Java servers' workspace symbols. */
async function findClasses(name: string): Promise<Location[]> {
  const qualified = name.replace(/\$/g, ".");
  const simple = qualified.slice(qualified.lastIndexOf(".") + 1);
  return (await symbols(simple))
    .filter((s) => TYPE_KINDS.has(s.kind) && s.name === simple && `${s.container}.${s.name}` === qualified)
    .map((s) => s.location);
}

/**
 * The source roots of the project holding the XML file at `path` (an attached project has its
 * own): a test file also sees the tests. None outside the projects.
 */
function rootsFor(path: string): string[] {
  const project = useProject.getState().project;
  const state = useProjectRoots.getState();
  if (!project || (projectRelative(path) === null && !attachedProjectOf(path))) return [];
  const attached = state.root === project.root ? state.attached : [];
  const scope = projectScopeForPath(path, project.root, currentRoots(), currentDetectedRoots(), attached);
  const base = scope.ownerRoot ?? project.root;
  const test = path.startsWith(`${base}/`) && isTestPath(scope.ownerRoots, path.slice(base.length + 1));
  const kinds: RootKind[] = test ? ["source", "resources", "test", "testResources"] : ["source", "resources"];
  return projectSourceRoots(kinds, base, scope.ownerRoots);
}

const findDir = (roots: readonly string[], name: string, within: string | null = null) =>
  roots.length ? call(commands.fsFindPackageDir([...roots], name, within)).catch(() => null) : Promise.resolve(null);

/**
 * The folders of the segment's package: one per source root of the project that has it (only
 * the first unless `all`), else the one in the libraries. None when the whole name's package
 * is nowhere, so a dotted value that names no package (`db.properties`) is no reference.
 */
async function packageDirs(path: string, segment: NameSegment, all: boolean): Promise<string[]> {
  const roots = rootsFor(path);
  if (await findDir(roots, segment.within)) {
    const dirs = all
      ? await Promise.all(roots.map((root) => findDir([root], segment.name)))
      : [await findDir(roots, segment.name)];
    return [...new Set(dirs.filter((d): d is string => !!d))];
  }
  const libraries = packageLibraryRoots();
  if (!(await findDir(libraries, segment.within, segment.within))) return [];
  const dir = await findDir(libraries, segment.name, segment.within);
  return dir ? [dir] : [];
}

const dirLocation = (path: string): Location => ({
  path,
  range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
});

function selectPackage(view: EditorView, pos: number, dirs: readonly string[]) {
  if (dirs.length === 1) {
    void executeAction("navigate.selectInProjectView", dirs[0]);
    return;
  }
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, pos),
    title: tx`Choose Declaration`,
    items: dirs.map((dir, i) => ({
      id: `${i}`,
      label: projectRelative(dir) ?? dir,
      icon: "folder",
      run: () => void executeAction("navigate.selectInProjectView", dir),
    })),
  });
}

function eligible(view: EditorView): string | null {
  const doc = docOf(view);
  return doc && doc.language === "xml" && !doc.virtual && !gitRevisionOf(doc.path) ? doc.path : null;
}

export function activate(): () => void {
  // Hover and the click on a type: the click on a package is the definition's below.
  const offProvider = registerNavigationProvider(async (view, offset) => {
    const path = eligible(view);
    const segment = path ? segmentAt(view.state, offset) : null;
    if (!path || !segment) return null;
    const targets = segment.type
      ? await findClasses(segment.name)
      : (await packageDirs(path, segment, false)).map(dirLocation);
    return targets.length ? { from: segment.from, to: segment.to, targets } : null;
  });

  const offContribution = registerEditorContribution({
    id: "xml-java.navigation",
    extensions: (ctx) => {
      if (ctx.virtual || ctx.language !== "xml") return [];
      const definition: ContributedDefinition = async (view, pos, superseded) => {
        const path = eligible(view);
        const segment = path ? segmentAt(view.state, pos) : null;
        if (!path || !segment || segment.type) return false;
        const dirs = await packageDirs(path, segment, true);
        if (superseded?.()) return true;
        if (!dirs.length) return false;
        selectPackage(view, pos, dirs);
        return true;
      };
      // The navigation provider tells whether there is a folder to underline.
      definition.canHandle = () => false;
      const data = [{ [CONTRIBUTED_DEFINITION]: definition }];
      return EditorState.languageData.of((state, pos) => {
        const segment = segmentAt(state, pos);
        return segment && !segment.type ? data : [];
      });
    },
  });

  return () => {
    offProvider();
    offContribution();
  };
}
