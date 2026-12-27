/**
 * Java names in the XML files of Java frameworks (Spring, `web.xml`, logback, JPA…), as in IntelliJ
 * IDEA: every segment of `<bean class="com.acme.Outer$Inner">` or `<servlet-class>` is a reference. A type segment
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
  const [container, simple] = dot < 0 ? ["", qualified] : [qualified.slice(0, dot), qualified.slice(dot + 1)];
  // Two servers can answer with the same declaration.
  return dedupeLocations(
    (await symbols(simple))
      .filter((s) => TYPE_KINDS.has(s.kind) && s.name === simple && inJavaPackage(s.container, container))
      .map((s) => s.location),
  );
}

/**
 * The roots to look for a package in, best first, of the project holding the XML file at `path`
 * (an attached project has its own): the sources (and tests, for a test file), then its other
 * roots. None outside the projects.
 */
function rootsFor(path: string): string[][] {
  const project = useProject.getState().project;
  const state = useProjectRoots.getState();
  if (!project || (projectRelative(path) === null && !attachedProjectOf(path))) return [];
  const attached = state.root === project.root ? state.attached : [];
  const scope = projectScopeForPath(path, project.root, currentRoots(), currentDetectedRoots(), attached);
  const base = scope.ownerRoot ?? project.root;
  const test = path.startsWith(`${base}/`) && isTestPath(scope.ownerRoots, path.slice(base.length + 1));
  const first: RootKind[] = test ? ["source", "test"] : ["source"];
  const rest = (["source", "test", "resources", "testResources"] as const).filter((kind) => !first.includes(kind));
  return [projectSourceRoots(first, base, scope.ownerRoots), projectSourceRoots(rest, base, scope.ownerRoots)];
}

const findDir = (roots: readonly string[], name: string, within: string | null = null) =>
  roots.length ? call(commands.fsFindPackageDir([...roots], name, within)).catch(() => null) : Promise.resolve(null);

/** The folders of the segment's package: one per root of the first tier that has it, else the libraries'. */
async function packageDirs(path: string, segment: NameSegment): Promise<string[]> {
  for (const roots of rootsFor(path)) {
    // oxlint-disable-next-line no-await-in-loop -- a later tier only when the earlier one has no folder
    const dirs = await Promise.all(roots.map((root) => findDir([root], segment.name)));
    const own = [...new Set(dirs.filter((d): d is string => !!d))];
    if (own.length) return own;
  }
  const dir = await findDir(packageLibraryRoots(), segment.name, segment.within);
  return dir ? [dir] : [];
}

async function openClass(view: EditorView, pos: number, targets: Location[], superseded?: () => boolean) {
  if (targets.length === 1) return navigateTo(targets[0]!);
  const items = await locationItems(targets);
  if (superseded?.()) return;
  openPopup({ kind: "list", anchor: caretAnchor(view, pos), title: tx`Choose Declaration`, items });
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
        for (const type of segment.guessed ? [segment.type, !segment.type] : [segment.type]) {
          // oxlint-disable no-await-in-loop -- the other reading only when the first finds nothing
          if (type) {
            const targets = await findClasses(segment.name);
            if (superseded?.()) return true;
            if (targets.length) {
              await openClass(view, pos, targets, superseded);
              return true;
            }
          } else {
            const dirs = await packageDirs(ctx.path, segment);
            if (superseded?.()) return true;
            if (dirs.length) {
              selectPackage(view, pos, dirs);
              return true;
            }
          }
          // oxlint-enable no-await-in-loop
        }
        // Decline the position: plugins, LSP and links after this provider may resolve it; the
        // gesture's final hint still appears when nobody does.
        return false;
      };
      definition.referenceAt = (state, pos) => javaSegmentAt(state, pos);
      definition.canHandle = (state, pos) => javaSegmentAt(state, pos) !== null;
      // Unconditional, as language data is queried on every keystroke: `definition` declines other positions.
      const data = [{ [CONTRIBUTED_DEFINITION]: definition }];
      return EditorState.languageData.of(() => data);
    },
  });
}
