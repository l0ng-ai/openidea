/** IDEA's "Outdated table of contents": a generated table that no longer lists the file's headings, and its update. */
import type { Extension } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { MARKDOWN_OUTDATED_TOC_INSPECTION, MARKDOWN_OUTDATED_TOC_PRODUCER } from "@/platform/inspections";
import { markdownInspection } from "./inspection";

const HAS_MARKER = /^<!-- TOC -->[ \t]*$/m;

export const outdatedTableInspection = (context: EditorDocContext): Extension =>
  markdownInspection(context, {
    inspection: MARKDOWN_OUTDATED_TOC_INSPECTION,
    producer: MARKDOWN_OUTDATED_TOC_PRODUCER,
    message: () => tx`The table of contents does not match the headings of the file`,
    fix: { id: "markdown.updateTableOfContents", label: () => tx`Update Table of Contents` },
    applies: (text) => HAS_MARKER.test(text),
    load: async () => {
      const { outdatedTables } = await import("./tableOfContents");
      // The warning is on the first marker; the update is offered in all of the table.
      return (doc) =>
        outdatedTables(doc).map(({ start, end, from, to, insert }) => {
          const marker = doc.line(start + 1);
          return { from: marker.from, to: marker.to, reach: doc.line(end + 1).to, changes: { from, to, insert } };
        });
    },
  });
