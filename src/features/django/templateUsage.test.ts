import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { templateTree } from "./templateSnapshot";
import {
  DJANGO_BUILTIN_FILTERS,
  DJANGO_BUILTIN_TAGS,
  parseTemplateUsage,
  type TemplateUsageEvent,
} from "./templateUsage";

const label = (event: TemplateUsageEvent) =>
  event.kind === "load" ? `load:${event.library}` : `${event.kind}:${event.name}`;

describe("parseTemplateUsage", () => {
  it("reads load tags, custom tag uses and filter uses in source order", () => {
    const text = `{% load shop_tags %}
{% load badge from myapp.templatetags.shop_tags %}
{% load other extra %}
{% my_tag %}
{{ value|my_filter:"x"|other_filter }}
{% url 'home' %}
{{ value|date:"Y" }}`;
    const { events } = parseTemplateUsage(text);
    const loads = events.flatMap((event) =>
      event.kind === "load" ? [{ tokens: event.tokens, library: event.library }] : [],
    );
    expect(loads).toEqual([
      { tokens: ["shop_tags"], library: null },
      { tokens: ["badge"], library: "myapp.templatetags.shop_tags" },
      { tokens: ["other", "extra"], library: null },
    ]);
    const uses = events.flatMap((event) => (event.kind === "load" ? [] : [`${event.kind}:${event.name}`]));
    expect(uses).toEqual(["tag:my_tag", "filter:my_filter", "filter:other_filter", "filter:date"]);
    for (const event of events) {
      if (event.kind === "load") continue;
      expect(text.slice(event.from, event.to)).toBe(event.name);
    }
  });

  it("ignores commented and verbatim content and reads filters inside block tags, not the blocks", () => {
    const text = `{# {{ x|commented_filter }} #}
{% comment %}{% my_tag %}{{ x|comment_filter }}{% endcomment %}
{% verbatim %}{% my_tag %}{{ x|verbatim_filter }}{% endverbatim %}
{% if x|if_filter %}
  {% my_tag %}
{% elif y|elif_filter %}
{% else %}
{% endif %}
{% for item in items|for_filter %}{% endfor %}
{% with total=value|with_filter %}{% endwith %}
{% load shop_tags %}
{% my_tag %}`;
    const { events } = parseTemplateUsage(text);
    expect(events.filter((event) => event.kind === "load")).toHaveLength(1);
    expect(events.map(label)).toEqual([
      "filter:if_filter",
      "tag:my_tag",
      "filter:elif_filter",
      "filter:for_filter",
      "filter:with_filter",
      "load:null",
      "tag:my_tag",
    ]);
    for (const event of events) {
      if (event.kind === "load") continue;
      expect(text.slice(event.from, event.to)).toBe(event.name);
    }
  });

  it("skips built-in tags and reads a filter tag's whole argument as filters once", () => {
    const text =
      `{% url 'home' %}{% csrf_token %}{{ d|date:"Y" }}` +
      `{% filter escape|truncatechars:5|my_filter %}{{ x|inside }}{% endfilter %}`;
    const { events } = parseTemplateUsage(text);
    expect(events.map(label)).toEqual([
      "filter:date",
      "filter:escape",
      "filter:truncatechars",
      "filter:my_filter",
      "filter:inside",
    ]);
    for (const event of events) {
      if (event.kind === "load") continue;
      expect(text.slice(event.from, event.to)).toBe(event.name);
    }
    expect(DJANGO_BUILTIN_TAGS.has("url")).toBe(true);
    expect(DJANGO_BUILTIN_FILTERS.has("date")).toBe(true);
  });

  it("records the extends tag and offsets across CRLF line endings", () => {
    const text =
      `{% load shop_tags %}\r\n{% extends "base.html" %}\r\n{% block content %}\r\n` +
      `{{ x|my_filter }}\r\n{% my_tag %}\r\n{% endblock %}`;
    const usage = parseTemplateUsage(text);
    const extendsFrom = text.indexOf("{% extends");
    expect(usage.extendsTag).toEqual({ from: extendsFrom, to: text.indexOf("%}", extendsFrom) + 2 });
    expect(usage.events.map(label)).toEqual(["load:null", "filter:my_filter", "tag:my_tag"]);
    const loaded = usage.events.find((event) => event.kind === "load");
    expect(loaded).toMatchObject({ tokens: ["shop_tags"], library: null, from: 0, to: "{% load shop_tags %}".length });
    for (const event of usage.events) {
      if (event.kind === "load") continue;
      expect(text.slice(event.from, event.to)).toBe(event.name);
    }
  });

  it("keeps Django's built-in tags apart from contrib block tags", () => {
    for (const tag of ["blocktrans", "cache", "localize", "localtime", "timezone"])
      expect(DJANGO_BUILTIN_TAGS.has(tag)).toBe(false);
    for (const tag of ["partial", "partialdef", "querystring", "csp_nonce_attr"])
      expect(DJANGO_BUILTIN_TAGS.has(tag)).toBe(true);
  });

  it("gives the same usage with a pre-parsed tree", () => {
    const text = `{% load shop_tags %}\n{% extends "base.html" %}\n{% my_tag %}\n{{ value|my_filter }}`;
    const doc = EditorState.create({ doc: text }).doc;
    expect(parseTemplateUsage(text, templateTree(doc))).toEqual(parseTemplateUsage(text));
  });
});
