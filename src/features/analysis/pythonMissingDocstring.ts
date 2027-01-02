/**
 * PyCharm's "Missing or empty docstring" inspection: public modules, classes and functions without
 * a docstring are reported, and so are docstrings with no text. Off by default, as in PyCharm.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import { inspectionControlProviders, offsetsToRange, quickFixProviders, type EditorDocContext } from "@/editor/api";
import { inspectionsAt } from "@/editor/lsp/diagnostics";
import { insertPythonDocstring, stringExpression } from "@/editor/lsp/semantic/python/docstring";
import { tx } from "@/platform/i18n";
import {
  enabledByDefault,
  inspectionProfile,
  PYTHON_MISSING_DOCSTRING_INSPECTION,
  PYTHON_MISSING_DOCSTRING_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts } from "@/platform/ipc";
import { nodesNamed } from "./pythonNodes";
import { isSuppressed, suppressControls } from "./pythonSuppression";
import {
  latestSyntaxFacts,
  latestSyntaxFindings,
  pythonSyntaxExtensions,
  pythonSyntaxInspection,
} from "./pythonSyntaxRunner";

/** Standard base classes that have no docstring to inherit and declare no public method a subclass would override. */
const PLAIN_BASES =
  /^(?:(?:abc\.)?ABC|(?:(?:typing|typing_extensions)\.)?(?:Generic|Protocol|NamedTuple|TypedDict)|(?:enum\.)?(?:Enum|IntEnum|StrEnum|Flag|IntFlag)|object|BaseException|Exception|(?:Arithmetic|Assertion|Attribute|EOF|Import|Index|Key|Lookup|Name|NotImplemented|OS|Runtime|Type|Value)Error)$/;
const FIXTURES = new Set(["fixture", "pytest.fixture", "pytest_asyncio.fixture"]);

export interface MissingDocstringFinding {
  /** The name of the class or function, the first word of a module, or the empty docstring. */
  from: number;
  to: number;
  kind: "missing" | "empty";
  owner: "module" | "class" | "function";
}

function children(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

/** The first statement of a module or a body; null when there is none. */
function firstStatement(node: SyntaxNode): SyntaxNode | null {
  const first = children(node).find((child) => child.name !== ":" && child.name !== "Comment");
  return (first?.name === "StatementGroup" ? first.firstChild : first) ?? null;
}

function docstringOf(node: SyntaxNode, doc: Text): SyntaxNode | null {
  const first = firstStatement(node);
  const value = first?.name === "ExpressionStatement" ? first.firstChild : null;
  return value && stringExpression(value, doc) ? value : null;
}

/** Whether every part of the docstring `node` holds only spaces and line breaks. */
function isBlank(node: SyntaxNode, doc: Text): boolean {
  if (node.name !== "String")
    return children(node).every((child) => ["(", ")", "Comment"].includes(child.name) || isBlank(child, doc));
  return /^[A-Za-z]*("""|'''|"|')\s*\1$/.test(doc.sliceString(node.from, node.to));
}

/** The class or function whose body directly holds the definition `node`, or null at the top level. */
function scopeOf(node: SyntaxNode): SyntaxNode | null {
  let parent = node.parent;
  while (parent && parent.name !== "ClassDefinition" && parent.name !== "FunctionDefinition") parent = parent.parent;
  return parent;
}

/** The names of the decorators on `node`, without their arguments: `overload`, `x.setter`. */
function decoratorsOf(node: SyntaxNode, doc: Text): string[] {
  if (node.parent?.name !== "DecoratedStatement") return [];
  return node.parent
    .getChildren("Decorator")
    .map((decorator) => /^@\s*([\w.]*)/.exec(doc.sliceString(decorator.from, decorator.to))?.[1] ?? "");
}

interface Definition {
  node: SyntaxNode;
  nameNode: SyntaxNode;
  name: string;
  body: SyntaxNode;
  documented: boolean;
}

interface ClassInfo extends Definition {
  /** Names of the base classes; null for a base that is not a plain name, such as a call. */
  bases: (string | null)[];
  methods: Definition[];
}

function definition(node: SyntaxNode, doc: Text): Definition | null {
  const nameNode = node.getChild("VariableName");
  const body = node.getChild("Body");
  if (!nameNode || !body || !firstStatement(body) || firstStatement(body)!.type.isError) return null;
  const docstring = docstringOf(body, doc);
  const name = doc.sliceString(nameNode.from, nameNode.to);
  return { node, nameNode, name, body, documented: !!docstring && !isBlank(docstring, doc) };
}

function basesOf(node: SyntaxNode, doc: Text): (string | null)[] {
  const args = node.getChild("ArgList");
  if (!args) return [];
  return splitArguments(args).flatMap((parts) => {
    // `metaclass=Meta` is not a base.
    if (parts[1]?.name === "AssignOp") return [];
    let base = parts.length === 1 ? parts[0]! : null;
    // `Base[int]` inherits from `Base`.
    if (base?.name === "MemberExpression" && base.lastChild?.name === "]") base = base.firstChild;
    if (base?.name !== "VariableName" && base?.name !== "MemberExpression") return [null];
    return [doc.sliceString(base.from, base.to)];
  });
}

/** The nodes of each argument of `args`, comments left out. */
function splitArguments(args: SyntaxNode): SyntaxNode[][] {
  const out: SyntaxNode[][] = [[]];
  for (const child of children(args)) {
    if (child.name === "(" || child.name === ")" || child.name === "Comment") continue;
    if (child.name === ",") out.push([]);
    else out.at(-1)!.push(child);
  }
  return out.filter((parts) => parts.length);
}

/** Public modules, classes and functions of `state` with a missing or empty docstring, in source order. */
export function missingDocstringFindings(state: EditorState, tree?: Tree): MissingDocstringFinding[] {
  tree ??= ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const { doc } = state;
  const findings: MissingDocstringFinding[] = [];

  const check = (owner: MissingDocstringFinding["owner"], body: SyntaxNode, marker: SyntaxNode, inherits = false) => {
    const docstring = docstringOf(body, doc);
    if (docstring) {
      if (isBlank(docstring, doc)) findings.push({ from: docstring.from, to: docstring.to, kind: "empty", owner });
    } else if (!inherits) findings.push({ from: marker.from, to: marker.to, kind: "missing", owner });
  };

  // An empty file, such as many an `__init__.py`, has nothing to document.
  let word = firstStatement(tree.topNode);
  while (word?.firstChild) word = word.firstChild;
  if (word && !word.type.isError) check("module", tree.topNode, word);

  const classes = new Map<number, ClassInfo>();
  const byName = new Map<string, ClassInfo[]>();
  for (const node of nodesNamed(tree, "ClassDefinition")) {
    const def = definition(node, doc);
    if (!def) continue;
    const info: ClassInfo = { ...def, bases: basesOf(node, doc), methods: [] };
    classes.set(node.from, info);
    byName.set(def.name, [...(byName.get(def.name) ?? []), info]);
  }
  const functions: { def: Definition; owner: ClassInfo | undefined }[] = [];
  for (const node of nodesNamed(tree, "FunctionDefinition")) {
    const def = definition(node, doc);
    if (!def) continue;
    const scope = scopeOf(node);
    const owner = scope?.name === "ClassDefinition" ? classes.get(scope.from) : undefined;
    owner?.methods.push(def);
    functions.push({ def, owner });
  }

  /** The class that `base` names in the header of `cls`; null when this file does not tell. */
  const resolve = (cls: ClassInfo, base: string): ClassInfo | null => {
    const visible = (byName.get(base) ?? []).filter((other) => {
      if (other.node.from >= cls.node.from) return false;
      const scope = scopeOf(other.node);
      if (!scope || scope.from === scopeOf(cls.node)?.from) return true;
      return scope.name === "FunctionDefinition" && scope.from < cls.node.from && scope.to >= cls.node.to;
    });
    return visible.length === 1 ? visible[0]! : null;
  };
  /**
   * Whether a base class has a docstring of its own (for `method`: on that method), which is
   * inherited. A base that this file does not define may have one, so it counts too.
   */
  const inheritsDocstring = (cls: ClassInfo, method?: string): boolean =>
    cls.bases.some((base) => {
      if (base === null) return true;
      const parent = resolve(cls, base);
      if (!parent) return byName.has(base) || !PLAIN_BASES.test(base);
      const documented = method
        ? parent.methods.some((other) => other.name === method && other.documented)
        : parent.documented;
      return documented || inheritsDocstring(parent, method);
    });

  const isTest = (def: Definition) =>
    def.name.startsWith("test") && !decoratorsOf(def.node, doc).some((name) => FIXTURES.has(name));
  const nestedClasses = new Map<ClassInfo, ClassInfo[]>();
  for (const info of classes.values()) {
    const outer = scopeOf(info.node);
    const owner = outer?.name === "ClassDefinition" ? classes.get(outer.from) : undefined;
    if (owner) nestedClasses.set(owner, [...(nestedClasses.get(owner) ?? []), info]);
  }
  const isTestClass = (info: ClassInfo): boolean =>
    info.bases.some((base) => base?.endsWith("TestCase")) ||
    (/^Test|Test$/.test(info.name) &&
      (info.methods.some((method) => method.name === "setUp" || isTest(method)) ||
        !!nestedClasses.get(info)?.some(isTestClass)));

  for (const info of classes.values()) {
    if (info.name.startsWith("_") || isTestClass(info)) continue;
    check("class", info.body, info.nameNode, inheritsDocstring(info));
  }
  for (const { def, owner } of functions) {
    if (def.name.startsWith("_") || isTest(def)) continue;
    // The getter documents a property, and the implementation documents an overloaded function.
    if (decoratorsOf(def.node, doc).some((name) => /\.(?:setter|deleter)$|(?:^|\.)overload$/.test(name))) continue;
    check("function", def.body, def.nameNode, !!owner && inheritsDocstring(owner, def.name));
  }
  return findings.sort((a, b) => a.from - b.from);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides) =>
  profile[PYTHON_MISSING_DOCSTRING_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_MISSING_DOCSTRING_INSPECTION);

/** Reports missing and empty docstrings of Python documents and offers to insert a stub for a function. */
export function pythonMissingDocstringExtension(ctx: EditorDocContext): Extension {
  return pythonSyntaxExtensions(ctx, [pythonMissingDocstringInspection]);
}

export const pythonMissingDocstringInspection = pythonSyntaxInspection<MissingDocstringFinding>({
  producer: PYTHON_MISSING_DOCSTRING_PRODUCER,
  debugName: "pythonMissingDocstring",
  isOn,
  find: (state, tree) => missingDocstringFindings(state, tree),
  report: (doc: Text, findings: readonly MissingDocstringFinding[], facts: PythonFacts) => {
    const diagnostics: Diagnostic[] = [];
    const visible: MissingDocstringFinding[] = [];
    for (const finding of findings) {
      const diagnostic: Diagnostic = {
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "info",
        message: finding.kind === "missing" ? tx`Missing docstring` : tx`Empty docstring`,
        source: "Python",
        code: PYTHON_MISSING_DOCSTRING_INSPECTION,
      };
      if (isSuppressed(diagnostic, facts.suppressions)) continue;
      diagnostics.push(diagnostic);
      visible.push(finding);
    }
    return { diagnostics, findings: visible };
  },
  controls: (ctx) => [
    inspectionControlProviders.of((view, id) =>
      suppressControls(view, id, latestSyntaxFacts(view, PYTHON_MISSING_DOCSTRING_PRODUCER)),
    ),
    // Alt+Enter on a function name has the same action from the editor, whether or not the inspection is on.
    quickFixProviders.of((view, from, to) => {
      if (view.state.readOnly) return [];
      const current = latestSyntaxFindings<MissingDocstringFinding>(view, PYTHON_MISSING_DOCSTRING_PRODUCER);
      if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
      return current.findings
        .filter(
          (finding) =>
            finding.kind === "missing" &&
            finding.owner === "function" &&
            from <= finding.to &&
            to >= finding.from &&
            inspectionsAt(ctx.path, current.doc, finding.from).some(
              (i) => i.id === PYTHON_MISSING_DOCSTRING_INSPECTION,
            ),
        )
        .map((finding) => ({
          id: `python.insertMissingDocstring:${finding.from}`,
          label: tx`Insert a documentation string stub`,
          quickFix: true,
          run: () => {
            if (view.state.doc === current.doc && isOn(inspectionProfile())) insertPythonDocstring(view, finding.from);
          },
        }));
    }),
  ],
});
