/**
 * JetBrains' "Redundant closing tag" inspection (`HtmlExtraClosingTag`): a closing tag
 * after an HTML void element, such as `</br>` after `<br>`, where the element never
 * takes one. The check reads only the HTML syntax tree; Alt+Enter removes the closing
 * tag and nothing around it.
 */
import { htmlLanguage } from "@codemirror/lang-html";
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
  HTML_EXTRA_CLOSING_TAG_INSPECTION,
  HTML_EXTRA_CLOSING_TAG_PRODUCER,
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

/** Roots of foreign content, where HTML void elements do not apply. */
const FOREIGN_ROOTS = new Set(["svg", "math"]);

export interface ExtraClosingTagFinding {
  /** The closing tag: the warning covers this range, and removing it fixes it. */
  from: number;
  to: number;
  /** The lower-cased closing tag name. */
  name: string;
}

/** The name of a tag-like node's direct `TagName` child. */
function tagNameOf(node: SyntaxNode, doc: Text): string | null {
  const name = node.getChild("TagName");
  return name ? doc.sliceString(name.from, name.to) : null;
}

/** A text node that holds nothing but HTML whitespace. */
function isWhitespaceText(node: SyntaxNode, doc: Text): boolean {
  return node.name === "Text" && /^[ \t\r\n]*$/.test(doc.sliceString(node.from, node.to));
}

function previousMeaningful(node: SyntaxNode, doc: Text): SyntaxNode | null {
  let sibling = node.prevSibling;
  while (sibling) {
    if (!isWhitespaceText(sibling, doc)) return sibling;
    sibling = sibling.prevSibling;
  }
  return null;
}

function lastMeaningful(node: SyntaxNode, doc: Text): SyntaxNode | null {
  let child = node.lastChild;
  while (child) {
    if (!isWhitespaceText(child, doc)) return child;
    child = child.prevSibling;
  }
  return null;
}

/** Whether `node` is the void element `name`, or an implicitly closed element ending in it. */
function endsWithVoidElement(node: SyntaxNode | null, doc: Text, name: string): boolean {
  if (!node || node.name !== "Element") return false;
  const first = node.firstChild;
  if (first?.name === "SelfClosingTag") return tagNameOf(first, doc)?.toLowerCase() === name;
  // An explicitly closed element cannot own a closing tag that follows it.
  if (node.lastChild?.name === "CloseTag") return false;
  return endsWithVoidElement(lastMeaningful(node, doc), doc, name);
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

/** Redundant closing tags of HTML void elements in `doc`, in source order. */
export function extraClosingTagFindings(doc: Text): ExtraClosingTagFinding[] {
  const tree = htmlLanguage.parser.parse(doc.toString());
  const findings: ExtraClosingTagFinding[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name !== "MismatchedCloseTag") return;
      const node = ref.node;
      // An unfinished closing tag (`</br` without `>`) is not a closing tag yet.
      if (node.lastChild?.name !== "EndTag") return;
      const rawName = tagNameOf(node, doc);
      if (!rawName) return;
      const name = rawName.toLowerCase();
      // Custom elements and namespaced names never match the set of void elements.
      if (!VOID_ELEMENTS.has(name)) return;
      if (insideForeignContent(node, doc)) return;
      // A stray closing tag with no void element right before it is not this inspection's.
      if (!endsWithVoidElement(previousMeaningful(node, doc), doc, name)) return;
      findings.push({ from: node.from, to: node.to, name });
    },
  });
  return findings.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[HTML_EXTRA_CLOSING_TAG_INSPECTION]?.enabled ?? enabledByDefault(HTML_EXTRA_CLOSING_TAG_INSPECTION);

interface LatestFindings {
  doc: Text;
  findings: ExtraClosingTagFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();

/** Reports redundant closing tags on HTML void elements and removes them from `Alt+Enter`. */
export function htmlExtraClosingTagExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "html" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    const release = holdFileDiagnostics(ctx.path, HTML_EXTRA_CLOSING_TAG_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      setFileDiagnostics(ctx.path, HTML_EXTRA_CLOSING_TAG_PRODUCER, []);
    };

    const run = () => {
      if (destroyed) return;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile) || doc.length > MAX_LENGTH) {
        clear();
        return;
      }
      const findings = extraClosingTagFindings(doc);
      if (!findings.length) {
        clear();
        return;
      }
      const diagnostics: Diagnostic[] = findings.map((finding) => ({
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "warning",
        message: tx`Closing tag is redundant`,
        source: HTML_SOURCE,
        code: HTML_EXTRA_CLOSING_TAG_INSPECTION,
      }));
      latestFindings.set(view, { doc, findings });
      setFileDiagnostics(ctx.path, HTML_EXTRA_CLOSING_TAG_PRODUCER, [
        ...applyProfile(profile, HTML_EXTRA_CLOSING_TAG_PRODUCER, diagnostics),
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
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === HTML_EXTRA_CLOSING_TAG_INSPECTION);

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
        id: `html.extraClosingTag:${finding.from}:${finding.to}`,
        label: tx`Remove extra closing tag`,
        quickFix: true,
        run: () => {
          // The document or profile may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          if (!isOn(inspectionProfile())) return;
          const still = extraClosingTagFindings(view.state.doc).find(
            (f) => f.from === finding.from && f.to === finding.to && f.name === finding.name,
          );
          if (!still || !reports(view.state.doc, still.from)) return;
          view.dispatch({ changes: { from: still.from, to: still.to }, userEvent: "input" });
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
