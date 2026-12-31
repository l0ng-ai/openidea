/**
 * IDEA's Export in the Inspection Results: the problems as a self-contained HTML page, grouped as in the tool window,
 * or as XML with the elements of IDEA's inspection reports. Excluded problems are left out.
 */
import { currentRange, resultAt } from "@/editor/resultPositions";
import { save } from "@/platform/dialog";
import { writeDesktopText } from "@/platform/desktopFiles";
import { tx } from "@/platform/i18n";
import type { Diagnostic } from "@/platform/ipc";
import { relativePath, useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import {
  canExportInspection,
  groupInspection,
  kindOf,
  problemId,
  useInspection,
  type InspectedFileResult,
  type InspectionProblem,
} from "./inspect";
import { useInspectionOptions } from "./inspectionOptions";
import { buildInspectionNodes, runSummary, SEVERITY_LABEL, type Node } from "./InspectionView";

export type InspectionExportFormat = "html" | "xml";

/** What an export is made of, taken before the save dialog opens. */
export interface InspectionReport {
  root: string;
  /** What the run covered: a stopped or partly failed one must not pass for a complete one. */
  summary: string;
  groups: readonly Node[];
}

/** `files` without the excluded problems. */
export function withoutExcluded(
  files: Iterable<InspectedFileResult>,
  excluded: ReadonlySet<string>,
): InspectedFileResult[] {
  return [...files].map((file) => ({
    ...file,
    diagnostics: file.diagnostics.filter(
      (d) => !excluded.has(problemId({ path: file.path, relPath: file.relPath, d })),
    ),
  }));
}

// XML 1.0 can't hold most control characters even escaped; a message may quote them from the code.
// eslint-disable-next-line no-control-regex
const INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

/** Text of an element or of a quoted attribute, in HTML and XML. */
const escapeText = (text: string) =>
  text.replace(INVALID, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** IDEA's name of a severity. */
function xmlSeverity(severity: Diagnostic["severity"]): string {
  if (severity === "info") return "WEAK WARNING";
  return severity === "hint" ? "INFORMATION" : severity.toUpperCase();
}

function problemsIn(nodes: readonly Node[]): InspectionProblem[] {
  return nodes.flatMap((n) => (n.kind === "problem" ? [n.p] : problemsIn(n.children)));
}

/** IDEA's URL of a file: relative to the project where it is in it. */
function fileUrl(root: string, path: string): string {
  const relative = relativePath(root, path);
  return relative === path ? `file://${path}` : `file://$PROJECT_DIR$/${relative}`;
}

/** One `<problem>` each; the line counts from 1 and `offset`, the column, from 0, as IDEA writes them. */
export function inspectionXml({ root, summary, groups }: InspectionReport): string {
  // A comment can't hold two hyphens in a row.
  const comment = escapeText(summary).replace(/-(?=-|$)/g, "- ");
  const out = ['<?xml version="1.0" encoding="UTF-8"?>', `<!-- ${comment} -->`, "<problems>"];
  for (const { path, d } of problemsIn(groups)) {
    const { line, col, endCol } = currentRange(resultAt(d.range));
    out.push(
      "  <problem>",
      `    <file>${escapeText(fileUrl(root, path))}</file>`,
      `    <line>${line + 1}</line>`,
      `    <problem_class severity="${xmlSeverity(d.severity)}">${escapeText(kindOf(d))}</problem_class>`,
      `    <description>${escapeText(d.message)}</description>`,
      `    <offset>${col}</offset>`,
      // A problem over several lines has no length on its first one.
      ...(endCol > col ? [`    <length>${endCol - col}</length>`] : []),
      "  </problem>",
    );
  }
  out.push("</problems>", "");
  return out.join("\n");
}

const HTML_SEVERITY: Record<Diagnostic["severity"], string> = {
  error: "Error",
  warning: "Warning",
  info: "Weak warning",
  hint: "Hint",
};

const STYLE = `
:root { color-scheme: light dark; --muted: #6a737d; --error: #cf222e; --warning: #9a6700; }
@media (prefers-color-scheme: dark) { :root { --muted: #8c9199; --error: #f75464; --warning: #c9a23f; } }
body { margin: 24px; font: 13px/1.5 -apple-system, "Segoe UI", sans-serif; }
h1 { font-size: 18px; margin: 0 0 4px; }
.summary { margin: 0 0 16px; }
.summary, .count, .at { color: var(--muted); }
ul { list-style: none; margin: 0; padding-left: 20px; }
body > ul { padding-left: 0; }
.name { font-weight: 600; }
.error { color: var(--error); }
.warning { color: var(--warning); }
.message { white-space: pre-wrap; overflow-wrap: anywhere; }
`;

const problemCount = (n: number) => `${n} problem${n === 1 ? "" : "s"}`;

function htmlNode(node: Node, root: string): string {
  if (node.kind === "problem") {
    const { d } = node.p;
    const { line, col } = currentRange(resultAt(d.range));
    return `<li><span class="at">${line + 1}:${col + 1}</span> <span class="${d.severity}">${HTML_SEVERITY[d.severity]}</span> <span class="message">${escapeText(d.message)}</span></li>`;
  }
  const name =
    node.kind === "file"
      ? `<span>${escapeText(relativePath(root, node.path))}</span>`
      : `<span class="name ${node.severity}">${escapeText(node.kind === "severity" ? SEVERITY_LABEL[node.severity] : node.name)}</span>`;
  const children = node.children.map((child) => htmlNode(child, root)).join("\n");
  return `<li><details open><summary>${name} <span class="count">${problemCount(node.count)}</span></summary>\n<ul>\n${children}\n</ul></details></li>`;
}

export function inspectionHtml({ root, summary, groups }: InspectionReport): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Inspection Results</title>
<style>${STYLE}</style>
</head>
<body>
<h1>Inspection Results</h1>
<p class="summary">${escapeText(summary)}</p>
<ul>
${groups.map((node) => htmlNode(node, root)).join("\n")}
</ul>
</body>
</html>
`;
}

/** Saves the results as they are now to a file picked in the save dialog. */
export async function exportInspection(format: InspectionExportFormat): Promise<void> {
  const state = useInspection.getState();
  if (!canExportInspection(state)) return;
  const report: InspectionReport = {
    root: useProject.getState().project?.root ?? "",
    summary: runSummary(state) ?? [state.scopeLabel, state.error].filter(Boolean).join(": "),
    groups: buildInspectionNodes(
      groupInspection(withoutExcluded(state.files.values(), state.excluded)),
      useInspectionOptions.getState().groupBySeverity,
    ),
  };
  const text = format === "html" ? inspectionHtml(report) : inspectionXml(report);
  const path = await save({
    title: tx("Export Inspection Results"),
    defaultPath: `${tx("Inspection Results")}.${format}`,
    filters: [{ name: format === "html" ? "HTML" : "XML", extensions: [format] }],
  });
  if (!path) return;
  try {
    await writeDesktopText(path, text);
  } catch (e) {
    notifications().notify({
      level: "error",
      title: tx("Cannot export the inspection results"),
      body: e instanceof Error ? e.message : String(e),
      key: "inspection.export",
    });
  }
}
