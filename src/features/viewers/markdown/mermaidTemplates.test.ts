import { describe, expect, it } from "vitest";
import {
  MERMAID_TEMPLATES,
  MERMAID_TEMPLATE_GROUPS,
  QUICK_START_TEMPLATE_IDS,
  consumeMermaidAutoEdit,
  filterMermaidTemplates,
  markMermaidAutoEdit,
} from "./mermaidTemplates";
import {
  detectMermaidDiagramKind,
  parseFallbackItems,
  parseFlowchart,
  parseStructuredDiagram,
} from "./mermaidVisualModel";

describe("mermaidTemplates catalog", () => {
  it("defines 14 unique curated templates matching their visual editor modes and parsers", () => {
    expect(MERMAID_TEMPLATES).toHaveLength(14);
    const ids = new Set(MERMAID_TEMPLATES.map((t) => t.id));
    expect(ids.size).toBe(MERMAID_TEMPLATES.length);

    const validGroups = new Set(MERMAID_TEMPLATE_GROUPS.map((g) => g.id));
    for (const tpl of MERMAID_TEMPLATES) {
      expect(validGroups.has(tpl.group)).toBe(true);
      expect(tpl.source.trim().length).toBeGreaterThan(10);

      const kind = detectMermaidDiagramKind(tpl.source);
      if (tpl.badge === "Visual") {
        expect(kind.mode).toBe("flowchart");
        const flow = parseFlowchart(tpl.source);
        expect(flow).not.toBeNull();
        expect(flow!.nodes.length).toBeGreaterThanOrEqual(3);
        expect(flow!.edges.length).toBeGreaterThanOrEqual(2);
      } else if (tpl.badge === "Structured") {
        expect(kind.mode).toBe("structured");
        expect(parseStructuredDiagram(tpl.source).length).toBeGreaterThanOrEqual(1);
      } else {
        expect(kind.mode).toBe("fallback");
        if (kind.supportsItemLabels) {
          expect(parseFallbackItems(tpl.source).length).toBeGreaterThanOrEqual(2);
        }
      }
    }

    // Every quick-start ID exists in the catalog
    for (const id of QUICK_START_TEMPLATE_IDS) {
      expect(ids.has(id)).toBe(true);
    }
  });

  it("filters templates by title, detail, id, and keywords case-insensitively", () => {
    expect(filterMermaidTemplates("")).toHaveLength(14);
    expect(filterMermaidTemplates("ERD").map((t) => t.id)).toEqual(["er"]);
    expect(filterMermaidTemplates("fsm").map((t) => t.id)).toEqual(["state"]);
    expect(filterMermaidTemplates("subgraph").map((t) => t.id)).toEqual(["service-architecture"]);
    expect(filterMermaidTemplates("gantt").map((t) => t.id)).toEqual(["gantt"]);
    expect(filterMermaidTemplates("does-not-exist")).toEqual([]);
  });

  it("consumes pending auto-edit source markers at most once", () => {
    const src = "flowchart LR\n  A --> B";
    expect(consumeMermaidAutoEdit(src)).toBe(false);
    markMermaidAutoEdit(`  ${src}  \n`);
    expect(consumeMermaidAutoEdit(src)).toBe(true);
    expect(consumeMermaidAutoEdit(src)).toBe(false);
  });
});
