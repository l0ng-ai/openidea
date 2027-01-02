/**
 * JetBrains HTML Tools' "Missing required 'title' element" accessibility inspection
 * (`HtmlRequiredTitleElement`): a `<head>` element that has no direct `<title>` child.
 * The check reads only the HTML syntax tree; Alt+Enter inserts `<title></title>` before
 * `</head>`, or expands a self-closing `<head/>` to `<head><title></title></head>`.
 */
import { htmlLanguage } from "@codemirror/lang-html";
import { indentUnit } from "@codemirror/language";
import type { Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import {
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { holdFileDiagnostics, inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import {
  applyProfile,
  enabledByDefault,
  HTML_REQUIRED_TITLE_ELEMENT_INSPECTION,
  HTML_REQUIRED_TITLE_ELEMENT_PRODUCER,
  inspectionProfile,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic } from "@/platform/ipc";

const DEBOUNCE_MS = 300;
/** Larger documents are not scanned after each edit. */
const MAX_LENGTH = 200_000;
const HTML_SOURCE = "HTML";

export interface RequiredTitleFinding {
  /** The `<head>` tag name: the warning covers this range. */
  from: number;
  to: number;
  /** The whole head element: a caret or selection overlapping it offers the quick fix. */
  elementFrom: number;
  elementTo: number;
  /**
   * The quick fix: an insertion of `<title></title>` before `</head>`, or the expansion of a
   * self-closing `<head/>`. Null for a head with no closing tag to add the title to.
   */
  fix: { from: number; to: number; insert: string } | null;
}

/** The start tag node (`OpenTag` or `SelfClosingTag`) of an `Element`. */
function startTagOf(element: SyntaxNode): SyntaxNode | null {
  for (let child = element.firstChild; child; child = child.nextSibling) {
    if (child.name === "OpenTag" || child.name === "SelfClosingTag") return child;
  }
  return null;
}

/** Lower-cased tag name of a tag node, or null when it has none. */
function tagNameOf(tag: SyntaxNode, doc: Text): string | null {
  const name = tag.getChild("TagName");
  return name ? doc.sliceString(name.from, name.to).toLowerCase() : null;
}

/** The `</tag>` node that closes an `Element`, when the tree has one. */
function closeTagOf(element: SyntaxNode): SyntaxNode | null {
  for (let child = element.firstChild; child; child = child.nextSibling) {
    if (child.name === "CloseTag") return child;
  }
  return null;
}

/** The `>` or `/>` token that closes a complete start tag. */
function endTokenOf(tag: SyntaxNode): SyntaxNode | null {
  for (let child = tag.lastChild; child; child = child.prevSibling) {
    if ((child.name === "EndTag" || child.name === "SelfClosingEndTag") && child.to === tag.to) return child;
  }
  return null;
}

/** Whether `element` has a direct `title` child (matched ignoring case). */
function hasDirectTitle(element: SyntaxNode, doc: Text): boolean {
  for (let child = element.firstChild; child; child = child.nextSibling) {
    if (child.name !== "Element") continue;
    const tag = startTagOf(child);
    if (tag && tagNameOf(tag, doc) === "title") return true;
  }
  return false;
}

/** The edit adding `<title></title>` to `element`, or null for an unclosed `<head>`. */
function fixOf(
  element: SyntaxNode,
  tag: SyntaxNode,
  doc: Text,
  unit: string,
  lineBreak: string,
): RequiredTitleFinding["fix"] {
  const end = endTokenOf(tag);
  const selfClosing =
    tag.name === "SelfClosingTag" ||
    end?.name === "SelfClosingEndTag" ||
    (!!end && doc.sliceString(end.from, end.to) === "/>");
  if (end && selfClosing) {
    // In HTML the slash is ignored, so `<head/>` becomes `<head><title></title></head>`. A space
    // before `/>` goes, while the indentation of a `/>` alone on its line stays.
    const lineBefore = doc.sliceString(doc.lineAt(end.from).from, end.from);
    const spaces = lineBefore.trim() ? lineBefore.length - lineBefore.trimEnd().length : 0;
    return { from: end.from - spaces, to: end.to, insert: "><title></title></head>" };
  }
  const close = closeTagOf(element);
  if (!close) return null;
  const closeLine = doc.lineAt(close.from);
  const closeLineEnd = doc.lineAt(close.to);
  const before = doc.sliceString(closeLine.from, close.from);
  const after = doc.sliceString(close.to, closeLineEnd.to);
  // A closing tag on a line of its own gets the title on a new line above it, indented one step
  // deeper than the head's line; elsewhere the title goes inline right before `</head>`.
  const ownLine = closeLine.number === closeLineEnd.number && /^[ \t]*$/.test(before) && /^[ \t]*$/.test(after);
  if (!ownLine) return { from: close.from, to: close.from, insert: "<title></title>" };
  const headIndent = /^[ \t]*/.exec(doc.lineAt(element.from).text)![0];
  return {
    from: closeLine.from,
    to: closeLine.from,
    insert: `${headIndent}${unit}<title></title>${lineBreak}`,
  };
}

function inspectElement(element: SyntaxNode, doc: Text, unit: string, lineBreak: string): RequiredTitleFinding | null {
  const tag = startTagOf(element);
  if (!tag) return null;
  const tagName = tag.getChild("TagName");
  if (!tagName || tagNameOf(tag, doc) !== "head") return null;
  if (hasDirectTitle(element, doc)) return null;
  return {
    from: tagName.from,
    to: tagName.to,
    elementFrom: element.from,
    elementTo: element.to,
    fix: fixOf(element, tag, doc, unit, lineBreak),
  };
}

/** `head` elements without a direct `title` child in `doc`, in source order. */
export function requiredTitleFindings(doc: Text, unit = "  ", lineBreak = "\n"): RequiredTitleFinding[] {
  const tree = htmlLanguage.parser.parse(doc.toString());
  const findings: RequiredTitleFinding[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name !== "Element") return;
      const finding = inspectElement(ref.node, doc, unit, lineBreak);
      if (finding) findings.push(finding);
    },
  });
  // The warning covers the tag name; the quick fix reaches the whole head element.
  return findings.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[HTML_REQUIRED_TITLE_ELEMENT_INSPECTION]?.enabled ?? enabledByDefault(HTML_REQUIRED_TITLE_ELEMENT_INSPECTION);

interface LatestFindings {
  doc: Text;
  findings: RequiredTitleFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();

/** Reports HTML head elements without a required `title` child and adds one from Alt+Enter. */
export function htmlRequiredTitleElementExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "html" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    const release = holdFileDiagnostics(ctx.path, HTML_REQUIRED_TITLE_ELEMENT_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      setFileDiagnostics(ctx.path, HTML_REQUIRED_TITLE_ELEMENT_PRODUCER, []);
    };

    const run = () => {
      if (destroyed) return;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile) || doc.length > MAX_LENGTH) {
        clear();
        return;
      }
      const findings = requiredTitleFindings(doc, view.state.facet(indentUnit), view.state.lineBreak);
      if (!findings.length) {
        clear();
        return;
      }
      const diagnostics: Diagnostic[] = findings.map((finding) => ({
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "warning",
        message: tx`Missing required 'title' element`,
        source: HTML_SOURCE,
        code: HTML_REQUIRED_TITLE_ELEMENT_INSPECTION,
      }));
      latestFindings.set(view, { doc, findings });
      setFileDiagnostics(ctx.path, HTML_REQUIRED_TITLE_ELEMENT_PRODUCER, [
        ...applyProfile(profile, HTML_REQUIRED_TITLE_ELEMENT_PRODUCER, diagnostics),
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
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === HTML_REQUIRED_TITLE_ELEMENT_INSPECTION);

  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    if (view.state.readOnly) return [];
    const current = latestFindings.get(view);
    if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
    const { doc } = current;
    const out: ContributedIntention[] = [];
    for (const finding of current.findings) {
      const fix = finding.fix;
      if (!fix) continue;
      if (from > finding.elementTo || to < finding.elementFrom) continue;
      if (!reports(doc, finding.from)) continue;
      out.push({
        id: `html.requiredTitleElement:${finding.from}:${finding.to}`,
        label: tx`Add 'title'`,
        quickFix: true,
        run: () => {
          // The document or profile may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          if (!isOn(inspectionProfile())) return;
          const still = requiredTitleFindings(view.state.doc, view.state.facet(indentUnit), view.state.lineBreak).find(
            (f) =>
              f.from === finding.from &&
              f.to === finding.to &&
              f.elementFrom === finding.elementFrom &&
              f.elementTo === finding.elementTo &&
              f.fix?.from === fix.from &&
              f.fix?.to === fix.to &&
              f.fix?.insert === fix.insert,
          );
          if (!still?.fix || !reports(view.state.doc, still.from)) return;
          view.dispatch({ changes: still.fix, userEvent: "input" });
        },
      });
    }
    return out;
  };

  return [
    plugin,
    quickFixProviders.of((view, from, to) => fixes(view, from, to)),
    intentionProviders.of((view) => {
      const { head } = view.state.selection.main;
      return fixes(view, head, head);
    }),
  ];
}
