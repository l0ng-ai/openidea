/**
 * IDEA's "Empty element content" inspection (`CheckTagEmptyBody`): an XML element whose
 * opening tag is immediately followed by its closing tag, such as `<a></a>`. A comment,
 * whitespace, text or child element between the tags counts as content. Alt+Enter's
 * "Collapse empty tag" turns it into `<a/>`, or `<a b=1 />` after an unquoted attribute
 * value. Only XML files are checked: XAML (.axaml) and UXML files are not.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import {
  collapseEmptyTag,
  collapseEmptyTagChange,
  offsetsToRange,
  quickFixProviders,
  rawEmptyElements,
  type ContributedIntention,
  type EditorDocContext,
  type EmptyTagCollapse,
} from "@/editor/api";
import { holdFileDiagnostics, inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import {
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
  XML_EMPTY_TAG_BODY_INSPECTION,
  XML_EMPTY_TAG_BODY_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic } from "@/platform/ipc";

/** Larger documents are not scanned after each edit. */
const MAX_LENGTH = 200_000;
const DEBOUNCE_MS = 300;
const SOURCE = "XML";

export interface EmptyTagBodyFinding {
  from: number;
  to: number;
  fix: EmptyTagCollapse;
}

/** Empty XML elements in `state`, in source order. */
export function xmlEmptyTagBodyFindings(state: EditorState): EmptyTagBodyFinding[] {
  if (state.doc.length > MAX_LENGTH) return [];
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const byStart = new Map<number, EmptyTagBodyFinding>();
  tree.iterate({
    enter(ref) {
      if (ref.name !== "Element") return;
      const element = ref.node;
      const open = element.firstChild;
      const close = element.lastChild;
      if (!open || !close || open.name !== "OpenTag" || close.name !== "CloseTag") return;
      const next = open.nextSibling;
      if (!next || next.name !== "CloseTag" || next.from !== close.from || next.to !== close.to) return;
      const fix = collapseEmptyTag(state, element, "xml");
      if (fix) byStart.set(element.from, { from: element.from, to: element.to, fix });
    },
  });
  // Lezer's XML grammar requires quoted attribute values and loses tags with an unquoted
  // one; read those from the raw text too, as IDEA's XML parser accepts them.
  for (const raw of rawEmptyElements(state.doc.toString())) {
    if (byStart.has(raw.from)) continue;
    byStart.set(raw.from, {
      from: raw.from,
      to: raw.to,
      fix: collapseEmptyTagChange(state, raw.from, raw.endFrom, raw.to, "xml"),
    });
  }
  return [...byStart.values()].sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[XML_EMPTY_TAG_BODY_INSPECTION]?.enabled ?? enabledByDefault(XML_EMPTY_TAG_BODY_INSPECTION);

interface LatestFindings {
  doc: Text;
  findings: EmptyTagBodyFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();

/** Reports empty XML elements as local diagnostics, with Collapse empty tag as quick fix. */
export function xmlEmptyTagBodyExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "xml" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    const release = holdFileDiagnostics(ctx.path, XML_EMPTY_TAG_BODY_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      setFileDiagnostics(ctx.path, XML_EMPTY_TAG_BODY_PRODUCER, []);
    };

    const run = () => {
      if (destroyed) return;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile) || doc.length > MAX_LENGTH) {
        clear();
        return;
      }
      const findings = xmlEmptyTagBodyFindings(view.state);
      if (!findings.length) {
        clear();
        return;
      }
      const diagnostics: Diagnostic[] = findings.map((finding) => ({
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "warning",
        message: tx`XML tag has empty body`,
        source: SOURCE,
        code: XML_EMPTY_TAG_BODY_INSPECTION,
      }));
      latestFindings.set(view, { doc, findings });
      setFileDiagnostics(ctx.path, XML_EMPTY_TAG_BODY_PRODUCER, [
        ...applyProfile(profile, XML_EMPTY_TAG_BODY_PRODUCER, diagnostics),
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
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === XML_EMPTY_TAG_BODY_INSPECTION);

  // Alt+Enter already lists the editor's own "Collapse empty tag" action (emptyTag.ts);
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
        id: `xml.emptyTagBody:${finding.from}:${finding.to}`,
        label: tx`Collapse empty tag`,
        quickFix: true,
        run: () => {
          // The document or profile may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          if (!isOn(inspectionProfile())) return;
          const still = xmlEmptyTagBodyFindings(view.state).find(
            (f) =>
              f.from === finding.from &&
              f.to === finding.to &&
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
