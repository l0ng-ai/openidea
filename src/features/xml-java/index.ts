/**
 * Java names in Spring bean XML and `web.xml`, as in IntelliJ IDEA: every segment of
 * `<bean class="com.acme.Outer$Inner">` or `<servlet-class>` is a reference. A type segment
 * opens its class, found by either Java server's workspace symbols; a package segment selects
 * the package's folder in the Project view, with a chooser when several source roots have it.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import {
  CONTRIBUTED_DEFINITION,
  packageLibraryRoots,
  registerEditorContribution,
  type ContributedDefinition,
} from "@/editor/api";
import { inJavaPackage, symbols } from "@/editor/lsp/docLinks/symbols";
import { projectSourceRoots } from "@/editor/lsp/javaPackageNavigation";
import { dedupeLocations, locationItems, navigateTo } from "@/editor/lsp/navigation";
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
import { gitRevisionOf } from "@/platform/virtualDocs";
import { projectScopeForPath } from "@/ui/folderPresentation";
import { javaSegmentAt, type NameSegment } from "./names";

// JDT LS reports an annotation type as a property.
const TYPE_KINDS = new Set(["class", "interface", "enum", "struct", "property"]);

/** The classes `name` (`com.acme.Outer$Inner`) names, from the Java servers' workspace symbols. */
async function findClasses(name: string): Promise<Location[]> {
  const qualified = name.replace(/\$/g, ".");
  const dot = qualified.lastIndexOf(".");
  const [container, simple] = [qualified.slice(0, dot), qualified.slice(dot + 1)];
  // Two servers can answer with the same declaration.
  return dedupeLocations(
    (await symbols(simple))
      .filter((s) => TYPE_KINDS.has(s.kind) && s.name === simple && inJavaPackage(s.container, container))
      .map((s) => s.location),
  );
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
 * The folders of the segment's package: one per source root of the project that has it, else
 * the one in the libraries. None when the whole name's package is nowhere.
 */
async function packageDirs(path: string, segment: NameSegment): Promise<string[]> {
  const roots = rootsFor(path);
  if (await findDir(roots, segment.within)) {
    const dirs = await Promise.all(roots.map((root) => findDir([root], segment.name)));
    return [...new Set(dirs.filter((d): d is string => !!d))];
  }
  const libraries = packageLibraryRoots();
  if (!(await findDir(libraries, segment.within, segment.within))) return [];
  const dir = await findDir(libraries, segment.name, segment.within);
  return dir ? [dir] : [];
}

async function openClass(view: EditorView, pos: number, targets: Location[]) {
  if (targets.length === 1) return navigateTo(targets[0]!);
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, pos),
    title: tx`Choose Declaration`,
    items: await locationItems(targets),
  });
}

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

export function activate(): () => void {
  return registerEditorContribution({
    id: "xml-java.navigation",
    extensions: (ctx) => {
      if (ctx.virtual || ctx.language !== "xml" || gitRevisionOf(ctx.path)) return [];
      const definition: ContributedDefinition = async (view, pos, superseded) => {
        const segment = javaSegmentAt(view.state, pos, ensureSyntaxTree(view.state, pos, 50) ?? syntaxTree(view.state));
        if (!segment) return false;
        if (segment.type) {
          const targets = await findClasses(segment.name);
          if (superseded?.()) return true;
          if (!targets.length) return false;
          await openClass(view, pos, targets);
          return true;
        }
        const dirs = await packageDirs(ctx.path, segment);
        if (superseded?.()) return true;
        if (!dirs.length) return false;
        selectPackage(view, pos, dirs);
        return true;
      };
      definition.canHandle = (state, pos) => javaSegmentAt(state, pos) !== null;
      // Unconditional, as language data is queried on every keystroke: `definition` declines other positions.
      const data = [{ [CONTRIBUTED_DEFINITION]: definition }];
      return EditorState.languageData.of(() => data);
    },
  });
}
