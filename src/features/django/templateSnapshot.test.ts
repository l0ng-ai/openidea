import { EditorState } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { parser as djangoTemplateParser } from "@/editor/core/cm/django/parser";
import { templateText, templateTree } from "./templateSnapshot";

const docOf = (text: string) => EditorState.create({ doc: text }).doc;

describe("template snapshot", () => {
  it("returns the document text", () => {
    const doc = docOf('{% extends "base.html" %}\n{% block content %}{% endblock %}');
    expect(templateText(doc)).toBe('{% extends "base.html" %}\n{% block content %}{% endblock %}');
  });

  it("returns the same tree for one snapshot and a fresh tree for a new doc", () => {
    const first = docOf('{% include "a.html" %}');
    const second = docOf('{% include "a.html" %}');
    const tree = templateTree(first);
    expect(templateTree(first)).toBe(tree);
    expect(templateTree(second)).not.toBe(tree);
    expect(templateTree(first)).toBe(tree);
  });

  it("parses once across repeated calls for one snapshot", () => {
    const text = "{% if a == b %}{% endif %}";
    const doc = docOf(text);
    const parse = vi.spyOn(djangoTemplateParser, "parse");
    try {
      const tree = templateTree(doc);
      expect(templateTree(doc)).toBe(tree);
      expect(templateText(doc)).toBe(text);
      expect(parse).toHaveBeenCalledTimes(1);
      expect(parse).toHaveBeenCalledWith(text);
    } finally {
      parse.mockRestore();
    }
  });
});
