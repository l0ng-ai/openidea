/**
 * Completion of Maven dependencies in `pom.xml` (and Gradle version catalogs):
 * - Inside `<dependencies>` (or `<dependency>`), typing `<` offers `<dependency>`
 *   expanding `<groupId>` / `<artifactId>` snippet fields (or missing child tags).
 * - Inside `<groupId>`, `<artifactId>` or `<version>` of a `<dependency>`, asks the
 *   backend for local-repository, managed-BOM, and Maven Central coordinates; picking
 *   an `<artifactId>` atomically backfills a missing/empty `<groupId>` and (when not
 *   governed by `<dependencyManagement>`) `<version>`.
 */
import {
  pickedCompletion,
  snippet,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { EditorSelection, EditorState, type ChangeSpec, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { whenSynced, type EditorDocContext } from "@/editor/api";
import { gatedGradleCatalogExtension } from "@/editor/gradleCatalogGate";
import { backgroundRequestsBlocked } from "@/platform/backgroundRequests";
import { call, commands, isTauri, nextRequestId, type PomCompletionOption } from "@/platform/ipc";

interface DependencyTagSpec {
  name: string;
  snippet: string;
  typeText?: string;
}

const DEPENDENCY_SNIPPET = "<dependency>\n\t<groupId>${1}</groupId>\n\t<artifactId>${2}</artifactId>\n</dependency>${}";

const DEPENDENCY_CHILD_TAGS: readonly DependencyTagSpec[] = [
  { name: "groupId", snippet: "<groupId>${1}</groupId>${}" },
  { name: "artifactId", snippet: "<artifactId>${1}</artifactId>${}" },
  { name: "version", snippet: "<version>${1}</version>${}" },
  { name: "scope", snippet: "<scope>${1}</scope>${}" },
  { name: "type", snippet: "<type>${1}</type>${}" },
  { name: "classifier", snippet: "<classifier>${1}</classifier>${}" },
  { name: "optional", snippet: "<optional>${1:true}</optional>${}" },
  {
    name: "exclusions",
    snippet:
      "<exclusions>\n\t<exclusion>\n\t\t<groupId>${1}</groupId>\n\t\t<artifactId>${2}</artifactId>\n\t</exclusion>\n</exclusions>${}",
    typeText: "<exclusion>",
  },
  { name: "systemPath", snippet: "<systemPath>${1}</systemPath>${}" },
];

const TAG_PREFIX_RE = /<([A-Za-z0-9_-]*)$/;
const TAG_VALID_FOR = /^[A-Za-z0-9_-]*$/;

interface XmlFrame {
  name: string;
  tagStart: number;
  openEnd: number;
}

interface PomTagContext {
  kind: "dependencies" | "dependency";
  from: number;
  to: number;
  typed: string;
  tags: readonly DependencyTagSpec[];
}

interface ChildElementSpan {
  tagStart: number;
  innerFrom: number;
  innerTo: number;
  closeEnd: number | null;
  text: string;
  /** True for self-closing empty tags such as `<groupId/>` or `<version/>`. */
  selfClosing?: boolean;
}

interface EnclosingDependency {
  groupId: ChildElementSpan | null;
  artifactId: ChildElementSpan | null;
  version: ChildElementSpan | null;
}

function localName(raw: string): string {
  const colon = raw.lastIndexOf(":");
  return colon >= 0 ? raw.slice(colon + 1) : raw;
}

function isDependenciesPath(stack: readonly XmlFrame[]): boolean {
  const names = stack.map((f) => f.name);
  if (names[0] !== "project" || names[names.length - 1] !== "dependencies") return false;
  if (names.length === 2) return true;
  if (names.length === 3) return names[1] === "dependencyManagement";
  if (names.length === 4) return names[1] === "profiles" && names[2] === "profile";
  if (names.length === 5)
    return names[1] === "profiles" && names[2] === "profile" && names[3] === "dependencyManagement";
  return false;
}

/** Finds the closing `>` of an opening XML tag starting at `start`, honoring quoted attributes. */
function findTagEnd(doc: string, start: number, limit: number): number {
  let quote = "";
  for (let i = start + 1; i < limit; i++) {
    const ch = doc[i]!;
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return i;
  }
  return -1;
}

/**
 * Walks XML markup in `doc[0..limit]`. Returns `null` if `limit` falls inside a comment,
 * CDATA section, processing instruction, DOCTYPE, or an unclosed tag; otherwise returns the
 * stack of open ancestor elements at `limit`.
 */
function openStackAt(doc: string, limit: number): XmlFrame[] | null {
  const stack: XmlFrame[] = [];
  let i = 0;
  while (i < limit) {
    const lt = doc.indexOf("<", i);
    if (lt < 0 || lt >= limit) break;
    if (doc.startsWith("<!--", lt)) {
      const end = doc.indexOf("-->", lt + 4);
      if (end < 0 || end + 3 > limit) return null;
      i = end + 3;
      continue;
    }
    if (doc.startsWith("<![CDATA[", lt)) {
      const end = doc.indexOf("]]>", lt + 9);
      if (end < 0 || end + 3 > limit) return null;
      i = end + 3;
      continue;
    }
    if (doc.startsWith("<?", lt)) {
      const end = doc.indexOf("?>", lt + 2);
      if (end < 0 || end + 2 > limit) return null;
      i = end + 2;
      continue;
    }
    if (doc.startsWith("<!", lt)) {
      const end = findTagEnd(doc, lt, limit);
      if (end < 0) return null;
      i = end + 1;
      continue;
    }
    if (doc.startsWith("</", lt)) {
      const end = doc.indexOf(">", lt + 2);
      if (end < 0 || end >= limit) return null;
      const name = localName(doc.slice(lt + 2, end).trim());
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k]!.name === name) {
          stack.length = k;
          break;
        }
      }
      i = end + 1;
      continue;
    }
    const end = findTagEnd(doc, lt, limit);
    if (end < 0) return null;
    const raw = doc.slice(lt + 1, end);
    const selfClosing = raw.trimEnd().endsWith("/");
    const nameMatch = /^([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(raw.trimStart());
    if (nameMatch && !selfClosing) {
      stack.push({ name: localName(nameMatch[1]!), tagStart: lt, openEnd: end + 1 });
    }
    i = end + 1;
  }
  return stack;
}

/** Direct child element names already declared inside the `<dependency>` whose body starts at `depOpenEnd`. */
function directDependencyChildren(doc: string, depOpenEnd: number, skipLt: number): Set<string> {
  const existing = new Set<string>();
  let depth = 0;
  let i = depOpenEnd;
  while (i < doc.length) {
    const lt = doc.indexOf("<", i);
    if (lt < 0) break;
    if (lt === skipLt) {
      i = lt + 1;
      continue;
    }
    if (doc.startsWith("<!--", lt)) {
      const end = doc.indexOf("-->", lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (doc.startsWith("<![CDATA[", lt)) {
      const end = doc.indexOf("]]>", lt + 9);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (doc.startsWith("<?", lt)) {
      const end = doc.indexOf("?>", lt + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    if (doc.startsWith("<!", lt)) {
      const end = findTagEnd(doc, lt, doc.length);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (doc.startsWith("</", lt)) {
      const end = doc.indexOf(">", lt + 2);
      if (end < 0) break;
      const name = localName(doc.slice(lt + 2, end).trim());
      // `<dependency>` never nests inside `<dependency>` or `<dependencies>`, so an unclosed child
      // must still terminate at the enclosing `</dependency>` / `</dependencies>`.
      if (name === "dependency" || name === "dependencies") break;
      if (depth > 0) depth--;
      i = end + 1;
      continue;
    }
    const end = findTagEnd(doc, lt, doc.length);
    if (end < 0) break;
    const raw = doc.slice(lt + 1, end);
    const selfClosing = raw.trimEnd().endsWith("/");
    const nameMatch = /^([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(raw.trimStart());
    if (nameMatch) {
      if (depth === 0) existing.add(localName(nameMatch[1]!));
      if (!selfClosing) depth++;
    }
    i = end + 1;
  }
  return existing;
}

const OUTER_CLOSERS = new Set(["dependencies", "dependencyManagement", "profile", "profiles", "project"]);

/**
 * Whether `>` at `pos` belongs to an existing opening element (such as `<dependency|>\n  <groupId>...`,
 * `<dep|>\n  <groupId>...</dependency>`, `<sc|></scope>`, or `<|></>`) rather than a fresh
 * auto-closed empty stub (`<|>`, `<d|>`).
 */
function isExistingElementCloseAngle(doc: string, pos: number, parentKind: "dependencies" | "dependency"): boolean {
  if (doc[pos] !== ">") return false;
  const after = doc.slice(pos + 1);
  // Immediate non-whitespace body text right after `>` (`<sc|>compile</sc>`) means an existing element.
  const firstNonSpace = after.search(/\S/);
  if (firstNonSpace >= 0 && after[firstNonSpace] !== "<") return true;
  // Any closing tag at `depth === 0` that does not close the enclosing parent/ancestor proves
  // this `>` belongs to an existing opening element (even if its name is mid-edit without linkedTags).
  let i = pos + 1;
  let depth = 0;
  while (i < doc.length) {
    const lt = doc.indexOf("<", i);
    if (lt < 0) break;
    if (doc.startsWith("<!--", lt)) {
      const end = doc.indexOf("-->", lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (doc.startsWith("<![CDATA[", lt)) {
      const end = doc.indexOf("]]>", lt + 9);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (doc.startsWith("<?", lt)) {
      const end = doc.indexOf("?>", lt + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    if (doc.startsWith("<!", lt)) {
      const end = findTagEnd(doc, lt, doc.length);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (doc.startsWith("</", lt)) {
      const end = doc.indexOf(">", lt + 2);
      if (end < 0) break;
      const name = localName(doc.slice(lt + 2, end).trim());
      if (depth === 0) {
        if (OUTER_CLOSERS.has(name) || (parentKind === "dependency" && name === "dependency")) return false;
        return true;
      }
      depth--;
      i = end + 1;
      continue;
    }
    const end = findTagEnd(doc, lt, doc.length);
    if (end < 0) break;
    const raw = doc.slice(lt + 1, end);
    if (!raw.trimEnd().endsWith("/")) depth++;
    i = end + 1;
  }
  return false;
}

/** Detects `<` tag completion right inside `<dependencies>` or `<dependency>` of a Maven POM. */
function pomTagContextAt(state: EditorState, pos: number): PomTagContext | null {
  const line = state.doc.lineAt(pos);
  const match = TAG_PREFIX_RE.exec(line.text.slice(0, pos - line.from));
  if (!match) return null;
  const typed = match[1]!;
  // Editing an existing tag name mid-word (`<dep|endency>`, `<gro|upId>`) or before `/>` (`<groupId|/>`)
  // must never expand a full new element or conflict with linked tag renaming.
  const nextChar = state.sliceDoc(pos, pos + 1);
  if (nextChar && /[A-Za-z0-9_.:/-]/.test(nextChar)) return null;
  const lt = pos - typed.length - 1;
  const doc = state.doc.toString();
  const stack = openStackAt(doc, lt);
  if (!stack?.length) return null;
  if (isDependenciesPath(stack)) {
    if (nextChar === ">" && isExistingElementCloseAngle(doc, pos, "dependencies")) return null;
    return {
      kind: "dependencies",
      from: lt + 1,
      to: pos,
      typed,
      tags: [{ name: "dependency", snippet: DEPENDENCY_SNIPPET, typeText: "<groupId>, <artifactId>" }],
    };
  }
  const top = stack[stack.length - 1]!;
  if (top.name === "dependency" && isDependenciesPath(stack.slice(0, -1))) {
    if (nextChar === ">" && isExistingElementCloseAngle(doc, pos, "dependency")) return null;
    const existing = directDependencyChildren(doc, top.openEnd, lt);
    const tags = DEPENDENCY_CHILD_TAGS.filter((t) => !existing.has(t.name));
    if (!tags.length) return null;
    return { kind: "dependency", from: lt + 1, to: pos, typed, tags };
  }
  return null;
}

function matchesTagPrefix(tag: string, typed: string): boolean {
  return !typed || tag.toLowerCase().startsWith(typed.toLowerCase());
}

function pomTagCompletion(ctx: CompletionContext): CompletionResult | null {
  const tagCtx = pomTagContextAt(ctx.state, ctx.pos);
  if (!tagCtx) return null;
  const options: Completion[] = tagCtx.tags.map((spec, i) => ({
    label: spec.name,
    type: "property",
    ...(spec.typeText ? { typeText: spec.typeText } : {}),
    boost: Math.max(99 - i, -99),
    apply: (view, completion, from, to) => {
      const replaceFrom = from > 0 && view.state.sliceDoc(from - 1, from) === "<" ? from - 1 : from;
      const replaceTo = view.state.sliceDoc(to, to + 1) === ">" ? to + 1 : to;
      snippet(spec.snippet)(view, completion, replaceFrom, replaceTo);
    },
  }));
  // Omit `to` so CodeMirror's `validFor` update advances the replacement end as the user keeps
  // typing (`<` -> `<d` -> Enter) instead of freezing `to` at the initial `<` offset.
  return { from: tagCtx.from, validFor: TAG_VALID_FOR, options };
}

/**
 * Finds the `<dependency>` enclosing `pos` and its direct `<groupId>`, `<artifactId>`,
 * and `<version>` children (never descending into `<exclusions>`).
 */
function findEnclosingDependency(doc: string, pos: number): EnclosingDependency | null {
  const stack = openStackAt(doc, pos);
  if (!stack) return null;
  let depIndex = -1;
  for (let k = stack.length - 1; k >= 0; k--) {
    if (stack[k]!.name === "dependency") {
      depIndex = k;
      break;
    }
  }
  if (depIndex < 0) return null;
  const dep = stack[depIndex]!;
  let groupId: ChildElementSpan | null = null;
  let artifactId: ChildElementSpan | null = null;
  let version: ChildElementSpan | null = null;
  const open: XmlFrame[] = [];
  let i = dep.openEnd;
  while (i < doc.length) {
    const lt = doc.indexOf("<", i);
    if (lt < 0) break;
    if (doc.startsWith("<!--", lt)) {
      const end = doc.indexOf("-->", lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (doc.startsWith("<![CDATA[", lt)) {
      const end = doc.indexOf("]]>", lt + 9);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (doc.startsWith("<?", lt)) {
      const end = doc.indexOf("?>", lt + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    if (doc.startsWith("<!", lt)) {
      const end = findTagEnd(doc, lt, doc.length);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (doc.startsWith("</", lt)) {
      const end = doc.indexOf(">", lt + 2);
      if (end < 0) break;
      const name = localName(doc.slice(lt + 2, end).trim());
      if (name === "dependency" || name === "dependencies") {
        // An unclosed `<artifactId>lom|</dependency>` ends at `</dependency>`, never beyond it.
        if (!artifactId && open[0]?.name === "artifactId") {
          const a = open[0];
          artifactId = {
            tagStart: a.tagStart,
            innerFrom: a.openEnd,
            innerTo: lt,
            closeEnd: null,
            text: doc.slice(a.openEnd, lt),
          };
        }
        break;
      }
      for (let k = open.length - 1; k >= 0; k--) {
        if (open[k]!.name === name) {
          const closed = open[k]!;
          if (k === 0) {
            const span: ChildElementSpan = {
              tagStart: closed.tagStart,
              innerFrom: closed.openEnd,
              innerTo: lt,
              closeEnd: end + 1,
              text: doc.slice(closed.openEnd, lt),
            };
            if (name === "groupId" && !groupId) groupId = span;
            else if (name === "artifactId" && (!artifactId || (pos >= span.innerFrom && pos <= span.innerTo)))
              artifactId = span;
            else if (name === "version" && !version) version = span;
          }
          open.length = k;
          break;
        }
      }
      i = end + 1;
      continue;
    }
    const end = findTagEnd(doc, lt, doc.length);
    if (end < 0) break;
    const raw = doc.slice(lt + 1, end);
    const selfClosing = raw.trimEnd().endsWith("/");
    const nameMatch = /^([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(raw.trimStart());
    if (nameMatch) {
      const name = localName(nameMatch[1]!);
      if (selfClosing) {
        if (open.length === 0) {
          const span: ChildElementSpan = {
            tagStart: lt,
            innerFrom: lt,
            innerTo: end + 1,
            closeEnd: end + 1,
            text: "",
            selfClosing: true,
          };
          if (name === "groupId" && !groupId) groupId = span;
          else if (name === "version" && !version) version = span;
        }
      } else {
        open.push({ name, tagStart: lt, openEnd: end + 1 });
      }
    }
    i = end + 1;
  }
  // An unclosed `<artifactId>lom|` at EOF still gets `<groupId>` backfilled.
  if (!artifactId && open[0]?.name === "artifactId") {
    const a = open[0];
    artifactId = {
      tagStart: a.tagStart,
      innerFrom: a.openEnd,
      innerTo: doc.length,
      closeEnd: null,
      text: doc.slice(a.openEnd),
    };
  }
  return { groupId, artifactId, version };
}

function applyArtifactCompletion(
  view: EditorView,
  completion: Completion,
  from: number,
  to: number,
  option: PomCompletionOption,
) {
  const docText = view.state.doc.toString();
  const dep = findEnclosingDependency(docText, from);
  const edits: { from: number; to: number; insert: string }[] = [{ from, to, insert: option.label }];
  const artifact = dep?.artifactId ?? null;
  const br = view.state.lineBreak;
  let indent = "";
  let multiLine = false;
  if (artifact) {
    const line = view.state.doc.lineAt(artifact.tagStart);
    const prefix = line.text.slice(0, artifact.tagStart - line.from);
    if (/^[ \t]*$/.test(prefix)) {
      multiLine = true;
      indent = prefix;
    }
  }
  if (option.groupId) {
    if (dep?.groupId) {
      if (dep.groupId.selfClosing) {
        edits.push({
          from: dep.groupId.tagStart,
          to: dep.groupId.innerTo,
          insert: `<groupId>${option.groupId}</groupId>`,
        });
      } else if (dep.groupId.text.trim() === "") {
        edits.push({ from: dep.groupId.innerFrom, to: dep.groupId.innerTo, insert: option.groupId });
      }
    } else if (artifact) {
      edits.push({
        from: artifact.tagStart,
        to: artifact.tagStart,
        insert: multiLine
          ? `<groupId>${option.groupId}</groupId>${br}${indent}`
          : `<groupId>${option.groupId}</groupId>`,
      });
    }
  }
  if (!option.managed && option.version) {
    if (dep?.version) {
      if (dep.version.selfClosing) {
        edits.push({
          from: dep.version.tagStart,
          to: dep.version.innerTo,
          insert: `<version>${option.version}</version>`,
        });
      } else if (dep.version.text.trim() === "") {
        edits.push({ from: dep.version.innerFrom, to: dep.version.innerTo, insert: option.version });
      }
    } else if (artifact?.closeEnd != null) {
      edits.push({
        from: artifact.closeEnd,
        to: artifact.closeEnd,
        insert: multiLine
          ? `${br}${indent}<version>${option.version}</version>`
          : `<version>${option.version}</version>`,
      });
    }
  }
  edits.sort((a, b) => a.from - b.from || a.to - b.to);
  // Defensive non-overlap check so malformed XML can never throw from ChangeSet construction.
  const safe: ChangeSpec[] = [];
  let cursor = -1;
  for (const edit of edits) {
    if (edit.from < cursor) continue;
    safe.push(edit);
    cursor = edit.to;
  }
  const changes = view.state.changes(safe);
  const caret = changes.mapPos(to, 1);
  view.dispatch({
    changes,
    selection: EditorSelection.cursor(caret),
    annotations: pickedCompletion.of(completion),
    userEvent: "input.complete",
  });
}

function completionExtension(ctx: EditorDocContext, isPom: boolean): Extension {
  const completion = async (cm: CompletionContext): Promise<CompletionResult | null> => {
    if (isPom) {
      const tag = pomTagCompletion(cm);
      if (tag) return tag;
    }
    if (!isTauri() || (!cm.explicit && backgroundRequestsBlocked())) return null;
    const view = cm.view;
    if (!view) return null;
    const id = nextRequestId();
    const text = cm.state.doc;
    cm.addEventListener("abort", () => void commands.cancelRequest(id), { onDocChange: true });
    try {
      // The completion context is immutable; only use it while its document is current.
      await whenSynced(view);
      if (cm.aborted || view.state.doc !== text) return null;
      const found = await call(commands.mavenDependencyCompletion(ctx.doc, cm.pos, id));
      if (cm.aborted || view.state.doc !== text || !found?.options.length) return null;
      const isPomArtifact = isPom && found.kind === "artifactId";
      return {
        from: found.from,
        to: found.to,
        filter: false,
        // Kept in the backend's order (managed & installed first, newest versions first):
        // with no filtering, equal scores would sort the list by label.
        options: found.options.map((opt, i) => {
          const backfill = isPomArtifact && !!(opt.groupId || (!opt.managed && opt.version));
          const typeText = isPomArtifact && opt.detail === opt.groupId && opt.version ? opt.version : undefined;
          return {
            label: opt.label,
            type: "constant",
            detail: opt.detail ?? undefined,
            ...(typeText ? { typeText } : {}),
            apply: backfill
              ? (v: EditorView, c: Completion, f: number, t: number) => applyArtifactCompletion(v, c, f, t, opt)
              : opt.label,
            boost: Math.max(99 - i, -99),
          };
        }),
      };
    } catch {
      return null;
    }
  };
  const embeddedAt = isPom
    ? (state: EditorState, pos: number) => {
        const tagCtx = pomTagContextAt(state, pos);
        return !!tagCtx && tagCtx.tags.some((t) => matchesTagPrefix(t.name, tagCtx.typed));
      }
    : undefined;
  return EditorState.languageData.of(() => [
    embeddedAt
      ? { openideaCompletion: completion, openideaEmbeddedAt: embeddedAt }
      : { openideaCompletion: completion },
  ]);
}

export function pomCompletionExtension(ctx: EditorDocContext): Extension {
  if (ctx.virtual || ctx.readOnly) return [];
  if (/(^|\/)pom\.xml$/.test(ctx.path)) return completionExtension(ctx, true);
  if (!ctx.path.toLowerCase().endsWith(".toml")) return [];
  return gatedGradleCatalogExtension(ctx.path, () => completionExtension(ctx, false));
}
