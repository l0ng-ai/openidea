import { CompletionContext, type CompletionSource } from "@codemirror/autocomplete";
import { EditorState, Text } from "@codemirror/state";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import {
  djangoTemplateVariableCompletionExtension,
  parseTemplateVariables,
  parsedTemplateVariables,
  templateVariableCompletion,
  templateVariableNavigation,
  templateVariableNavigationIn,
} from "./templateVariables";

const MARKER = "<caret>";
const PATH = "/p/app/templates/shop/item.html";
const context: EditorDocContext = {
  doc: 1,
  path: PATH,
  language: "django-html",
  uiMode: null,
  readOnly: false,
  virtual: false,
};

const splitMarked = (marked: string) => {
  const pos = marked.indexOf(MARKER);
  if (pos < 0) throw new Error("missing <caret> marker");
  return { text: marked.slice(0, pos) + marked.slice(pos + MARKER.length), pos };
};

const complete = (marked: string) => {
  const { text, pos } = splitMarked(marked);
  const editor = EditorState.create({
    doc: text,
    extensions: [djangoTemplateVariableCompletionExtension(context)],
  });
  return templateVariableCompletion(new CompletionContext(editor, pos, true));
};

const labels = (marked: string) => complete(marked)?.options.map((option) => option.label);

const colRange = (text: string, offset: number, length: number) => {
  const before = text.slice(0, offset);
  const line = before.split("\n").length - 1;
  const col = offset - (before.lastIndexOf("\n") + 1);
  return { start: { line, col }, end: { line, col: col + length } };
};

describe("templateVariableCompletion", () => {
  it("completes loop variables and forloop inside a for body", () => {
    const marked = "{% for item in items %}{{ it<caret> }}{% endfor %}";
    const result = complete(marked);
    expect(result?.from).toBe(marked.indexOf("it<caret>"));
    expect(result?.to).toBeUndefined();
    expect(result?.validFor instanceof RegExp ? result.validFor.source : null).toBe("^\\w*$");
    expect(result?.options.map((option) => option.label)).toEqual(["forloop", "item"]);
    expect(result?.options.find((option) => option.label === "item")).toMatchObject({
      type: "variable",
      detail: "for loop variable",
      boost: 50,
    });
    expect(result?.options.find((option) => option.label === "forloop")).toMatchObject({
      type: "variable",
      detail: "loop object",
      boost: 50,
    });
  });

  it("offers all visible variables with an empty prefix", () => {
    const marked = "{% for item in items %}{{ <caret> }}{% endfor %}";
    expect(labels(marked)).toEqual(["forloop", "item"]);
    expect(complete(marked)?.from).toBe(marked.indexOf(MARKER));
  });

  it("nests loops and with blocks and hides variables after their end tags", () => {
    const nested = "{% for a in xs %}{% with b=a|default:c %}{{ <caret> }}{% endwith %}{% endfor %}";
    expect(labels(nested)).toEqual(["a", "b", "forloop"]);
    expect(complete("{% for item in items %}{% endfor %}{{ it<caret> }}")).toBeNull();
    expect(complete("{% with total=items|length %}{% endwith %}{{ to<caret> }}")).toBeNull();
  });

  it("binds with assignments and legacy as bindings", () => {
    expect(labels("{% with total=items|length label=name %}{{ <caret> }}{% endwith %}")).toEqual(["label", "total"]);
    expect(labels("{% with items|length as total %}{{ <caret> }}{% endwith %}")).toEqual(["total"]);
  });

  it("binds both names of tuple targets", () => {
    expect(labels("{% for a, b in pairs %}{{ <caret> }}{% endfor %}")).toEqual(["a", "b", "forloop"]);
    expect(labels("{% for (a, b) in pairs %}{{ <caret> }}{% endfor %}")).toEqual(["a", "b", "forloop"]);
    expect(labels("{% for a,b in pairs %}{{ <caret> }}{% endfor %}")).toEqual(["a", "b", "forloop"]);
  });

  it("deduplicates shadowed variables and resolves the nearest scope", () => {
    const marked = "{% for item in items %}{% for item in item.children %}{{ <caret> }}{% endfor %}{% endfor %}";
    expect(labels(marked)).toEqual(["forloop", "item"]);
  });

  it("completes forloop properties after forloop. and parentloop chains in nested loops", () => {
    const props = ["counter", "counter0", "first", "last", "parentloop", "revcounter", "revcounter0"];
    const single = complete("{% for item in items %}{{ forloop.<caret> }}{% endfor %}");
    expect(single?.from).toBe("{% for item in items %}{{ forloop.".length);
    expect(single?.options.map((option) => option.label)).toEqual(props);
    expect(single?.options.find((option) => option.label === "counter")).toMatchObject({
      type: "property",
      detail: "loop counter",
      boost: 50,
    });
    expect(single?.options.find((option) => option.label === "first")).toMatchObject({
      type: "property",
      detail: "loop property",
      boost: 50,
    });
    const partial = "{% for item in items %}{{ forloop.co<caret> }}{% endfor %}";
    expect(complete(partial)?.from).toBe(partial.indexOf("co<caret>"));
    expect(labels(partial)).toEqual(props);
    const nested = "{% for o in outer %}{% for i in o.items %}{{ forloop.parentloop.<caret> }}{% endfor %}{% endfor %}";
    expect(labels(nested)).toEqual(props);
    expect(complete("{{ forloop.<caret> }}")).toBeNull();
    expect(complete("{% for o in outer %}{{ forloop.parentloop.<caret> }}{% endfor %}")).toBeNull();
    expect(complete("{% for o in outer %}{% endfor %}{{ forloop.<caret> }}")).toBeNull();
    expect(labels("{% for item in items %}{% if forloop.<caret> %}{% endfor %}")).toEqual(props);
  });

  it("hides loop bindings and forloop in the empty branch", () => {
    const empty = "{% for item in items %}{{ item }}{% empty %}{{ <caret> }}{% endfor %}";
    expect(complete(empty)).toBeNull();
    expect(complete("{% for item in items %}{% empty %}{{ it<caret> }}{% endfor %}")).toBeNull();
    expect(complete("{% for item in items %}{% empty %}{{ forloop.<caret> }}{% endfor %}")).toBeNull();
    expect(
      labels("{% with rows=items %}{% for row in rows %}{% empty %}{{ ro<caret> }}{% endfor %}{% endwith %}"),
    ).toEqual(["rows"]);
    expect(
      labels(
        "{% for item in items %}{% empty %}{% for other in item.children %}{{ ot<caret> }}{% endfor %}{% endfor %}",
      ),
    ).toEqual(["forloop", "other"]);
    // Assignments made in the empty branch stay; assignments from the loop body do not.
    expect(labels("{% for item in items %}{% empty %}{% url 'x' as href %}{{ hr<caret> }}{% endfor %}")).toEqual([
      "href",
    ]);
    expect(complete("{% for item in items %}{% url 'x' as href %}{% empty %}{{ hr<caret> }}{% endfor %}")).toBeNull();
  });

  it("binds variables assigned with as in url, trans, cycle, firstof, regroup, widthratio and other tags", () => {
    const cases: Array<[string, string]> = [
      ["{% url 'shop:item' id as href %}{{ hr<caret> }}", "href"],
      ["{% trans 'Hello' as greeting %}{{ gr<caret> }}", "greeting"],
      ["{% translate 'Hello' as greeting %}{{ gr<caret> }}", "greeting"],
      ["{% cycle 'odd' 'even' as rowclass %}{{ ro<caret> }}", "rowclass"],
      ["{% firstof a b 'x' as chosen %}{{ ch<caret> }}", "chosen"],
      ["{% regroup items by kind as groups %}{{ gr<caret> }}", "groups"],
      ["{% widthratio value max 100 as width %}{{ wi<caret> }}", "width"],
      ["{% static 'shop/logo.png' as logo %}{{ lo<caret> }}", "logo"],
      ["{% get_current_language as LANGUAGE_CODE %}{{ LA<caret> }}", "LANGUAGE_CODE"],
      ["{% my_tag item.id limit=3 as related %}{{ re<caret> }}", "related"],
    ];
    for (const [marked, name] of cases) {
      const result = complete(marked);
      expect(
        result?.options.map((option) => option.label),
        marked,
      ).toEqual([name]);
      expect(
        result?.options.find((option) => option.label === name),
        marked,
      ).toMatchObject({
        type: "variable",
        detail: "assigned variable",
      });
    }
  });

  it("binds blocktrans asvar and as variables after the block", () => {
    expect(labels("{% blocktrans asvar message %}Hello{% endblocktrans %}{{ me<caret> }}")).toEqual(["message"]);
    expect(
      labels("{% blocktrans with title=item.title as label %}Title: {{ title }}{% endblocktrans %}{{ la<caret> }}"),
    ).toEqual(["label"]);
    const counted =
      "{% blocktranslate count n=items|length as summary %}One{% plural %}{{ n }}" +
      "{% endblocktranslate %}{{ su<caret> }}";
    expect(labels(counted)).toEqual(["summary"]);
    // Not bound before the block's end tag.
    expect(complete("{% blocktrans asvar message %}{{ me<caret> }}{% endblocktrans %}")).toBeNull();
  });

  it("does not complete in raw regions, strings, filter names, tag names, end tags or plain HTML", () => {
    for (const marked of [
      "{# {% for item in items %}{{ it<caret> }}{% endfor %} #}",
      "{% comment %}{% for item in items %}{{ it<caret> }}{% endfor %}{% endcomment %}",
      "{% verbatim %}{% for item in items %}{{ it<caret> }}{% endfor %}{% endverbatim %}",
      "{% for item in items %}{{ item|le<caret> }}{% endfor %}",
      "{% for item in items %}{{ item| <caret> }}{% endfor %}",
      "{% for item in items %}{{ item|default:'x'| <caret> }}{% endfor %}",
      "{% for item in items %}{% if item|le<caret> %}{% endfor %}",
      "{% for item in items %}{% <caret> %}{% endfor %}",
      "{% for item in items %}{% i<caret> %}{% endfor %}",
      "{% for item in items %}{% endfor<caret> %}",
      "{% for item in items %}{% endfor <caret> %}",
      '{% for item in items %}<span title="it<caret>"></span>{% endfor %}',
      "{% for item in items %}<p>it<caret></p>{% endfor %}",
      '{% for item in items %}{{ item|default:"it<caret>" }}{% endfor %}',
      '{% for item in items %}{% if item == "it<caret>" %}{% endfor %}',
      "{% for item in items %}{{ item.<caret> }}{% endfor %}",
      "{% for item in items %}{{ other.<caret> }}{% endfor %}",
    ]) {
      expect(complete(marked), marked).toBeNull();
    }
  });

  it("completes variables inside an HTML attribute's template interpolation", () => {
    expect(labels('{% for item in items %}<a href="{{ it<caret> }}">x</a>{% endfor %}')).toEqual(["forloop", "item"]);
  });

  it("completes variables in tag expressions of the supported tags", () => {
    const prelude = "{% with a=1 b=2 %}";
    const postlude = "{% endwith %}";
    const bodies = [
      "{% if a<caret> %}",
      "{% if a %}{% elif b<caret> %}{% endif %}",
      "{% for item in a<caret> %}{% endfor %}",
      "{% with c=a<caret> %}{% endwith %}",
      "{% ifchanged a<caret> %}{% endifchanged %}",
      "{% firstof a<caret> %}",
      "{% cycle a<caret> %}",
      "{% url 'x' a<caret> %}",
      "{% trans a<caret> %}",
      "{% blocktrans with foo=a<caret> %}{% endblocktrans %}",
      "{% regroup a<caret> by kind as groups %}",
      "{% widthratio a<caret> 2 100 %}",
    ];
    for (const body of bodies) {
      const marked = `${prelude}${body}${postlude}`;
      expect(labels(marked), body).toEqual(["a", "b"]);
    }
  });

  it("offers visible variables with an empty prefix in tag expressions", () => {
    expect(labels("{% with a=1 %}{% if <caret> %}{% endwith %}")).toEqual(["a"]);
    expect(labels("{% with a=1 %}{% for item in <caret> %}{% endfor %}{% endwith %}")).toEqual(["a"]);
  });

  it("leaves out tag keywords and binding names", () => {
    for (const marked of [
      "{% url 'x' as <caret> %}",
      "{% url 'x' as v<caret>ar %}",
      "{% firstof a as <caret> %}",
      "{% blocktrans with foo<caret>=bar %}{% endblocktrans %}",
      "{% blocktrans with <caret> %}{% endblocktrans %}",
      "{% for a in items %}{% for <caret> in items %}{% endfor %}{% endfor %}",
      "{% if a a<caret>nd %}",
      "{% with a=1 %}{% regroup a by<caret> kind as groups %}{% endwith %}",
      "{% with a=1 %}{% trans a no<caret>op %}{% endwith %}",
    ]) {
      expect(complete(marked), marked).toBeNull();
    }
    expect(labels("{% with a=1 %}{% if a and <caret> %}{% endwith %}")).toEqual(["a"]);
  });

  it("completes in an unclosed interpolation or tag but not from the tag's own binding", () => {
    const interpolation = "{% for item in items %}{{ it<caret>";
    expect(labels(interpolation)).toEqual(["forloop", "item"]);
    expect(complete(interpolation)?.from).toBe(interpolation.indexOf("it<caret>"));
    const tag = "{% for item in items %}{% if it<caret>";
    expect(labels(tag)).toEqual(["forloop", "item"]);
    expect(complete("{% for item in it<caret>")).toBeNull();
    expect(complete("{% with item=it<caret>")).toBeNull();
  });
});

describe("templateVariableNavigation", () => {
  it("navigates from a use in {{ }} to the for loop target", () => {
    const text = "{% for item in items %}\n  {{ item }}\n{% endfor %}";
    const binding = text.indexOf("item");
    const use = text.indexOf("{{ item }}") + "{{ ".length;
    expect(templateVariableNavigation(PATH, text, use + 1)).toEqual({
      from: use,
      to: use + "item".length,
      targets: [{ path: PATH, range: colRange(text, binding, "item".length), name: "item" }],
    });
  });

  it("navigates from a tag expression", () => {
    const text = "{% for item in items %}{% if item %}{% endif %}{% endfor %}";
    const binding = text.indexOf("item");
    const use = text.indexOf("{% if item %}") + "{% if ".length;
    const match = templateVariableNavigation(PATH, text, use + 2);
    expect(match?.from).toBe(use);
    expect(match?.to).toBe(use + "item".length);
    expect(match?.targets).toEqual([{ path: PATH, range: colRange(text, binding, "item".length), name: "item" }]);
  });

  it("navigates to with bindings, as bindings and blocktrans bindings", () => {
    const withText = "{% with total=items|length %}{{ total }}{% endwith %}";
    const withBinding = withText.indexOf("total");
    const withUse = withText.indexOf("{{ total }}") + "{{ ".length;
    expect(templateVariableNavigation(PATH, withText, withUse)).toMatchObject({
      from: withUse,
      to: withUse + "total".length,
      targets: [{ path: PATH, range: colRange(withText, withBinding, "total".length), name: "total" }],
    });

    const legacy = "{% with items|length as total %}{{ total }}{% endwith %}";
    const legacyBinding = legacy.indexOf("total");
    const legacyUse = legacy.lastIndexOf("total");
    expect(templateVariableNavigation(PATH, legacy, legacyUse + 1)?.targets[0]?.range).toEqual(
      colRange(legacy, legacyBinding, "total".length),
    );

    const url = "{% url 'shop:item' id as href %}{{ href }}";
    const urlBinding = url.indexOf("href");
    const urlUse = url.lastIndexOf("href");
    expect(templateVariableNavigation(PATH, url, urlUse + 2)?.targets[0]?.range).toEqual(
      colRange(url, urlBinding, "href".length),
    );

    const blocktrans = "{% blocktrans asvar message %}Hello{% endblocktrans %}\n{{ message }}";
    const btBinding = blocktrans.indexOf("message");
    const btUse = blocktrans.lastIndexOf("message");
    expect(templateVariableNavigation(PATH, blocktrans, btUse + 1)?.targets[0]?.range).toEqual(
      colRange(blocktrans, btBinding, "message".length),
    );
  });

  it("navigates tuple targets and picks the nearest shadowing binding", () => {
    const tupleText = "{% for a, b in pairs %}{{ b }}";
    const bBinding = tupleText.indexOf(" b ") + 1;
    const bUse = tupleText.lastIndexOf("b");
    expect(templateVariableNavigation(PATH, tupleText, bUse)?.targets[0]).toEqual({
      path: PATH,
      range: colRange(tupleText, bBinding, 1),
      name: "b",
    });

    const nested =
      "{% for item in items %}{{ item }}{% for item in item.children %}{{ item }}{% endfor %}{{ item }}{% endfor %}";
    const outerBinding = nested.indexOf("item");
    const innerTag = nested.indexOf("{% for item in item.children %}");
    const innerBinding = innerTag + "{% for ".length;
    const firstUse = nested.indexOf("{{ item }}") + "{{ ".length;
    const innerUse = nested.indexOf("{{ item }}", innerTag) + "{{ ".length;
    const innerEnd = nested.indexOf("{% endfor %}", innerTag);
    const outerUse = nested.indexOf("{{ item }}", innerEnd) + "{{ ".length;
    const outerRange = colRange(nested, outerBinding, "item".length);
    const innerRange = colRange(nested, innerBinding, "item".length);
    expect(templateVariableNavigation(PATH, nested, firstUse + 1)?.targets[0]?.range).toEqual(outerRange);
    expect(templateVariableNavigation(PATH, nested, innerUse + 1)?.targets[0]?.range).toEqual(innerRange);
    expect(templateVariableNavigation(PATH, nested, outerUse + 1)?.targets[0]?.range).toEqual(outerRange);
  });

  it("navigates from filter arguments and member receivers, not member properties", () => {
    const text = "{% with item=1 %}{{ item|default:item.title }}";
    const binding = text.indexOf("item");
    const firstUse = text.indexOf("{{ item") + "{{ ".length;
    const argUse = text.indexOf(":item") + 1;
    const propertyUse = text.indexOf(".title") + 1;
    const range = colRange(text, binding, "item".length);
    expect(templateVariableNavigation(PATH, text, firstUse)?.targets[0]?.range).toEqual(range);
    expect(templateVariableNavigation(PATH, text, argUse)?.targets[0]?.range).toEqual(range);
    expect(templateVariableNavigation(PATH, text, propertyUse)).toBeNull();
  });

  it("returns null outside a bound variable use", () => {
    const emptyBranch = "{% for item in items %}{% empty %}{{ item }}{% endfor %}";
    expect(templateVariableNavigation(PATH, emptyBranch, emptyBranch.lastIndexOf("item") + 1)).toBeNull();
    const afterEnd = "{% for item in items %}{% endfor %}{{ item }}";
    expect(templateVariableNavigation(PATH, afterEnd, afterEnd.lastIndexOf("item") + 1)).toBeNull();
    const filtered = "{% for item in items %}{{ item|lower }}";
    expect(templateVariableNavigation(PATH, filtered, filtered.indexOf("lower") + 1)).toBeNull();
    const declaration = "{% for item in items %}{{ item }}";
    expect(templateVariableNavigation(PATH, declaration, declaration.indexOf("item") + 1)).toBeNull();
    const stringArg = '{% for item in items %}{{ item|default:"item" }}';
    expect(templateVariableNavigation(PATH, stringArg, stringArg.lastIndexOf("item") + 1)).toBeNull();
    const comment = "{% for item in items %}{# {{ item }} #}{% endfor %}";
    expect(templateVariableNavigation(PATH, comment, comment.indexOf("{{ item }}") + 5)).toBeNull();
    const html = "{% for item in items %}<span>item</span>{% endfor %}";
    expect(templateVariableNavigation(PATH, html, html.indexOf("<span>item") + "<span>".length + 1)).toBeNull();
    const tagName = "{% for item in items %}{% if item %}{% endif %}{% endfor %}";
    expect(templateVariableNavigation(PATH, tagName, tagName.indexOf("if item") + 1)).toBeNull();
    expect(templateVariableNavigation(PATH, "{% for item in items %}{{ item }}", 10_000)).toBeNull();
    expect(templateVariableNavigation(PATH, "{% for item in items %}{{ item }}", -1)).toBeNull();
  });

  it("navigates from a document snapshot, reading it once and refreshing after an edit", () => {
    const text = "{% for item in items %}\n  {{ item }}\n{% endfor %}";
    const use = text.indexOf("{{ item }}") + "{{ ".length;
    const expected = templateVariableNavigation(PATH, text, use + 1);
    expect(expected).not.toBeNull();
    const state = EditorState.create({ doc: text });
    const spy = vi.spyOn(Text.prototype, "toString");
    try {
      expect(templateVariableNavigationIn(PATH, state.doc, use + 1)).toEqual(expected);
      expect(templateVariableNavigationIn(PATH, state.doc, use + 1)).toEqual(expected);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(templateVariableNavigationIn(PATH, state.doc, -1)).toBeNull();
      expect(templateVariableNavigationIn(PATH, state.doc, 10_000)).toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    const updated = "{% with item=other %}\n  {{ item }}\n{% endwith %}";
    const next = state.update({ changes: { from: 0, to: text.length, insert: updated } }).state;
    const nextBinding = updated.indexOf("item");
    const nextUse = updated.indexOf("{{ item }}") + "{{ ".length;
    expect(templateVariableNavigationIn(PATH, next.doc, nextUse + 1)).toEqual({
      from: nextUse,
      to: nextUse + "item".length,
      targets: [{ path: PATH, range: colRange(updated, nextBinding, "item".length), name: "item" }],
    });
  });
});

describe("parseTemplateVariables", () => {
  it("reads for, with and as bindings with their offsets", () => {
    const text =
      "{% for a, b in pairs %}{% with total=a|length %}{% url 'x' as href %}{{ href }}{% endwith %}{% endfor %}";
    const parsed = parseTemplateVariables(text);
    const bindings = parsed.scopes.flatMap((scope) =>
      scope.bindings.map((binding) => `${binding.kind}:${binding.name}`),
    );
    expect(bindings).toEqual(["for:a", "for:b", "with:total", "as:href"]);
    const href = parsed.scopes.flatMap((scope) => scope.bindings).find((binding) => binding.name === "href");
    expect(href?.from).toBe(text.indexOf("href"));
    expect(href?.to).toBe(text.indexOf("href") + "href".length);
  });
});

describe("parsedTemplateVariables", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the same parse for the same document snapshot", () => {
    const state = EditorState.create({ doc: "{% for item in items %}{{ item }}{% endfor %}" });
    expect(parsedTemplateVariables(state.doc)).toBe(parsedTemplateVariables(state.doc));
  });

  it("recomputes the parse after a document edit", () => {
    const state = EditorState.create({ doc: "{% with a=1 %}{{ a }}{% endwith %}" });
    const before = parsedTemplateVariables(state.doc);
    expect(before.scopes.flatMap((scope) => scope.bindings.map((binding) => binding.name))).toEqual(["a"]);
    const next = state.update({
      changes: { from: state.doc.length, insert: "{% for item in items %}{{ item }}{% endfor %}" },
    }).state;
    const after = parsedTemplateVariables(next.doc);
    expect(after).not.toBe(before);
    expect(after.scopes.flatMap((scope) => scope.bindings.map((binding) => `${binding.kind}:${binding.name}`))).toEqual(
      ["with:a", "for:item"],
    );
  });

  it("scans the document once across cache hits", () => {
    const doc = EditorState.create({ doc: "{% for item in items %}{{ item }}{% endfor %}" }).doc;
    const spy = vi.spyOn(Text.prototype, "toString");
    const first = parsedTemplateVariables(doc);
    const second = parsedTemplateVariables(doc);
    expect(second).toBe(first);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("shares one scan between completion calls on the same state", () => {
    const text = "{% for item in items %}{{ it }}";
    const state = EditorState.create({ doc: text });
    const pos = text.indexOf("it");
    const spy = vi.spyOn(Text.prototype, "toString");
    templateVariableCompletion(new CompletionContext(state, pos, true));
    templateVariableCompletion(new CompletionContext(state, pos, true));
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("djangoTemplateVariableCompletionExtension", () => {
  it("contributes the source only in editable Django Template documents", () => {
    const doc = "{% for item in items %}{{  }}";
    const pos = doc.indexOf("{{  }}") + "{{ ".length;
    const sources = (overrides: Partial<EditorDocContext>) => {
      const editor = EditorState.create({
        doc,
        extensions: [djangoTemplateVariableCompletionExtension({ ...context, ...overrides })],
      });
      return editor.languageDataAt<CompletionSource>("openideaCompletion", pos);
    };
    expect(sources({})).toEqual([templateVariableCompletion]);
    expect(sources({ language: "python" })).toEqual([]);
    expect(sources({ language: "html" })).toEqual([]);
    expect(sources({ readOnly: true })).toEqual([]);
    expect(sources({ virtual: true })).toEqual([]);
  });
});
