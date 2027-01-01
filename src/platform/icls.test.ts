import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import {
  _setSchemeSource,
  CLEAR_COLOR,
  customSchemes,
  effectiveScheme,
  listSchemes,
  resolvedAttribute,
  SCHEMES,
  schemeCss,
} from "./colorScheme";
import { deleteScheme, exportIcls, importScheme, parseIcls, SchemeParseError } from "./icls";
import { DARCULA_ATTRIBUTES } from "./iclsDarcula";
import { validateSettings } from "@/features/settings/model/schema";
import { colorSchemeItems } from "@/workbench/quickSwitch";
import { useProject } from "./project";
import type { Settings } from "./ipc";
import { isClientSetting } from "./clientSettings";
import { languageDefaultsCss } from "@/test/colorScheme";

const fixture = (name: string, ext = "icls") =>
  readFileSync(`src/platform/__fixtures__/colorSchemes/${name}.${ext}`, "utf8");
beforeAll(() => _setSchemeSource(readFileSync("src/styles/tokens.css", "utf8")));

describe(".icls schemes", () => {
  it("inherits the C# and Rust palettes when importing a Darcula child", () => {
    const { scheme } = parseIcls('<scheme name="My dark" parent_scheme="Darcula" />');
    const css = schemeCss("custom-darcula", undefined, null, { "custom-darcula": scheme });
    expect(css).toContain('.cm-editor[data-language="C#"]');
    expect(css).toContain("--syn-keyword: #6c95eb !important");
    expect(css).toContain("--syn-rust-macro: #4eade5 !important");
  });

  it("round trips Python docstring tags with the Python attribute key and keywords with an extension key", () => {
    const { scheme } = parseIcls(`<scheme name="Python docs"><attributes>
      <option name="PY.DOC_COMMENT_TAG"><value><option name="FOREGROUND" value="123456"/></value></option>
      <option name="OPENIDEA_pyDocstringKeyword"><value><option name="FOREGROUND" value="654321"/></value></option>
      </attributes></scheme>`);
    expect(scheme.attributes.pyDocstringTag?.foreground).toBe("#123456");
    expect(scheme.attributes.pyDocstringKeyword?.foreground).toBe("#654321");
    const xml = exportIcls("custom-python", { "custom-python": scheme });
    expect(xml).toContain('name="PY.DOC_COMMENT_TAG"');
    expect(xml).toContain('name="OPENIDEA_pyDocstringKeyword"');
    expect(xml).not.toContain("PY_DOC_COMMENT_TAG");
    expect(parseIcls(xml).scheme.attributes).toMatchObject(scheme.attributes);
  });

  it("round trips Diff & Merge change types, error stripes and the separator wave", () => {
    const { scheme } = parseIcls(`<scheme name="Diff" parent_scheme="Darcula"><colors>
      <option name="DIFF_SEPARATOR_WAVE" value="555555"/>
      <option name="ANNOTATIONS_LAST_COMMIT_COLOR" value="ced0d6"/>
    </colors><attributes>
      <option name="DIFF_MODIFIED"><value>
        <option name="BACKGROUND" value="385570"/><option name="ERROR_STRIPE_COLOR" value="43698d"/>
      </value></option>
      <option name="DIFF_INSERTED"><value>
        <option name="BACKGROUND" value="294436"/><option name="ERROR_STRIPE_COLOR" value="447152"/>
      </value></option>
      <option name="DIFF_DELETED"><value>
        <option name="BACKGROUND" value="484a4a"/><option name="ERROR_STRIPE_COLOR" value="656e76"/>
      </value></option>
      <option name="DIFF_CONFLICT"><value><option name="ERROR_STRIPE_COLOR" value="8f5247"/></value></option>
    </attributes></scheme>`);
    expect(scheme.attributes.diffChanged).toEqual({ background: "#385570", errorStripeColor: "#43698d" });
    expect(scheme.attributes.diffConflict).toEqual({ errorStripeColor: "#8f5247" });
    expect(scheme.attributes.diffSeparatorWave).toEqual({ foreground: "#555555" });
    expect(scheme.attributes.gitAnnotationsLastCommit).toEqual({ foreground: "#ced0d6" });
    const { id, customs } = importScheme({}, scheme);
    const xml = exportIcls(id, customs);
    expect(xml).toContain('<option name="DIFF_SEPARATOR_WAVE" value="555555" />');
    expect(xml).toContain('<option name="ANNOTATIONS_LAST_COMMIT_COLOR" value="ced0d6" />');
    expect(xml).toContain('name="DIFF_MODIFIED"');
    expect(xml).toContain('<option name="ERROR_STRIPE_COLOR" value="43698d" />');
    expect(parseIcls(xml).scheme.attributes).toMatchObject(scheme.attributes);
  });

  it("round trips the data grid colours by IntelliJ's keys, and their defaults (#11741)", () => {
    const { scheme } = parseIcls(`<scheme name="Grid" parent_scheme="Default"><colors>
      <option name="GRID_STRIPE_COLOR" value="f5f8fe"/>
    </colors><attributes>
      <option name="GRID_NULL_VALUE"><value>
        <option name="FOREGROUND" value="aaff"/><option name="BACKGROUND" value="fff3b0"/>
        <option name="FONT_TYPE" value="1"/>
      </value></option>
    </attributes></scheme>`);
    expect(scheme.attributes).toMatchObject({
      dbNull: { foreground: "#00aaff", background: "#fff3b0", bold: true, italic: false },
      dbRowStripe: { background: "#f5f8fe" },
    });
    const { id, customs } = importScheme({}, scheme);
    const xml = exportIcls(id, customs);
    expect(xml).toContain('<option name="GRID_STRIPE_COLOR" value="f5f8fe" />');
    expect(parseIcls(xml).scheme.attributes).toMatchObject(scheme.attributes);
    // An untouched scheme keeps NULL's muted italic text and gets no background.
    expect(parseIcls(exportIcls("dark", {})).scheme.attributes).toMatchObject({
      dbNull: { foreground: "#8c8f95", bold: false, italic: true },
      dbRowStripe: { background: "#1f2024" },
    });
  });

  it("exports the stripes in the caret row colour the user chose, as the grids draw them (#11741)", () => {
    const xml = exportIcls("light", {}, { caretRow: { background: "#ffe0e0" } });
    expect(xml).toContain('<option name="GRID_STRIPE_COLOR" value="ffe0e0" />');
  });

  it("exports the italic an attribute shows when only its colour was changed (#11741)", () => {
    const { attributes } = parseIcls(exportIcls("light", {}, { "csharp.constant": { foreground: "#ff0000" } })).scheme;
    expect(attributes["csharp.constant"]).toEqual({ foreground: "#ff0000", bold: false, italic: false });
    expect(attributes.dbNull).toEqual({ foreground: "#6c707e", bold: false, italic: true });
  });

  it("round trips the selection foreground through SELECTION_FOREGROUND (#2446)", () => {
    const { scheme } = parseIcls(`<scheme name="Sel" parent_scheme="Default"><colors>
      <option name="SELECTION_BACKGROUND" value="214283"/>
      <option name="SELECTION_FOREGROUND" value="ffffff"/>
    </colors></scheme>`);
    expect(scheme.attributes.selection).toEqual({ background: "#214283" });
    expect(scheme.attributes.selectionForeground).toEqual({ foreground: "#ffffff" });
    const { id, customs } = importScheme({}, scheme);
    const xml = exportIcls(id, customs);
    expect(xml).toContain('<option name="SELECTION_FOREGROUND" value="ffffff" />');
    expect(parseIcls(xml).scheme.attributes.selectionForeground).toEqual({ foreground: "#ffffff" });
  });

  it("round trips both caret identifier attributes with their foregrounds (#4109)", () => {
    const { scheme } = parseIcls(`<scheme name="Caret" parent_scheme="Darcula"><attributes>
      <option name="WRITE_SEARCH_RESULT_ATTRIBUTES"><value><option name="BACKGROUND" value="111111"/></value></option>
      <option name="IDENTIFIER_UNDER_CARET_ATTRIBUTES"><value>
        <option name="FOREGROUND" value="aa0000"/><option name="BACKGROUND" value="220000"/>
      </value></option>
      <option name="WRITE_IDENTIFIER_UNDER_CARET_ATTRIBUTES"><value>
        <option name="FOREGROUND" value="00aa00"/><option name="BACKGROUND" value="002200"/>
      </value></option>
    </attributes></scheme>`);
    expect(scheme.attributes.identifierUnderCaret).toEqual({ foreground: "#aa0000", background: "#220000" });
    expect(scheme.attributes.identifierUnderCaretWrite).toEqual({ foreground: "#00aa00", background: "#002200" });
    const { id, customs } = importScheme({}, scheme);
    const xml = exportIcls(id, customs);
    expect(xml).toContain('name="WRITE_IDENTIFIER_UNDER_CARET_ATTRIBUTES"');
    expect(parseIcls(xml).scheme.attributes.identifierUnderCaretWrite).toEqual(
      scheme.attributes.identifierUnderCaretWrite,
    );
  });

  it("still reads the write highlight from WRITE_SEARCH_RESULT_ATTRIBUTES alone", () => {
    const { scheme } = parseIcls(`<scheme name="Old"><attributes>
      <option name="WRITE_SEARCH_RESULT_ATTRIBUTES"><value><option name="BACKGROUND" value="111111"/></value></option>
    </attributes></scheme>`);
    expect(scheme.attributes.identifierUnderCaretWrite).toEqual({ background: "#111111" });
  });

  it("resolves explicit attribute inheritance independent of XML order and stops cycles", () => {
    const { scheme } = parseIcls(`<scheme name="Inherited"><attributes>
      <option name="PHP_PARAMETER" baseAttributes="PHP_VAR"/>
      <option name="PHP_VAR" baseAttributes="DEFAULT_IDENTIFIER"/>
      <option name="DEFAULT_IDENTIFIER"><value><option name="FOREGROUND" value="48d8ee"/></value></option>
      <option name="PHP_STRING" baseAttributes="PHP_NUMBER"/>
      <option name="PHP_NUMBER" baseAttributes="PHP_STRING"/>
      </attributes></scheme>`);
    expect(scheme.attributes["php.parameter"]).toEqual({ foreground: "#48d8ee", bold: false, italic: false });
    expect(scheme.attributes["php.identifier"]).toEqual(scheme.attributes["php.parameter"]);
    expect(scheme.attributes["php.string"]).toBeUndefined();
  });

  it.each(["DEFAULT_DOC_COMMENT", "DOC_COMMENT"])(
    "keeps JavaDoc linked to %s unless it has a Java value (#9781)",
    (base) => {
      const parse = (entry: string) =>
        parseIcls(`<scheme name="Docs"><attributes>
      <option name="${base}"><value><option name="FONT_TYPE" value="1"/></value></option>
      <option name="JAVA_DOC_COMMENT" baseAttributes="${base}">${entry}</option>
    </attributes></scheme>`).scheme;
      const overrides = { docComment: { bold: false } };
      const java = (entry: string) =>
        resolvedAttribute(
          "custom-test",
          "java.docComment",
          { "custom-test": parse(entry) },
          false,
          undefined,
          overrides,
        );
      expect(java("").bold).toBe(false);
      expect(java('<value><option name="FONT_TYPE" value="1"/></value>').bold).toBe(true);
    },
  );

  it("maps doc comment tags, tag values and markup per language", () => {
    const fg = (c: string) => `<value><option name="FOREGROUND" value="${c}"/></value>`;
    const { scheme } = parseIcls(`<scheme name="Docs" parent_scheme="Darcula"><attributes>
      <option name="DEFAULT_DOC_COMMENT_TAG">${fg("67a37c")}</option>
      <option name="DEFAULT_DOC_COMMENT_TAG_VALUE">${fg("abadb3")}</option>
      <option name="DEFAULT_DOC_MARKUP"><value><option name="BACKGROUND" value="e2ffe2"/></value></option>
      <option name="JAVA_DOC_TAG">${fg("111111")}</option>
      <option name="KDOC_LINK">${fg("222222")}</option>
      <option name="PHP_DOC_TAG">${fg("333333")}</option>
      <option name="PHP_DOC_VAR">${fg("444444")}</option>
      <option name="PHP_ATTRIBUTE">${fg("555555")}</option>
      </attributes></scheme>`);
    expect(scheme.attributes.docCommentTag?.foreground).toBe("#67a37c");
    expect(scheme.attributes.docCommentTagValue?.foreground).toBe("#abadb3");
    expect(scheme.attributes.docCommentMarkup?.background).toBe("#e2ffe2");
    expect(scheme.attributes["java.docCommentTag"]?.foreground).toBe("#111111");
    expect(scheme.attributes["kotlin.docCommentTagValue"]?.foreground).toBe("#222222");
    expect(scheme.attributes["php.docCommentTag"]?.foreground).toBe("#333333");
    expect(scheme.attributes["php.docCommentTagValue"]?.foreground).toBe("#444444");
    // PhpStorm's PHP 8 attributes, which PHP_DOC_TAG used to stand in for.
    expect(scheme.attributes["php.metadata"]?.foreground).toBe("#555555");
    const css = schemeCss("custom-docs", undefined, null, { "custom-docs": scheme });
    expect(css).toContain("--syn-doc-comment-tag: #67a37c !important");
    expect(css).toContain("--syn-doc-markup-bg: #e2ffe2 !important");
    const imported = parseIcls(exportIcls("custom-docs", { "custom-docs": scheme })).scheme;
    for (const id of [
      "docCommentTag",
      "docCommentTagValue",
      "docCommentMarkup",
      "java.docCommentTag",
      "kotlin.docCommentTagValue",
      "php.docCommentTag",
      "php.docCommentTagValue",
    ])
      expect(imported.attributes[id]).toMatchObject(scheme.attributes[id]!);
  });

  it("preserves PHP colours and regular styles separately from Java and language defaults", () => {
    const { scheme } = parseIcls(fixture("monokai-php"));
    expect(scheme.parent).toBe("dark");
    expect(scheme.attributes["php.identifier"]).toEqual({ foreground: "#48d8ee", bold: false, italic: false });
    expect(scheme.attributes["php.keyword"]).toEqual({ foreground: "#f92672", bold: false, italic: false });
    expect(scheme.attributes["php.string"]).toEqual({ foreground: "#ffe792", bold: false, italic: false });
    expect(scheme.attributes["php.docComment"]).toEqual({ foreground: "#75715e", bold: false, italic: false });
    expect(scheme.attributes["java.string"]).toEqual({ foreground: "#ffe792", bold: true, italic: false });
    expect(scheme.attributes.keyword?.foreground).toBe("#41abff");
    const customs = { "custom-php": scheme };
    const css = schemeCss("custom-php", undefined, null, customs);
    expect(css).toContain('.cm-editor[data-language="PHP"]');
    expect(css).toContain("--syn-variable: #48d8ee !important");
    const roundTrip = parseIcls(exportIcls("custom-php", customs)).scheme;
    expect(roundTrip.attributes["php.string"]).toEqual(scheme.attributes["php.string"]);
    expect(roundTrip.attributes["java.string"]).toEqual(scheme.attributes["java.string"]);
  });

  it("maps defaults, Java/Kotlin, editor surfaces, search and diagnostics with counts", () => {
    const { scheme, applied, skipped } = parseIcls(fixture("forest"));
    expect(scheme.name).toBe("Forest & Moss");
    expect(scheme.parent).toBe("dark");
    expect(scheme.attributes.keyword).toEqual({ foreground: "#aadd88", bold: false, italic: false });
    expect(scheme.attributes["java.keyword"]).toEqual({ foreground: "#99dd77", bold: true, italic: false });
    expect(scheme.attributes["kotlin.functionDeclaration"]).toEqual({
      foreground: "#e0c080",
      bold: false,
      italic: true,
    });
    expect(scheme.attributes.text).toEqual({ foreground: "#d8ebd8", background: "#18281e" });
    expect(scheme.attributes.caret?.foreground).toBe("#f0e080");
    expect(scheme.attributes.selection?.background).toBe("#406040");
    expect(scheme.attributes.gutter?.background).toBe("#142018");
    expect(scheme.attributes.searchResult?.background).toBe("#6a5530");
    expect(scheme.attributes.error).toEqual({ effect: "wave", effectColor: "#ff6655" });
    expect([applied, skipped]).toEqual([16, 2]);
  });

  it("imports IntelliJ's Kotlin call and enum entry keys into their own entries (#4059)", () => {
    const opt = (name: string, value: string, font = "0") =>
      `<option name="${name}"><value><option name="FOREGROUND" value="${value}"/><option name="FONT_TYPE" value="${font}"/></value></option>`;
    const { scheme } = parseIcls(
      `<scheme name="K"><attributes>${opt("KOTLIN_FUNCTION_CALL", "bcbec4")}${opt(
        "KOTLIN_EXTENSION_FUNCTION_CALL",
        "56a8f5",
      )}${opt("KOTLIN_PACKAGE_FUNCTION_CALL", "57aaf7", "2")}${opt("KOTLIN_ENUM_ENTRY", "c77dbb", "2")}</attributes></scheme>`,
    );
    expect(scheme.attributes["kotlin.functionCall"]?.foreground).toBe("#bcbec4");
    expect(scheme.attributes["kotlin.extensionCall"]?.foreground).toBe("#56a8f5");
    expect(scheme.attributes["kotlin.packageCall"]).toEqual({ foreground: "#57aaf7", bold: false, italic: true });
    expect(scheme.attributes["kotlin.enumEntry"]).toEqual({ foreground: "#c77dbb", bold: false, italic: true });
  });

  it("imports IntelliJ's Java Class Fields and the default static field into their own entries (#7643)", () => {
    const opt = (name: string, value: string, font = "0") =>
      `<option name="${name}"><value><option name="FOREGROUND" value="${value}"/><option name="FONT_TYPE" value="${font}"/></value></option>`;
    const { scheme } = parseIcls(
      `<scheme name="J"><attributes>${opt("STATIC_FINAL_FIELD_ATTRIBUTES", "871094", "3")}${opt(
        "STATIC_FIELD_ATTRIBUTES",
        "871094",
        "2",
      )}${opt("INSTANCE_FINAL_FIELD_ATTRIBUTES", "871094", "1")}${opt("INSTANCE_FIELD_ATTRIBUTES", "871094")}${opt(
        "DEFAULT_STATIC_FIELD",
        "9876aa",
        "2",
      )}</attributes></scheme>`,
    );
    expect(scheme.attributes["java.staticFinalField"]).toEqual({ foreground: "#871094", bold: true, italic: true });
    expect(scheme.attributes["java.staticField"]).toEqual({ foreground: "#871094", bold: false, italic: true });
    expect(scheme.attributes["java.instanceFinalField"]).toEqual({ foreground: "#871094", bold: true, italic: false });
    expect(scheme.attributes["java.instanceField"]).toEqual({ foreground: "#871094", bold: false, italic: false });
    expect(scheme.attributes.staticField).toEqual({ foreground: "#9876aa", bold: false, italic: true });
  });

  it("imports IntelliJ's reassigned local variable and parameter attributes", () => {
    const value = '<value><option name="EFFECT_COLOR" value="aa1122"/><option name="EFFECT_TYPE" value="2"/></value>';
    const { scheme } = parseIcls(
      `<scheme name="R"><attributes><option name="REASSIGNED_LOCAL_VARIABLE_ATTRIBUTES">${value}</option><option name="REASSIGNED_PARAMETER_ATTRIBUTES">${value}</option></attributes></scheme>`,
    );
    expect(scheme.attributes["java.reassignedLocal"]?.effectColor).toBe("#aa1122");
    expect(scheme.attributes["java.reassignedParameter"]?.effectColor).toBe("#aa1122");
  });

  it("reads colours written with a leading # or 0x, as IntelliJ does (#5619)", () => {
    // One Dark writes most of its values as `#rrggbb`.
    const { scheme } = parseIcls(`<scheme name="One" parent_scheme="Darcula"><colors>
      <option name="CARET_COLOR" value="#528bff"/>
      <option name="LINE_NUMBERS_COLOR" value="0x495162"/>
      </colors><attributes>
      <option name="DEFAULT_CLASS_NAME"><value><option name="FOREGROUND" value="#E5C07B"/></value></option>
      <option name="DEFAULT_KEYWORD"><value><option name="FOREGROUND" value="c678dd"/></value></option>
      <option name="DEFAULT_STRING"><value><option name="FOREGROUND" value="#98c37980"/></value></option>
      </attributes></scheme>`);
    const fg = (id: string) => scheme.attributes[id]?.foreground;
    expect(fg("caret")).toBe("#528bff");
    expect(fg("lineNumber")).toBe("#495162");
    expect(fg("className")).toBe("#e5c07b");
    expect(fg("keyword")).toBe("#c678dd");
    // No alpha in schemes here: an RRGGBBAA value is left out, with or without `#`.
    expect(fg("string")).toBeUndefined();
  });

  it("maps WebStorm's JavaScript and TypeScript keys to their page, TypeScript first, then JavaScript", () => {
    const { scheme, applied, skipped } = parseIcls(fixture("webstorm-darcula"));
    const fg = (id: string) => scheme.attributes[id]?.foreground;
    expect(scheme.attributes["javascript.keyword"]).toEqual({ foreground: "#e89c45", bold: false, italic: false });
    // Language Defaults keep the DEFAULT_* keys.
    expect(fg("keyword")).toBe("#cc7832");
    expect(fg("string")).toBe("#8bb770");
    // Global functions and instance methods have their own entries (a method's calls use its key).
    expect(fg("javascript.globalFunction")).toBe("#6dacff");
    expect(fg("javascript.instanceMethod")).toBe("#e06c75");
    expect(fg("javascript.functionDeclaration")).toBeUndefined();
    expect(fg("javascript.globalVariable")).toBe("#c678dd");
    expect(fg("javascript.exportedVariable")).toBe("#b07ad8");
    expect(fg("javascript.field")).toBe("#ef8a80");
    expect(fg("javascript.constant")).toBe("#c580ea");
    // JS.INTERFACE has its own entry; Class name falls back to the shared default.
    expect(fg("javascript.interface")).toBe("#6fa4e5");
    expect(fg("javascript.className")).toBeUndefined();
    expect(fg("javascript.docCommentTagValue")).toBe("#e5c07b");
    expect(fg("regexp")).toBe("#56b6c2");
    // Superseded keys and DEFAULT_SEMICOLON are counted as skipped.
    expect(scheme.attributes.operator).toEqual(DARCULA_ATTRIBUTES.operator);
    // The member function key no longer also sets the generic function call.
    expect([applied, skipped]).toEqual([12, 3]);
  });

  it("imports WebStorm's decorator and global keys into the JavaScript and TypeScript page (#4059)", () => {
    const opt = (name: string, value: string) =>
      `<option name="${name}"><value><option name="FOREGROUND" value="${value}"/><option name="FONT_TYPE" value="2"/></value></option>`;
    const { scheme } = parseIcls(
      `<scheme name="W"><attributes>${opt("TS.DECORATOR", "b3ae60")}${opt("JS.DECORATOR", "111111")}${opt(
        "TS.GLOBAL_VARIABLE",
        "c77dba",
      )}${opt("TS.GLOBAL_FUNCTION", "56a8f5")}${opt("TS.STATIC_MEMBER_FUNCTION", "cf8e6d")}</attributes></scheme>`,
    );
    expect(scheme.attributes["javascript.decorator"]).toEqual({ foreground: "#b3ae60", bold: false, italic: true });
    expect(scheme.attributes["javascript.globalVariable"]?.foreground).toBe("#c77dba");
    expect(scheme.attributes["javascript.globalFunction"]?.foreground).toBe("#56a8f5");
    expect(scheme.attributes["javascript.staticMethod"]).toEqual({ foreground: "#cf8e6d", bold: false, italic: true });
    // Other languages keep their own colours.
    expect(scheme.attributes.metadata).toBeUndefined();
  });

  it("imports WebStorm's interface, type alias and type parameter keys into their own entries (#5619)", () => {
    const opt = (name: string, value: string) =>
      `<option name="${name}"><value><option name="FOREGROUND" value="${value}"/></value></option>`;
    const { scheme } = parseIcls(
      `<scheme name="W"><attributes>${opt("TS.CLASS", "6fa4e5")}${opt("TS.INTERFACE", "4ec9b0")}${opt(
        "TS.TYPE.ALIAS",
        "b8d7a3",
      )}${opt("JS.TYPE_PARAMETER", "20999d")}</attributes></scheme>`,
    );
    const fg = (id: string) => scheme.attributes[id]?.foreground;
    expect(fg("javascript.className")).toBe("#6fa4e5");
    expect(fg("javascript.interface")).toBe("#4ec9b0");
    expect(fg("javascript.typeAlias")).toBe("#b8d7a3");
    expect(fg("javascript.typeParameter")).toBe("#20999d");
    expect(scheme.attributes.globalVariable).toBeUndefined();
  });

  it("colours TypeScript interfaces with the language default Interface name when no JS./TS. key does (#5619)", () => {
    const opt = (name: string, value: string) =>
      `<option name="${name}"><value><option name="FOREGROUND" value="${value}"/></value></option>`;
    const parse = (...options: string[]) =>
      parseIcls(`<scheme name="S"><attributes>${options.join("")}</attributes></scheme>`).scheme.attributes;
    // A Space Day–style scheme: DEFAULT_INTERFACE_NAME and JS.CLASS, no TS.* keys.
    const spaceDay = parse(opt("DEFAULT_INTERFACE_NAME", "ebcb8b"), opt("JS.CLASS", "8fa1b3"));
    expect(spaceDay["javascript.interface"]?.foreground).toBe("#ebcb8b");
    expect(spaceDay["javascript.className"]?.foreground).toBe("#8fa1b3");
    // An explicit interface key still wins over the default.
    const explicit = parse(opt("DEFAULT_INTERFACE_NAME", "ebcb8b"), opt("TS.INTERFACE", "4ec9b0"));
    expect(explicit["javascript.interface"]?.foreground).toBe("#4ec9b0");
  });

  it("maps IntelliJ's Java interface, abstract class, enum and type parameter keys (#6415)", () => {
    const opt = (name: string, value: string) =>
      `<option name="${name}"><value><option name="FOREGROUND" value="${value}"/></value></option>`;
    const parse = (...options: string[]) =>
      parseIcls(`<scheme name="J"><attributes>${options.join("")}</attributes></scheme>`).scheme.attributes;
    const all = parse(
      opt("CLASS_NAME_ATTRIBUTES", "000000"),
      opt("INTERFACE_NAME_ATTRIBUTES", "111111"),
      opt("ABSTRACT_CLASS_NAME_ATTRIBUTES", "222222"),
      opt("ENUM_NAME_ATTRIBUTES", "333333"),
      opt("TYPE_PARAMETER_NAME_ATTRIBUTES", "20999d"),
    );
    expect(all["java.interface"]?.foreground).toBe("#111111");
    expect(all["java.abstractClass"]?.foreground).toBe("#222222");
    expect(all["java.enum"]?.foreground).toBe("#333333");
    expect(all["java.typeParameter"]?.foreground).toBe("#20999d");
    // The default Interface name colours Java's interface until INTERFACE_NAME_ATTRIBUTES does, listed first or not.
    expect(parse(opt("DEFAULT_INTERFACE_NAME", "ebcb8b"))["java.interface"]?.foreground).toBe("#ebcb8b");
    const explicit = parse(opt("INTERFACE_NAME_ATTRIBUTES", "111111"), opt("DEFAULT_INTERFACE_NAME", "ebcb8b"));
    expect(explicit["java.interface"]?.foreground).toBe("#111111");
    expect(explicit.className?.foreground).toBe("#ebcb8b");
  });

  it("maps punctuation only from keys that do not spread one colour to other punctuation", () => {
    const opt = (name: string, c: string) =>
      `<option name="${name}"><value><option name="FOREGROUND" value="${c}"/></value></option>`;
    const parse = (...options: string[]) =>
      parseIcls(`<scheme name="P"><attributes>${options.join("")}</attributes></scheme>`);
    const separators = parse(
      opt("DEFAULT_SEMICOLON", "d56075"),
      opt("DEFAULT_COMMA", "111111"),
      opt("DEFAULT_DOT", "222222"),
    );
    expect(separators.scheme.attributes.operator).toBeUndefined();
    expect([separators.applied, separators.skipped]).toEqual([0, 3]);
    const braces = parse(opt("DEFAULT_BRACES", "333333"), opt("DEFAULT_PARENTHS", "444444"));
    expect(braces.scheme.attributes.operator?.foreground).toBe("#444444");
    const sign = parse(
      opt("DEFAULT_PARENTHS", "444444"),
      opt("DEFAULT_SEMICOLON", "d56075"),
      opt("DEFAULT_OPERATION_SIGN", "555555"),
    );
    expect(sign.scheme.attributes.operator?.foreground).toBe("#555555");
    expect([sign.applied, sign.skipped]).toEqual([1, 2]);
  });

  it.each(["", "<scheme", '<scheme name="A"><attributes></scheme>', "<nope>", '<html name="x"/>'])(
    "rejects malformed or non-scheme XML without mutating schemes: %s",
    (xml) => {
      const customs = importScheme({}, parseIcls(fixture("forest")).scheme).customs;
      const before = structuredClone(customs);
      expect(() => parseIcls(xml)).toThrow(SchemeParseError);
      expect(customs).toEqual(before);
    },
  );

  it("names what is wrong with a rejected file", () => {
    expect(() => parseIcls("<nope>")).toThrow(/not valid XML/);
    try {
      parseIcls('<html name="x"/>');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SchemeParseError);
      expect((error as Error).message).toMatch(/<scheme> element/);
    }
  });

  it("imports a real-world .xml scheme from Material Theme UI (#2714)", () => {
    const { scheme, applied, skipped } = parseIcls(fixture("material-darker", "xml"));
    expect(scheme.name).toBe("Material Darker");
    expect(scheme.parent).toBe("dark");
    expect(scheme.attributes.keyword).toEqual({ foreground: "#c792ea", bold: false, italic: true });
    expect(scheme.attributes.string?.foreground).toBe("#c3e88d");
    expect(scheme.attributes.lineComment).toEqual({ foreground: "#616161", bold: false, italic: true });
    expect(scheme.attributes.text).toEqual({ foreground: "#eeffff", background: "#212121" });
    expect(scheme.attributes.caret?.foreground).toBe("#ffcc00");
    expect(scheme.attributes.gutter?.background).toBe("#212121");
    expect(scheme.attributes.lineNumber?.foreground).toBe("#424242");
    expect(scheme.attributes.selection?.background).toBe("#353535");
    expect(scheme.attributes.consoleBackground?.background).toBe("#212121");
    expect([applied, skipped]).toEqual([13, 2]);
  });

  it.each([
    ["bom-utf8", "Bom Light"],
    ["declared-encoding", "Café Solar"],
  ] as const)("accepts the BOM and encoding-declaration variants of a scheme: %s", (name, schemeName) => {
    const { scheme } = parseIcls(fixture(name));
    expect(scheme.name).toBe(schemeName);
    expect(scheme.attributes.keyword?.foreground).toBe(name === "bom-utf8" ? "#1122ff" : "#cc7832");
    // Byte-order and encoding marks do not change what a scheme says.
    expect(parseIcls(`\uFEFF${fixture(name)}`).scheme).toEqual(scheme);
  });

  it("unwraps a scheme element from its settings export and names a scheme after its file (#2714)", () => {
    const { scheme } = parseIcls(fixture("one-dark-wrapped", "xml"));
    expect(scheme.name).toBe("Imported scheme");
    expect(scheme.attributes.keyword).toEqual({ foreground: "#c678dd", bold: true, italic: false });
    expect(scheme.attributes.text).toEqual({ foreground: "#abb2bf", background: "#282c34" });
    expect(parseIcls(fixture("one-dark-wrapped", "xml"), "One Dark").scheme.name).toBe("One Dark");
  });

  it("accepts a DOCTYPE prolog, which XML allows and old exporters emit (#2714)", () => {
    const { scheme } = parseIcls('<!DOCTYPE scheme SYSTEM "scheme.dtd"><scheme name="D"><colors/></scheme>');
    expect(scheme.name).toBe("D");
    expect(() => parseIcls('<!DOCTYPE scheme [<!ENTITY a "red">]><scheme name="x"/>')).not.toThrow();
  });

  it.each([
    ["0", undefined],
    ["1", "underline"],
    ["2", "wave"],
    ["3", "strikeout"],
    ["4", "boldUnderline"],
    ["5", "boldDotted"],
    ["6", undefined],
  ] as const)("imports IntelliJ effect type %s as %s", (code, effect) => {
    const { scheme } = parseIcls(`<scheme name="Effects"><attributes>
      <option name="DEFAULT_KEYWORD"><value><option name="EFFECT_COLOR" value="aa1122"/><option name="EFFECT_TYPE" value="${code}"/></value></option>
    </attributes></scheme>`);
    expect(scheme.attributes.keyword?.effect).toBe(effect);
  });

  it("imports no effect without an effect colour, which IntelliJ does not draw", () => {
    const { scheme } = parseIcls(`<scheme name="Effects"><attributes>
      <option name="DEFAULT_KEYWORD"><value><option name="FOREGROUND" value="112233"/><option name="EFFECT_TYPE" value="3"/></value></option>
    </attributes></scheme>`);
    expect(scheme.attributes.keyword).toEqual({ foreground: "#112233", bold: false, italic: false });
  });

  it("exports effects with IntelliJ's codes and a colour IntelliJ draws them in", () => {
    const { id, customs } = importScheme({}, parseIcls(fixture("forest")).scheme);
    const xml = exportIcls(id, customs, {
      keyword: { effect: "underline" },
      number: { effect: "strikeout", effectColor: "#aa1122" },
    });
    const effect = (name: string) => {
      const value = new DOMParser().parseFromString(xml, "application/xml").querySelector(`option[name="${name}"]`);
      const option = (key: string) => value?.querySelector(`option[name="${key}"]`)?.getAttribute("value");
      return [option("EFFECT_TYPE"), option("EFFECT_COLOR")];
    };
    expect(effect("DEFAULT_KEYWORD")).toEqual(["1", "aadd88"]);
    expect(effect("ERRORS_ATTRIBUTES")).toEqual(["2", "ff6655"]);
    expect(effect("DEFAULT_NUMBER")).toEqual(["3", "aa1122"]);
    const attrs = parseIcls(xml).scheme.attributes;
    expect(attrs.keyword).toMatchObject({ effect: "underline", effectColor: "#aadd88" });
    expect(attrs.error).toEqual({ effect: "wave", effectColor: "#ff6655" });
  });

  it("round trips the bold underline and the dotted line through IntelliJ's codes 4 and 5", () => {
    const { id, customs } = importScheme({}, parseIcls(fixture("forest")).scheme);
    const xml = exportIcls(id, customs, {
      keyword: { effect: "boldUnderline", effectColor: "#aa1122" },
      number: { effect: "boldDotted", effectColor: "#112233" },
    });
    const type = (name: string) =>
      new DOMParser()
        .parseFromString(xml, "application/xml")
        .querySelector(`option[name="${name}"] option[name="EFFECT_TYPE"]`)
        ?.getAttribute("value");
    expect([type("DEFAULT_KEYWORD"), type("DEFAULT_NUMBER")]).toEqual(["4", "5"]);
    const attrs = parseIcls(xml).scheme.attributes;
    expect(attrs.keyword).toMatchObject({ effect: "boldUnderline", effectColor: "#aa1122" });
    expect(attrs.number).toMatchObject({ effect: "boldDotted", effectColor: "#112233" });
  });

  it("exports no effect whose colour was cleared", () => {
    const { id, customs } = importScheme({}, parseIcls(fixture("forest")).scheme);
    const xml = exportIcls(id, customs, { error: { effectColor: CLEAR_COLOR } });
    expect(parseIcls(xml).scheme.attributes.error).toBeUndefined();
  });

  it("round trips the Islands Light doc comment tag underline", () => {
    const xml = exportIcls("light", {});
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const tag = doc.querySelector('option[name="DEFAULT_DOC_COMMENT_TAG"]');
    expect(tag?.querySelector('option[name="EFFECT_TYPE"]')?.getAttribute("value")).toBe("1");
    expect(tag?.querySelector('option[name="EFFECT_COLOR"]')?.getAttribute("value")).toBe("999999");
    const scheme = parseIcls(xml).scheme;
    expect(scheme.attributes.docCommentTag).toMatchObject({ effect: "underline", effectColor: "#999999" });
    const imported = parseIcls(exportIcls("custom-docs", { "custom-docs": scheme })).scheme;
    expect(imported.attributes.docCommentTag).toEqual(scheme.attributes.docCommentTag);
  });

  it("round trips language effects and exports none without changing shared state", () => {
    const scheme = parseIcls(`<scheme name="Effects"><attributes>
      <option name="JAVA_DOC_TAG"><value><option name="FOREGROUND" value="112233"/><option name="EFFECT_COLOR" value="abcdef"/><option name="EFFECT_TYPE" value="2"/></value></option>
    </attributes></scheme>`).scheme;
    const customs = { "custom-effects": scheme };
    const overrides = {
      keyword: { effect: "underline" as const },
      number: { effect: "none" as const, effectColor: "#ff0000" },
      "java.string": { effect: "strikeout" as const },
    };
    const before = structuredClone({ customs, overrides });
    const xml = exportIcls("custom-effects", customs, overrides);
    expect({ customs, overrides }).toEqual(before);
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    expect(doc.querySelector('option[name="DEFAULT_NUMBER"] option[name="EFFECT_TYPE"]')).toBeNull();
    const imported = parseIcls(xml).scheme;
    expect(imported.attributes["java.docCommentTag"]).toMatchObject({ effect: "wave", effectColor: "#abcdef" });
    expect(imported.attributes["java.string"]).toMatchObject({ effect: "strikeout" });
    expect(imported.attributes.number?.effect).toBeUndefined();
    const roundTrip = parseIcls(exportIcls("custom-effects", { "custom-effects": imported })).scheme;
    expect(roundTrip.attributes["java.docCommentTag"]).toEqual(imported.attributes["java.docCommentTag"]);
    expect(roundTrip.attributes["java.string"]).toEqual(imported.attributes["java.string"]);
  });

  it("imports IntelliJ's JSON keys onto the JSON page only", () => {
    const xml = `<scheme name="Json"><attributes>
      <option name="JSON.PROPERTY_KEY"><value><option name="FOREGROUND" value="112233"/></value></option>
      <option name="JSON.INVALID_ESCAPE"><value><option name="FOREGROUND" value="aa0000"/></value></option>
      <option name="JSON.COLON"><value><option name="FOREGROUND" value="334455"/></value></option>
      <option name="DEFAULT_KEYWORD"><value><option name="FOREGROUND" value="ff0000"/></value></option>
    </attributes></scheme>`;
    const attrs = parseIcls(xml).scheme.attributes;
    expect(attrs.jsonPropertyKey?.foreground).toBe("#112233");
    expect(attrs.jsonInvalidEscape?.foreground).toBe("#aa0000");
    expect(attrs.jsonColon?.foreground).toBe("#334455");
    expect(attrs.keyword?.foreground).toBe("#ff0000");
    const imported = importScheme({}, parseIcls(xml).scheme);
    const roundTrip = parseIcls(exportIcls(imported.id, imported.customs)).scheme.attributes;
    expect(roundTrip.jsonPropertyKey?.foreground).toBe("#112233");
  });

  it("imports PyCharm dot keys after shared defaults without inherited font effects", () => {
    const xml = `<scheme name="Python"><attributes>
      <option name="PY.KEYWORD"><value><option name="FOREGROUND" value="112233"/></value></option>
      <option name="DEFAULT_KEYWORD"><value><option name="FOREGROUND" value="ff0000"/><option name="FONT_TYPE" value="1"/><option name="EFFECT_TYPE" value="1"/></value></option>
      <option name="JAVA_KEYWORD"><value><option name="FOREGROUND" value="00ff00"/></value></option>
      <option name="PY.NESTED_FUNC_DEFINITION"><value><option name="FOREGROUND" value="223344"/></value></option>
      <option name="PY.DOC_COMMENT"><value><option name="FOREGROUND" value="334455"/><option name="EFFECT_TYPE" value="1"/></value></option>
      <option name="PY.STRING.B"><value><option name="FOREGROUND" value="445566"/><option name="FONT_TYPE" value="1"/></value></option>
      <option name="PY.BUILTIN_NAME"><value><option name="FOREGROUND" value="abcd"/></value></option>
    </attributes></scheme>`;
    const attrs = parseIcls(xml).scheme.attributes;
    // PY.KEYWORD styles Python only now; the shared keyword keeps DEFAULT_KEYWORD's value.
    expect(attrs.pyKeyword).toEqual({ foreground: "#112233", bold: false, italic: false, effect: "none" });
    expect(attrs.keyword).toEqual({ foreground: "#ff0000", bold: true, italic: false });
    expect(attrs.pyNestedFunction?.foreground).toBe("#223344");
    expect(attrs.pyDocstring?.foreground).toBe("#334455");
    expect(attrs.pyDocstring?.effect).toBe("none");
    expect(attrs.pyBytes?.foreground).toBe("#445566");
    expect(attrs.pyBytes?.bold).toBe(true);
    expect(attrs.pyBuiltin?.foreground).toBe("#00abcd");
    const imported = importScheme({}, parseIcls(xml).scheme);
    const roundTrip = parseIcls(exportIcls(imported.id, imported.customs)).scheme.attributes;
    expect(roundTrip.pyNestedFunction?.foreground).toBe("#223344");
    expect(roundTrip.pyBytes?.foreground).toBe("#445566");
  });

  it("round trips the Python identifier attributes independently", () => {
    const names = [
      ["pyLocalVariable", "101010"],
      ["pyGlobalVariable", "202020"],
      ["pyInstanceAttribute", "303030"],
      ["pyClassAttribute", "404040"],
      ["pyConstant", "505050"],
      ["pyProperty", "606060"],
      ["pyTypeParameter", "707070"],
    ] as const;
    const xml = `<scheme name="Python identifiers"><attributes>${names
      .map(
        ([id, value]) =>
          `<option name="OPENIDEA_${id}"><value><option name="FOREGROUND" value="${value}"/></value></option>`,
      )
      .join("")}</attributes></scheme>`;
    const { id, customs } = importScheme({}, parseIcls(xml).scheme);
    const attrs = parseIcls(exportIcls(id, customs)).scheme.attributes;
    for (const [name, value] of names) expect(attrs[name]?.foreground).toBe(`#${value}`);
  });

  it("imports PyCharm's function call, class, parameter and f-string keys and exports them by those keys", () => {
    const keys = [
      ["PY.FUNCTION_CALL", "pyFunctionCall", "d56075"],
      ["PY.CLASS_DEFINITION", "pyClassDefinition", "7bcbff"],
      ["PY.PARAMETER", "pyParameter", "101010"],
      ["PY.LOCAL_VARIABLE", "pyLocalVariable", "202020"],
      ["PY.TYPE_PARAMETER", "pyTypeParameter", "303030"],
      ["PY.INVALID_STRING_ESCAPE", "pyInvalidEscape", "404040"],
      ["PY.FSTRING_FRAGMENT_BRACES", "pyFString", "e89c45"],
      ["PY.FSTRING_FORMAT_SPEC_NUMBER", "pyFormat", "505050"],
    ] as const;
    const xml = `<scheme name="PyCharm" parent_scheme="Darcula"><attributes>${keys
      .map(
        ([key, , value]) =>
          `<option name="${key}"><value><option name="FOREGROUND" value="${value}"/></value></option>`,
      )
      .join("")}<option name="JS.GLOBAL_FUNCTION"><value><option name="FOREGROUND" value="6dacff"/></value></option>
    </attributes></scheme>`;
    const { scheme, skipped } = parseIcls(xml);
    expect(skipped).toBe(0);
    for (const [, id, value] of keys) expect(scheme.attributes[id]?.foreground).toBe(`#${value}`);
    // A WebStorm function colour goes to the JavaScript and TypeScript page; Python calls keep PyCharm's.
    expect(scheme.attributes["javascript.globalFunction"]?.foreground).toBe("#6dacff");
    expect(scheme.attributes.functionCall?.foreground).not.toBe("#6dacff");
    const { id, customs } = importScheme({}, scheme);
    const exported = exportIcls(id, customs);
    for (const [key] of keys) expect(exported).toContain(`name="${key}"`);
    expect(exported).not.toContain('name="PY.STRING.F"');
  });

  it("still reads Python attributes that earlier versions exported under OPENIDEA_ names", () => {
    const xml =
      '<scheme name="Old"><attributes><option name="OPENIDEA_pyFunctionCall"><value>' +
      '<option name="FOREGROUND" value="d56075"/></value></option></attributes></scheme>';
    expect(parseIcls(xml).scheme.attributes.pyFunctionCall?.foreground).toBe("#d56075");
  });

  it("imports the Python f-string colour", () => {
    const xml =
      '<scheme name="F"><attributes><option name="PY.STRING.F"><value>' +
      '<option name="FOREGROUND" value="808080"/></value></option></attributes></scheme>';
    const { id, customs } = importScheme({}, parseIcls(xml).scheme);
    expect(parseIcls(exportIcls(id, customs)).scheme.attributes.pyFString?.foreground).toBe("#808080");
  });

  it("takes what a Darcula-based scheme leaves out from Darcula, as IntelliJ does", () => {
    const { scheme, applied } = parseIcls(`<scheme name="Mine" parent_scheme="Darcula"><attributes>
      <option name="DEFAULT_KEYWORD"><value><option name="FOREGROUND" value="ff8800"/></value></option>
      <option name="ERRORS_ATTRIBUTES"><value/></option>
      <option name="DEFAULT_CONSTANT" baseAttributes="DEFAULT_IDENTIFIER"/>
    </attributes></scheme>`);
    expect(applied).toBe(1);
    expect(scheme.parent).toBe("dark");
    expect(scheme.attributes.text).toEqual({ foreground: "#a9b7c6", background: "#2b2b2b" });
    expect(scheme.attributes.string?.foreground).toBe("#6a8759");
    expect(scheme.attributes.keyword).toEqual({ foreground: "#ff8800", bold: false, italic: false });
    // An entry of its own, even an empty one, replaces Darcula's.
    expect(scheme.attributes.error).toBeUndefined();
    expect(scheme.attributes.constant).toBeUndefined();
    // The gutter keeps the editor's background, as in IntelliJ's new UI.
    expect(scheme.attributes.gutter).toBeUndefined();
    // Other parents keep the IDE's own base.
    expect(parseIcls('<scheme name="I" parent_scheme="Islands Dark"></scheme>').scheme.attributes).toEqual({});
  });

  it("imports the global variable colour", () => {
    const xml =
      '<scheme name="G" parent_scheme="Darcula"><attributes><option name="DEFAULT_GLOBAL_VARIABLE"><value>' +
      '<option name="FOREGROUND" value="9876aa"/><option name="FONT_TYPE" value="2"/></value></option></attributes></scheme>';
    expect(parseIcls(xml).scheme.attributes.globalVariable).toEqual({
      foreground: "#9876aa",
      bold: false,
      italic: true,
    });
  });

  it.each([
    ["Darcula", "ffffff", "light"],
    ["Default", "000000", "dark"],
    ["Other", "101820", "dark"],
    ["Other", "fefefe", "light"],
    ["", "0", "dark"],
  ])("maps parent %s and background %s to %s", (parent, bg, expected) => {
    expect(
      parseIcls(
        `<scheme name="Test" parent_scheme="${parent}"><attributes><option name="TEXT"><value><option name="BACKGROUND" value="${bg}"/></value></option></attributes></scheme>`,
      ).scheme.parent,
    ).toBe(expected);
  });

  it("ignores CSS injection on import and from edited settings", () => {
    const { scheme, applied, skipped } = parseIcls(
      '<scheme name="evil"><colors><option name="CARET_COLOR" value="fff;--bad:red"/></colors><attributes><option name="TEXT"><value><option name="BACKGROUND" value="fff}body{display:none"/></value></option></attributes></scheme>',
    );
    expect([applied, skipped]).toEqual([0, 2]);
    expect(scheme.attributes).toEqual({});
    const customs = {
      "custom-test": {
        name: "Test",
        parent: "dark",
        attributes: {
          keyword: { foreground: "red", background: "url(https://evil)", effectColor: "var(--bad)", effect: "wave" },
        },
      },
    };
    const valid = customSchemes(customs);
    expect(valid["custom-test"]?.attributes.keyword).toEqual({ effect: "wave" });
    const css = schemeCss("custom-test", undefined, null, valid);
    expect(css).not.toMatch(/evil|url\(|--bad/);
    expect(schemeCss("dark", { dark: { keyword: { foreground: "url(https://evil)" } } }, null)).not.toContain("evil");
  });

  it("keeps both, overwrites a custom, and never overwrites a built-in", () => {
    const parsed = parseIcls(fixture("forest")).scheme;
    const first = importScheme({}, parsed);
    const both = importScheme(first.customs, parsed);
    expect(both.customs[both.id]?.name).toBe("Forest & Moss (2)");
    const third = importScheme(both.customs, parsed);
    expect(third.customs[third.id]?.name).toBe("Forest & Moss (3)");
    const overwrite = importScheme(both.customs, { ...parsed, parent: "light" }, true);
    expect(overwrite.id).toBe(first.id);
    expect(overwrite.customs[first.id]?.parent).toBe("light");
    const builtin = importScheme({}, { ...parsed, name: SCHEMES[0]!.name }, true);
    expect(builtin.customs[builtin.id]?.name).toBe(`${SCHEMES[0]!.name} (2)`);
    expect(SCHEMES.some((s) => s.id === builtin.id)).toBe(false);
  });

  it("uses imported values under either theme, overrides them, and falls back after deletion", () => {
    const { id, customs } = importScheme({}, parseIcls(fixture("forest")).scheme);
    const overrides = { [id]: { keyword: { foreground: "#abcdef" } } };
    for (const theme of ["light", "dark"]) {
      const root = document.createElement("div");
      root.dataset.theme = theme;
      const css = schemeCss(id, overrides, root, customs);
      expect(css).toContain("--bg-editor: #18281e !important");
      expect(css.indexOf("--syn-keyword: #abcdef")).toBeGreaterThan(css.indexOf("--syn-keyword: #aadd88"));
      expect(css).toContain('.cm-editor[data-language="Java"]');
      expect(effectiveScheme("theme-default", root, customs)).toBe(theme);
      const deleted = deleteScheme(customs, overrides, id, id);
      expect(deleted).toEqual({ customs: {}, overrides: {}, selected: "theme-default" });
      expect(effectiveScheme(id, root, deleted.customs)).toBe(theme);
      expect(schemeCss(deleted.selected, deleted.overrides, root, deleted.customs)).toBe(languageDefaultsCss(theme));
      expect(deleteScheme(customs, overrides, "light", id).selected).toBe("light");
    }
  });

  it.each(["forest", "daylight"])("exports visible values and re-imports %s with overrides", (name) => {
    const { id, customs } = importScheme({}, parseIcls(fixture(name)).scheme);
    const override = {
      keyword: { foreground: "#123456", bold: false, italic: true },
      error: { effectColor: "#aa1122" },
    };
    const xml = exportIcls(id, customs, override);
    const imported = parseIcls(xml).scheme;
    expect(imported.name).toBe(customs[id]!.name);
    expect(imported.parent).toBe(customs[id]!.parent);
    expect(imported.attributes.keyword).toEqual(override.keyword);
    expect(imported.attributes.text).toEqual(customs[id]!.attributes.text);
    expect(imported.attributes.error?.effectColor).toBe("#aa1122");
  });

  it("exports shorthand colors as full RGB", () => {
    const { id, customs } = importScheme({}, parseIcls(fixture("forest")).scheme);
    expect(
      parseIcls(exportIcls(id, customs, { keyword: { foreground: "#abc" } })).scheme.attributes.keyword?.foreground,
    ).toBe("#aabbcc");
  });

  it("round trips custom settings and lists them without changing built-ins", () => {
    const { id, customs } = importScheme({}, parseIcls(fixture("forest")).scheme);
    const settings = validateSettings(
      JSON.parse(
        JSON.stringify({
          editor: {
            customSchemes: customs,
            colorScheme: id,
            colorOverrides: { [id]: { string: { foreground: "#123456" } } },
          },
        }),
      ),
    );
    expect(settings.editor.customSchemes).toEqual(customs);
    expect(settings.editor.colorScheme).toBe(id);
    expect(listSchemes(customs).at(-1)?.name).toBe("Forest & Moss");
    expect(listSchemes(customs)).toHaveLength(SCHEMES.length + 1);
    expect(isClientSetting("editor.customSchemes")).toBe(true);
    const previous = useProject.getState().settings;
    try {
      useProject.setState({ settings: settings as Settings });
      const items = colorSchemeItems(id);
      expect(items.find((s) => "id" in s && s.id === `scheme.${id}`)).toMatchObject({
        label: "Forest & Moss",
        checked: true,
      });
      expect(items.find((s) => "id" in s && s.id === "scheme.theme-default")).toMatchObject({ checked: false });
    } finally {
      useProject.setState({ settings: previous });
    }
  });
});

describe("annotation colour (#6108)", () => {
  const opt = (name: string, value: string) =>
    `<option name="${name}"><value><option name="FOREGROUND" value="${value}"/></value></option>`;
  const scheme = (parent: string | null, ...options: string[]) =>
    parseIcls(
      `<scheme name="A"${parent ? ` parent_scheme="${parent}"` : ""}><attributes>${options.join("")}</attributes></scheme>`,
    ).scheme;

  it.each([
    ["Default", "#808000"],
    ["Darcula", "#bbb529"],
  ])("keeps %s's own annotation colour when the file only changes DEFAULT_METADATA", (parent, colour) => {
    // IntelliJ shows Java annotations with the parent's ANNOTATION_NAME_ATTRIBUTES, not the file's default.
    expect(scheme(parent, opt("DEFAULT_METADATA", "1d8711")).attributes.metadata?.foreground).toBe(colour);
  });

  it("takes the file's annotation key over its DEFAULT_METADATA", () => {
    const s = scheme("Default", opt("DEFAULT_METADATA", "1d8711"), opt("ANNOTATION_NAME_ATTRIBUTES", "9e880d"));
    expect(s.attributes.metadata?.foreground).toBe("#9e880d");
  });

  it("uses DEFAULT_METADATA without a bundled parent", () => {
    expect(scheme(null, opt("DEFAULT_METADATA", "1d8711")).attributes.metadata?.foreground).toBe("#1d8711");
  });

  it("exports the annotation colour under the annotation key, so it survives a re-import", () => {
    const imported = scheme("Default", opt("ANNOTATION_NAME_ATTRIBUTES", "9e880d"));
    const xml = exportIcls("custom-a", { "custom-a": imported });
    expect(xml).toContain('<option name="ANNOTATION_NAME_ATTRIBUTES">');
    expect(parseIcls(xml).scheme.attributes.metadata?.foreground).toBe("#9e880d");
  });
});
