/**
 * JetBrains' "Missing required 'alt' attribute" accessibility inspection
 * (`HtmlRequiredAltAttribute`): an `area`, `img`, `applet` or `input[type=image]` element
 * with no `alt` attribute. The check reads only the HTML syntax tree; Alt+Enter inserts an
 * empty `alt` attribute before the tag end, reusing the tag's quote style.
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
  HTML_REQUIRED_ALT_ATTRIBUTE_INSPECTION,
  HTML_REQUIRED_ALT_ATTRIBUTE_PRODUCER,
  inspectionProfile,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic } from "@/platform/ipc";

const DEBOUNCE_MS = 300;
/** Larger documents are not scanned after each edit. */
const MAX_LENGTH = 200_000;
const HTML_SOURCE = "HTML";

/** Elements that require `alt` (input only when its type is image). */
const REQUIRED_ALT_ELEMENTS = new Set(["area", "img", "applet", "input"]);

export interface RequiredAltFinding {
  /** The tag name: the warning covers this range. */
  from: number;
  to: number;
  /** The whole start tag: a caret or selection overlapping it offers the quick fix. */
  tagFrom: number;
  tagTo: number;
  /** The insertion of the empty `alt` attribute just before `>` or `/>`. */
  fix: { from: number; to: number; insert: string };
}

interface ParsedAttribute {
  /** Lower-cased attribute name. */
  name: string;
  /** The value without quotes, or null for a boolean attribute or one without a value. */
  value: string | null;
  /** The quote around a quoted value, or null for an unquoted or valueless attribute. */
  quote: string | null;
}

/** Direct attributes of a start tag, including boolean attributes. */
function attributesOf(tag: SyntaxNode, doc: Text): ParsedAttribute[] {
  const out: ParsedAttribute[] = [];
  for (let child = tag.firstChild; child; child = child.nextSibling) {
    if (child.name === "AttributeName") {
      out.push({ name: doc.sliceString(child.from, child.to).toLowerCase(), value: null, quote: null });
      continue;
    }
    if (child.name !== "Attribute") continue;
    const nameNode = child.getChild("AttributeName");
    if (!nameNode) continue;
    const valueNode = child.getChild("AttributeValue") ?? child.getChild("UnquotedAttributeValue");
    let value: string | null = null;
    let quote: string | null = null;
    if (valueNode) {
      const raw = doc.sliceString(valueNode.from, valueNode.to);
      if (valueNode.name === "AttributeValue") {
        const first = raw[0];
        if ((first === '"' || first === "'") && raw.length >= 2 && raw.endsWith(first)) {
          quote = first;
          value = raw.slice(1, -1);
        } else value = raw;
      } else value = raw;
    }
    out.push({ name: doc.sliceString(nameNode.from, nameNode.to).toLowerCase(), value, quote });
  }
  return out;
}

/** The `>` or `/>` token that closes a complete start tag. */
function endTokenOf(tag: SyntaxNode): SyntaxNode | null {
  for (let child = tag.lastChild; child; child = child.prevSibling) {
    if ((child.name === "EndTag" || child.name === "SelfClosingEndTag") && child.to === tag.to) return child;
  }
  return null;
}

/** The quote style of the first quoted attribute, or double quotes when the tag has none. */
function quoteOf(attributes: readonly ParsedAttribute[]): string {
  return attributes.find((attribute) => attribute.quote)?.quote ?? '"';
}

function inspectTag(tag: SyntaxNode, doc: Text): RequiredAltFinding | null {
  const nameNode = tag.getChild("TagName");
  if (!nameNode) return null;
  const name = doc.sliceString(nameNode.from, nameNode.to).toLowerCase();
  if (name.includes("-") || !REQUIRED_ALT_ELEMENTS.has(name)) return null;
  const end = endTokenOf(tag);
  if (!end) return null;
  const attributes = attributesOf(tag, doc);
  if (attributes.some((attribute) => attribute.name === "alt")) return null;
  if (name === "input") {
    const type = attributes.find((attribute) => attribute.name === "type");
    if (!type?.value || type.value.toLowerCase() !== "image") return null;
  }

  const quote = quoteOf(attributes);
  const attribute = `alt=${quote}${quote}`;
  // Insert before `>` or `/>`; reuse existing horizontal whitespace rather than adding a
  // second space, and keep every existing attribute and whitespace character untouched.
  const before = end.from > 0 ? doc.sliceString(end.from - 1, end.from) : "";
  const insert = before === " " || before === "\t" ? attribute : ` ${attribute}`;
  return {
    from: nameNode.from,
    to: nameNode.to,
    tagFrom: tag.from,
    tagTo: tag.to,
    fix: { from: end.from, to: end.from, insert },
  };
}

/** Required `alt` attributes missing in `doc`, in source order. */
export function requiredAltAttributeFindings(doc: Text): RequiredAltFinding[] {
  const tree = htmlLanguage.parser.parse(doc.toString());
  const findings: RequiredAltFinding[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name !== "OpenTag" && ref.name !== "SelfClosingTag") return;
      const finding = inspectTag(ref.node, doc);
      if (finding) findings.push(finding);
    },
  });
  // The warning covers the tag name; the quick fix reaches the whole start tag.
  return findings.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[HTML_REQUIRED_ALT_ATTRIBUTE_INSPECTION]?.enabled ?? enabledByDefault(HTML_REQUIRED_ALT_ATTRIBUTE_INSPECTION);

interface LatestFindings {
  doc: Text;
  findings: RequiredAltFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();

/** Reports HTML elements without a required `alt` attribute and inserts one from `Alt+Enter`. */
export function htmlRequiredAltAttributeExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "html" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    const release = holdFileDiagnostics(ctx.path, HTML_REQUIRED_ALT_ATTRIBUTE_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      setFileDiagnostics(ctx.path, HTML_REQUIRED_ALT_ATTRIBUTE_PRODUCER, []);
    };

    const run = () => {
      if (destroyed) return;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile) || doc.length > MAX_LENGTH) {
        clear();
        return;
      }
      const findings = requiredAltAttributeFindings(doc);
      if (!findings.length) {
        clear();
        return;
      }
      const diagnostics: Diagnostic[] = findings.map((finding) => ({
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "warning",
        message: tx`Missing required 'alt' attribute`,
        source: HTML_SOURCE,
        code: HTML_REQUIRED_ALT_ATTRIBUTE_INSPECTION,
      }));
      latestFindings.set(view, { doc, findings });
      setFileDiagnostics(ctx.path, HTML_REQUIRED_ALT_ATTRIBUTE_PRODUCER, [
        ...applyProfile(profile, HTML_REQUIRED_ALT_ATTRIBUTE_PRODUCER, diagnostics),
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
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === HTML_REQUIRED_ALT_ATTRIBUTE_INSPECTION);

  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    if (view.state.readOnly) return [];
    const current = latestFindings.get(view);
    if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
    const { doc } = current;
    const out: ContributedIntention[] = [];
    for (const finding of current.findings) {
      if (from > finding.tagTo || to < finding.tagFrom) continue;
      if (!reports(doc, finding.from)) continue;
      out.push({
        id: `html.requiredAltAttribute:${finding.from}:${finding.to}`,
        label: tx`Insert required attribute 'alt'`,
        quickFix: true,
        run: () => {
          // The document or profile may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          if (!isOn(inspectionProfile())) return;
          const still = requiredAltAttributeFindings(view.state.doc).find(
            (f) =>
              f.from === finding.from &&
              f.to === finding.to &&
              f.tagFrom === finding.tagFrom &&
              f.tagTo === finding.tagTo &&
              f.fix.from === finding.fix.from &&
              f.fix.insert === finding.fix.insert,
          );
          if (!still || !reports(view.state.doc, still.from)) return;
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
