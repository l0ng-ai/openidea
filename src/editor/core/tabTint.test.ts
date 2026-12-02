import { describe, expect, it } from "vitest";
import type { EditorKindContribution } from "@/workbench/contributions";
import { tabTint } from "./controller";

/** `kinds` as the editor reads it: only the registered contributions matter here. */
const kindsOf = (...contributions: EditorKindContribution[]) => new Map(contributions.map((c) => [c.kind, c]));

describe("tabTint", () => {
  it("returns no tint for a kind that does not supply one", () => {
    // A file tab is tinted through `setFileDecorations` and its path; nothing kind-level.
    const kinds = kindsOf({ kind: "plain", title: (i) => i.key, component: () => null });
    expect(tabTint({ kind: "plain", key: "k" }, kinds)).toBeUndefined();
    expect(tabTint({ kind: "unregistered", key: "k" }, kinds)).toBeUndefined();
  });

  it("asks the kind for a tint, and reads it from the input", () => {
    // A table's tab carries its data source's colour, which lives in the input's data.
    const kinds = kindsOf({
      kind: "table-probe",
      title: (i) => i.key,
      component: () => null,
      tabTint: (i) => `var(--db-color-${(i.data as { color: string }).color})`,
    });
    const input = { kind: "table-probe", key: "k", data: { color: "red" } };
    expect(tabTint(input, kinds)).toBe("var(--db-color-red)");
  });

  it("re-reads the tint on every call, so a changed colour reaches the tab", () => {
    // The colour is not part of the tab state, so nothing else would re-render the row.
    let color = "red";
    const kinds = kindsOf({
      kind: "table-probe",
      title: (i) => i.key,
      component: () => null,
      tabTint: () => `var(--db-color-${color})`,
    });
    const input = { kind: "table-probe", key: "k" };
    expect(tabTint(input, kinds)).toBe("var(--db-color-red)");
    color = "blue";
    expect(tabTint(input, kinds)).toBe("var(--db-color-blue)");
  });

  it("survives a kind whose tabTint throws", () => {
    // A broken contribution must not take the tab row down with it.
    const kinds = kindsOf({
      kind: "throwing",
      title: (i) => i.key,
      component: () => null,
      tabTint: () => {
        throw new Error("boom");
      },
    });
    expect(tabTint({ kind: "throwing", key: "k" }, kinds)).toBeUndefined();
  });
});
