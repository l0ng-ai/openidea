import { expect, it } from "vitest";
import { highlightTree, tags as t } from "@lezer/highlight";
import { openideaHighlightStyle } from "./highlight";
import { markdownSupport } from "./markdown";

function classesOf(doc: string, text: string) {
  const from = doc.indexOf(text);
  const classes = new Set<string>();
  highlightTree(markdownSupport(() => null).language.parser.parse(doc), openideaHighlightStyle, (start, end, cls) => {
    if (start < from + text.length && end > from) classes.add(cls);
  });
  return [...classes].join(" ");
}

const autolink = openideaHighlightStyle.style([t.special(t.link)])!;
const url = "https://example.com/guide";

it.each([`See ${url}.`, `<${url}>`, `> ${url}`, `# ${url}`])("shows the address in %j as a link", (doc) => {
  expect(classesOf(doc, url).split(" ")).toContain(autolink);
});

it.each([`[Guide](${url})`, `![Guide](${url})`, `[guide]: ${url}`, `\`${url}\``])(
  "keeps the address in %j in its own style",
  (doc) => {
    expect(classesOf(doc, url).split(" ")).not.toContain(autolink);
  },
);
