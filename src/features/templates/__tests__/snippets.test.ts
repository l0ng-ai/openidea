import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addContributedSnippets } from "@/workbench/contributions";
import { liveTemplates, saveTemplate, removeTemplate } from "../live/store";
import { snippetTemplates } from "../live/snippets";
import { expandTemplate } from "../live/model";
const snippet = {
  id: "plugin-snippet:p:s:0",
  pluginName: "Plugin",
  language: "sql",
  prefixes: ["sel", "select"],
  body: "${2:table} ${1:column} $1 $0 \\$",
  description: "Select rows",
};
describe("plugin snippets", () => {
  it("preserves defaults, linked stops, numeric tab order and escaped dollars", () => {
    const ts = snippetTemplates(snippet);
    expect(ts.map((t) => t.abbrev)).toEqual(["sel", "select"]);
    expect(ts[0]!.variables?.map((v) => v.name)).toEqual(["P1", "P2"]);
    const expanded = expandTemplate(ts[0]!);
    expect(expanded.preview).toBe("table column column  $");
    expect(expanded.snippet).toBe("${2:table} ${1:column} ${1:column} ${0} $");
  });
  it.each([
    ["a nested placeholder", "for ${1:i} in ${2:range(${3:n})}: $0", "for ${1:i} in ${2:range(n)}: ${0}"],
    ["two levels", "${1:a(${2:b(${3:c})})}!", "${1:a(b(c))}!${0}"],
    ["a nested stop repeated outside", "${1:f(${2:x})} $2", "${1:f(x)} ${2:x}${0}"],
    ["a mirror inside a default", "${1:User} ${2:$1Props}", "${1:User} ${2:UserProps}${0}"],
    ["placeholders inside each other", "${1:a$2} ${2:b$1}", "${1:ab} ${2:ba}${0}"],
    ["a final placeholder with text", "def ${1:f}():\n\t${0:pass}", "def ${1:f}():\n\t${2:pass}${0}"],
    [
      "a final placeholder in the middle",
      "try:\n\t${0:pass}\nexcept ${1:E}:\n\traise",
      "try:\n\t${2:pass}${0}\nexcept ${1:E}:\n\traise",
    ],
    ["a variable's transform", "${NAME/(.*)/${1:/upcase}/} ${1:x}", "$\\{NAME/(.*)/$\\{1:/upcase\\}/\\} ${1:x}${0}"],
    ["a shell substitution", "${1/.a/.b}\ncp /src/$x ${y}", "$\\{1/.a/.b\\}\ncp /src/$x $\\{y\\}${0}"],
    ["a global shell substitution", "${1//a/b}; ${name//${1:old}/}", "$\\{1//a/b\\}; $\\{name//${1:old}/\\}${0}"],
    ["a shell brace expansion", "{${1/.a/.b},/tmp} $2", "\\{$\\{1/.a/.b\\},/tmp\\} ${1}${0}"],
    ["a choice", "${1|public,private|} x", "${1:public} x${0}"],
    ["an escaped closing brace", "${1:a\\}b} c", "${1:a\uFDD1b} c${0}"],
    ["quotes and backslashes", '${1:"a\\\\b"}', '${1:"a\\b"}${0}'],
    ["a tab in a default", "${1:a\tb}", "${1:a\tb}${0}"],
    ["a dollar in a default", "${1:\\$x} \\$y", "${1:$x} $y${0}"],
    ["a default of several lines", "${1:a(\n\t${2:$x}\n)};", "${1}a(\n\t$x\n);${0}"],
    ["an empty default", "${1:}x", "${1}x${0}"],
    ["an unclosed placeholder", "${1:a $2", "$\\{1:a ${1}${0}"],
    ["names after a dollar", "$name ${name} ${x:-${1:y}}", "$name $\\{name\\} $\\{x:-${1:y}\\}${0}"],
  ])("expands %s", (_, body, expected) => {
    expect(expandTemplate(snippetTemplates({ ...snippet, body })[0]!).snippet).toBe(expected);
  });
  describe("VS Code variables", () => {
    const fns = {
      fileName: () => "user-card.test.tsx",
      fileNameWithoutExtension: () => "user-card.test",
      filePath: () => "/app/src/user-card.test.tsx",
      clipboard: () => "a{b}\n$c",
    };
    const expand = (body: string, more = {}) =>
      expandTemplate(snippetTemplates({ ...snippet, body })[0]!, { fns: { ...fns, ...more } }).snippet;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(2027, 1, 3, 4, 5, 6));
    });
    afterEach(() => vi.useRealTimers());

    it.each([
      [
        "the file",
        "$TM_FILENAME ${TM_FILENAME_BASE} $TM_FILEPATH",
        "user-card.test.tsx user-card.test /app/src/user-card.test.tsx${0}",
      ],
      ["the folder", "$TM_DIRECTORY/x", "/app/src/x${0}"],
      ["the clipboard", "<$CLIPBOARD>", "<a\\{b\\}\n$c>${0}"],
      ["the date", "$CURRENT_YEAR-$CURRENT_MONTH-$CURRENT_DATE $CURRENT_YEAR_SHORT", "2027-02-03 27${0}"],
      ["the time", "$CURRENT_HOUR:$CURRENT_MINUTE:$CURRENT_SECOND", "04:05:06${0}"],
      ["month names", "$CURRENT_MONTH_NAME $CURRENT_MONTH_NAME_SHORT", "February Feb${0}"],
      ["day names", "$CURRENT_DAY_NAME $CURRENT_DAY_NAME_SHORT", "Wednesday Wed${0}"],
      [
        "a placeholder's default",
        "class ${1:$TM_FILENAME_BASE} $1",
        "class ${1:user-card.test} ${1:user-card.test}${0}",
      ],
      ["text around it in a default", '${1:"${TM_FILENAME}" \\\\}', '${1}"user-card.test.tsx" \\${0}'],
      [
        "a nested placeholder",
        "${1:f(${2:$TM_FILENAME})} $2",
        "${1:f(user-card.test.tsx)} ${2:user-card.test.tsx}${0}",
      ],
      ["a default of several lines", "${1:{\n$TM_FILENAME\n}}", "${1}\\{\nuser-card.test.tsx\n\\}${0}"],
      ["the final placeholder", "$1 ${0:$TM_FILENAME}", "${1} ${2:user-card.test.tsx}${0}"],
      ["a choice next to it", "${1|a,b|}$TM_FILENAME", "${1:a}user-card.test.tsx${0}"],
      ["no selection", "[$TM_SELECTED_TEXT] ${TM_SELECTED_TEXT:${1:x}} ${2:$TM_SELECTED_TEXT}", "[] ${1:x} ${2}${0}"],
      ["the selection or else the file", "${1:${TM_SELECTED_TEXT:$TM_FILENAME}}", "${1:user-card.test.tsx}${0}"],
      ["an unused default", "${TM_FILENAME:x}", "user-card.test.tsx${0}"],
      ["an escaped dollar", "\\$TM_FILENAME", "$TM_FILENAME${0}"],
      ["a longer name", "$TM_FILENAMES ${CLIPBOARD_X}", "$TM_FILENAMES $\\{CLIPBOARD_X\\}${0}"],
      ["other variables", "$RANDOM ${HOME:-$1}", "$RANDOM $\\{HOME:-${1}\\}${0}"],
      [
        "a transform",
        "${TM_FILENAME_BASE/(.*)/${1:/upcase}/} $1",
        "$\\{TM_FILENAME_BASE/(.*)/$\\{1:/upcase\\}/\\} ${1}${0}",
      ],
    ])("inserts %s", (_, body, expected) => {
      expect(expand(body)).toBe(expected);
    });

    it("keeps the fields in the default of the selection", () => {
      expect(expand("<b>${TM_SELECTED_TEXT:$1}</b>$0")).toBe("<b>${1}</b>${0}");
      expect(expand("<b>${TM_SELECTED_TEXT:$0}</b>")).toBe("<b>${0}</b>");
    });

    it("does not open completion for text that looks like a call", () => {
      const [t] = snippetTemplates({ ...snippet, body: "${1:$TM_FILENAME.complete()}" });
      expect(expandTemplate(t!, { fns }).completeFirst).toBe(false);
    });

    it("keeps every line of the clipboard in a placeholder", () => {
      expect(expand("log(${1:$CLIPBOARD}) $1")).toBe("log(${1}a\\{b\\}\n$c) ${1}a\\{b\\}\n$c${0}");
    });

    it("uses the default of an empty clipboard, without stopping there", () => {
      const empty = { clipboard: () => "" };
      expect(expand("[$CLIPBOARD] $1", empty)).toBe("[] ${1}${0}");
      expect(expand("${CLIPBOARD:x} $CLIPBOARD ${CLIPBOARD:y$TM_FILENAME} ${CLIPBOARD:x}", empty)).toBe(
        "x  yuser-card.test.tsx x${0}",
      );
      expect(expand("${1:${CLIPBOARD:x}}", empty)).toBe("${1:x}${0}");
      expect(expand("${1:$CLIPBOARD}", empty)).toBe("${1}${0}");
      expect(expand("${1:import ${CLIPBOARD:m}}", empty)).toBe("${1:import m}${0}");
      expect(expand("${CLIPBOARD:${CLIPBOARD:x}} ${CLIPBOARD:$CLIPBOARD}", empty)).toBe("x ${0}");
    });
  });
  it("does not blow up on unclosed or repeating placeholders", () => {
    const unclosed = "${1:".repeat(40);
    expect(expandTemplate(snippetTemplates({ ...snippet, body: unclosed })[0]!).preview).toBe(unclosed);
    const deep = "${1:".repeat(3000);
    expect(expandTemplate(snippetTemplates({ ...snippet, body: deep })[0]!).preview).toBe(deep);
    expect(() => snippetTemplates({ ...snippet, body: deep + "}".repeat(3000) })).not.toThrow();
    const repeating = Array.from({ length: 40 }, (_, i) => `\${${i + 1}:$${i + 2}$${i + 2}}`).join("");
    expect(snippetTemplates({ ...snippet, body: `${repeating}\${41:x}` })[0]!.body).toContain("$P41$");
  });
  it("withdraws read-only plugin entries without persisting customizations", () => {
    const off = addContributedSnippets([snippet]);
    const t = liveTemplates().find((t) => t.id.startsWith(snippet.id))!;
    expect(t.pluginOrigin).toBe("Plugin");
    saveTemplate({ ...t, body: "changed" });
    removeTemplate(t.id);
    expect(liveTemplates().find((x) => x.id === t.id)?.body).toBe(t.body);
    off();
    expect(liveTemplates().some((t) => t.id.startsWith(snippet.id))).toBe(false);
  });
});
