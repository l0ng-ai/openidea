/**
 * JetBrains' "Empty tag" inspection (`CheckEmptyScriptTag`): an HTML element that takes a
 * closing tag but is written self-closing, such as `<div/>`, `<script src="a.js"/>` or
 * `<iframe/>`. Browsers ignore the slash and put what follows inside the element. The
 * check reads only the HTML syntax tree; Alt+Enter offers "Expand tag", which rewrites
 * `<div/>` as `<div></div>`. Void elements, custom elements, namespaced names, content
 * inside SVG or MathML and elements that have their closing tag are left alone.
 */
import { htmlLanguage } from "@codemirror/lang-html";
import type { Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { offsetsToRange, quickFixProviders, type ContributedIntention, type EditorDocContext } from "@/editor/api";
import { expandTagChange, type TagExpansion } from "@/editor/core/cm/emptyTag";
import { holdFileDiagnostics, inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import {
  applyProfile,
  enabledByDefault,
  HTML_EMPTY_SELF_CLOSING_TAG_INSPECTION,
  HTML_EMPTY_SELF_CLOSING_TAG_PRODUCER,
  inspectionProfile,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic } from "@/platform/ipc";

const DEBOUNCE_MS = 300;
/** Larger documents are not scanned after each edit. */
const MAX_LENGTH = 200_000;
const HTML_SOURCE = "HTML";

/** HTML elements with no closing tag (JetBrains' `BasicHtmlUtil.EMPTY_TAGS_MAP`). */
const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "basefont",
  "br",
  "col",
  "embed",
  "frame",
  "hr",
  "img",
  "input",
  "isindex",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

/** Roots of foreign content, where a self-closing tag is valid. */
const FOREIGN_ROOTS = new Set(["svg", "math"]);

export interface EmptySelfClosingTagFinding {
  /** The start tag `<div/>`: the warning covers this range. */
  from: number;
  to: number;
  /** The lower-cased tag name. */
  name: string;
  /** The fix: the replacement of the tag's `/>` with `></name>`, keeping attributes. */
  fix: TagExpansion;
}

/** The name of a tag-like node's direct `TagName` child. */
function tagNameOf(tag: SyntaxNode, doc: Text): string | null {
  const name = tag.getChild("TagName");
  return name ? doc.sliceString(name.from, name.to) : null;
}

/** Whether `node` sits inside an `svg` or `math` element. */
function insideForeignContent(node: SyntaxNode, doc: Text): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name !== "Element") continue;
    const tag = parent.firstChild;
    if (!tag || (tag.name !== "OpenTag" && tag.name !== "SelfClosingTag")) continue;
    const name = tagNameOf(tag, doc)?.toLowerCase();
    if (name && FOREIGN_ROOTS.has(name)) return true;
  }
  return false;
}

/** Whether `element` has a closing tag of its own, as in `<div/>text</div>`. */
function hasCloseTag(element: SyntaxNode): boolean {
  for (let child = element.firstChild; child; child = child.nextSibling) {
    if (child.name === "CloseTag") return true;
  }
  return false;
}

function inspectElement(element: SyntaxNode, doc: Text): EmptySelfClosingTagFinding | null {
  const tag = element.firstChild;
  // A non-void HTML element is parsed as an OpenTag whose EndTag is `/>`; void and
  // foreign content use SelfClosingTag, so this skips them without relying on names.
  if (!tag || tag.name !== "OpenTag") return null;
  const rawName = tagNameOf(tag, doc);
  if (!rawName) return null;
  const name = rawName.toLowerCase();
  if (VOID_ELEMENTS.has(name) || FOREIGN_ROOTS.has(name)) return null;
  // Custom elements and namespaced names have their own rules for a closing tag.
  if (name.includes("-") || name.includes(":")) return null;
  const end = tag.lastChild;
  if (!end || end.name !== "EndTag" || doc.sliceString(end.from, end.to) !== "/>") return null;
  if (insideForeignContent(element, doc)) return null;
  // Expanding an element that already has a closing tag would change what it contains.
  if (hasCloseTag(element)) return null;
  const fix = expandTagChange(doc, element, "html");
  if (!fix) return null;
  return { from: tag.from, to: tag.to, name, fix };
}

/** Non-void HTML elements written self-closing in `doc`, in source order. */
export function emptySelfClosingTagFindings(doc: Text): EmptySelfClosingTagFinding[] {
  const tree = htmlLanguage.parser.parse(doc.toString());
  const findings: EmptySelfClosingTagFinding[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name !== "Element") return;
      const finding = inspectElement(ref.node, doc);
      if (finding) findings.push(finding);
    },
  });
  return findings.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[HTML_EMPTY_SELF_CLOSING_TAG_INSPECTION]?.enabled ?? enabledByDefault(HTML_EMPTY_SELF_CLOSING_TAG_INSPECTION);

interface LatestFindings {
  doc: Text;
  findings: EmptySelfClosingTagFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();

/** Reports non-void HTML elements written self-closing and offers Expand tag as a quick fix. */
export function htmlEmptySelfClosingTagExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "html" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    const release = holdFileDiagnostics(ctx.path, HTML_EMPTY_SELF_CLOSING_TAG_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      setFileDiagnostics(ctx.path, HTML_EMPTY_SELF_CLOSING_TAG_PRODUCER, []);
    };

    const run = () => {
      if (destroyed) return;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile) || doc.length > MAX_LENGTH) {
        clear();
        return;
      }
      const findings = emptySelfClosingTagFindings(doc);
      if (!findings.length) {
        clear();
        return;
      }
      const diagnostics: Diagnostic[] = findings.map((finding) => ({
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "warning",
        message: tx`Empty tag doesn't work in some browsers`,
        source: HTML_SOURCE,
        code: HTML_EMPTY_SELF_CLOSING_TAG_INSPECTION,
      }));
      latestFindings.set(view, { doc, findings });
      setFileDiagnostics(ctx.path, HTML_EMPTY_SELF_CLOSING_TAG_PRODUCER, [
        ...applyProfile(profile, HTML_EMPTY_SELF_CLOSING_TAG_PRODUCER, diagnostics),
      ]);
    };

    const schedule = (delay = DEBOUNCE_MS) => {
      clearTimeout(timer);
      latestFindings.delete(view);
      timer = setTimeout(run, delay);
    };

    const offProfile = subscribeInspectionProfile(() => schedule(0));
    run();

    return {
      update: (update) => {
        if (update.docChanged) schedule();
      },
      destroy: () => {
        destroyed = true;
        clearTimeout(timer);
        offProfile();
        latestFindings.delete(view);
        release();
      },
    };
  });

  const reports = (doc: Text, pos: number) =>
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === HTML_EMPTY_SELF_CLOSING_TAG_INSPECTION);

  // Alt+Enter already lists the editor's own "Expand tag" action (emptyTag.ts);
  // quickFixProviders adds the same fix to hover, Apply Quick Fix and Problems without a
  // second row in the intentions popup.
  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    if (view.state.readOnly) return [];
    const current = latestFindings.get(view);
    if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
    const { doc } = current;
    const out: ContributedIntention[] = [];
    for (const finding of current.findings) {
      if (from > finding.to || to < finding.from) continue;
      if (!reports(doc, finding.from)) continue;
      out.push({
        id: `html.emptySelfClosingTag:${finding.from}:${finding.to}`,
        label: tx`Expand tag`,
        quickFix: true,
        run: () => {
          // The document or profile may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          if (!isOn(inspectionProfile())) return;
          const still = emptySelfClosingTagFindings(view.state.doc).find(
            (f) =>
              f.from === finding.from &&
              f.to === finding.to &&
              f.name === finding.name &&
              f.fix.from === finding.fix.from &&
              f.fix.to === finding.fix.to &&
              f.fix.insert === finding.fix.insert,
          );
          if (!still || !reports(view.state.doc, still.from)) return;
          view.dispatch({ changes: still.fix, userEvent: "input" });
        },
      });
    }
    return out;
  };

  return [plugin, quickFixProviders.of((view, from, to) => fixes(view, from, to))];
}
