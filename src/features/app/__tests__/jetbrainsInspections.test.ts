import { expect, it } from "vitest";
import { parseJetBrainsInspections } from "../jetbrainsInspections";

const strict =
  '<profile version="1.0">' +
  '<option name="myName" value="Strict" />' +
  '<inspection_tool class="PyAbstractClassInspection" enabled="true" level="ERROR" enabled_by_default="true" />' +
  '<inspection_tool class="PyMethodMayBeStaticInspection" enabled="false" level="WEAK WARNING" enabled_by_default="false" />' +
  '<inspection_tool class="PyPep8Inspection" enabled="true" level="WEAK WARNING" enabled_by_default="true">' +
  '<option name="ignoredErrors"><list><option value="E501" /><option value="W5" /></list></option>' +
  "</inspection_tool>" +
  '<inspection_tool class="SpellCheckingInspection" enabled="true" level="INFORMATION" enabled_by_default="true">' +
  '<scope name="Tests" level="TYPO" enabled="false" />' +
  '<option name="processCode" value="false" /><option name="processLiterals" value="true" />' +
  "</inspection_tool>" +
  '<inspection_tool class="PyUnresolvedReferencesInspection" enabled="false" level="WARNING" enabled_by_default="false" />' +
  '<inspection_tool class="PyRedundantOverrideInspection" enabled="true" level="MY_SEVERITY" enabled_by_default="true" />' +
  '<inspection_tool class="MavenDuplicateDependenciesInspection" enabled="true" level="ERROR" enabled_by_default="true" />' +
  '<inspection_tool class="MarkdownOutdatedTableOfContents" enabled="false" level="WARNING" enabled_by_default="false" />' +
  '<inspection_tool class="MarkdownMissingHeaderSpace" enabled="true" level="ERROR" enabled_by_default="true" />' +
  '<inspection_tool class="MarkdownTablePipeInCodeSpan" enabled="false" level="WARNING" enabled_by_default="false" />' +
  '<inspection_tool class="MarkdownLinkDestinationWithSpaces" enabled="false" level="WARNING" enabled_by_default="false" />' +
  '<inspection_tool class="MarkdownUnusedLinkDefinition" enabled="false" level="WARNING" enabled_by_default="false" />' +
  '<inspection_tool class="MarkdownDuplicateLinkDefinition" enabled="true" level="ERROR" enabled_by_default="true" />' +
  '<inspection_tool class="MarkdownUnresolvedLinkLabel" enabled="false" level="WARNING" enabled_by_default="false" />' +
  "</profile>";

it("turns a named profile into an IDE-level copy, and lists what has no counterpart", () => {
  const result = parseJetBrainsInspections({ "inspection/Strict.xml": strict, "inspection/bad.xml": "<oops" }, {});
  expect(result.writes).toEqual([
    [
      "inspections.ideProfiles",
      {
        strict: {
          name: "Strict",
          overrides: {
            "builtin:python-abstract-method": { enabled: true, severity: "error" },
            "builtin:python-method-may-be-static": { enabled: false, severity: "weakWarning" },
            "lsp:ruff:E501": { enabled: false },
            "lsp:pylsp:E501": { enabled: false },
            "builtin:spelling": {
              enabled: true,
              severity: "none",
              options: { processCode: false, processLiterals: true },
            },
            // The custom severity is left out; the inspection still turns on.
            "builtin:python-redundant-override": { enabled: true },
            "builtin:maven-duplicate-dependencies": { enabled: true, severity: "error" },
            "builtin:markdown-outdated-toc": { enabled: false, severity: "warning" },
            "builtin:markdown-header-space": { enabled: true, severity: "error" },
            "builtin:markdown-pipe-in-code-span": { enabled: false, severity: "warning" },
            "builtin:markdown-link-spaces": { enabled: false, severity: "warning" },
            "builtin:markdown-unused-link-definition": { enabled: false, severity: "warning" },
            "builtin:markdown-duplicate-link-definition": { enabled: true, severity: "error" },
            "builtin:markdown-unresolved-link-label": { enabled: false, severity: "warning" },
          },
        },
      },
    ],
  ]);
  expect(result.profiles).toEqual([{ name: "Strict", count: 13, id: "ide:strict", replaces: false }]);
  expect(result.unmapped).toEqual([
    "PyPep8Inspection: W5",
    "SpellCheckingInspection (Tests)",
    "PyUnresolvedReferencesInspection",
    "PyRedundantOverrideInspection (MY_SEVERITY)",
  ]);
  expect(result.invalid).toEqual(["bad.xml"]);
});

it("merges Default into the Default profile and replaces an earlier import by name", () => {
  const current = {
    default: { "builtin:sql": { enabled: false }, "builtin:spelling": { enabled: true } },
    ideProfiles: { strict: { name: "Strict", overrides: { "builtin:sql": { enabled: false } } } },
  };
  const def =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="SpellCheckingInspection" enabled="false" level="TYPO" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": def, "inspection/Strict.xml": strict }, current);
  expect(result.profiles.map((p) => [p.name, p.replaces])).toEqual([
    ["Default", undefined],
    ["Strict", true],
  ]);
  const writes = Object.fromEntries(result.writes);
  expect(writes["inspections.default"]).toEqual({
    "builtin:sql": { enabled: false },
    "builtin:spelling": { enabled: false, severity: "typo" },
  });
  const customs = writes["inspections.ideProfiles"] as Record<string, { overrides: object }>;
  expect(Object.keys(customs)).toEqual(["strict"]);
  expect(customs.strict!.overrides).not.toHaveProperty("builtin:sql");
});

it("carries the unresolved TOML reference inspection over to version catalogs", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="TomlUnresolvedReference" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:gradle-catalog-unresolved-reference": { enabled: false, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the redundant boolean check and its options over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PySimplifyBooleanCheckInspection" enabled="false" level="ERROR" enabled_by_default="false">' +
    '<option name="ignoreComparisonToZero" value="false" />' +
    "</inspection_tool></profile>";
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-simplify-boolean-check": {
      enabled: false,
      severity: "error",
      options: { ignoreComparisonToZero: false },
    },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the assignment to a loop or with parameter inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyAssignmentToLoopOrWithParameterInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-assignment-to-loop-or-with-parameter": { enabled: true, severity: "weakWarning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the single quoted docstring inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PySingleQuotedDocstringInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-single-quoted-docstring": { enabled: true, severity: "weakWarning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the unnecessary backslash inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyUnnecessaryBackslashInspection" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-unnecessary-backslash": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the missing or empty docstring inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyMissingOrEmptyDocstringInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-missing-docstring": { enabled: true, severity: "weakWarning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the Python redundant semicolon inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyTrailingSemicolonInspection" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-trailing-semicolon": { enabled: false, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the method first argument assignment inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyMethodFirstArgAssignmentInspection" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-method-first-arg-assignment": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the chained comparisons inspection and its option over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyChainedComparisonsInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true">' +
    '<option name="ignoreConstantInTheMiddle" value="true" />' +
    "</inspection_tool></profile>";
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-chained-comparisons": {
      enabled: true,
      severity: "weakWarning",
      options: { ignoreConstantInTheMiddle: true },
    },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the redundant parentheses inspection and its options over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyRedundantParenthesesInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true">' +
    '<option name="myIgnorePercOperator" value="true" />' +
    '<option name="myIgnoreTupleInReturn" value="false" />' +
    '<option name="myIgnoreEmptyBaseClasses" value="true" />' +
    "</inspection_tool></profile>";
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-redundant-parentheses": {
      enabled: true,
      severity: "weakWarning",
      options: {
        myIgnorePercOperator: true,
        myIgnoreTupleInReturn: false,
        myIgnoreEmptyBaseClasses: true,
      },
    },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the dictionary creation inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyDictCreationInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-dict-creation": { enabled: true, severity: "weakWarning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the shadowing builtins inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyShadowingBuiltinsInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-shadowing-builtins": { enabled: true, severity: "weakWarning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the incorrect URL arguments inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="DjangoUrlArgumentsInspection" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:django-url-arguments": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the operator assignment inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="ReplaceAssignmentWithOperatorAssignmentJS" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:js-operator-assignment": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the arrow function braces inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="JSArrowFunctionBracesCanBeRemoved" enabled="true" level="INFORMATION" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:js-arrow-function-braces": { enabled: true, severity: "none" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the duplicate alternation branch inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="RegExpDuplicateAlternationBranch" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:regexp-duplicate-alternation-branch": { enabled: false, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the empty alternation branch inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="RegExpEmptyAlternationBranch" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:regexp-empty-alternation-branch": { enabled: false, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the duplicate character in class inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="RegExpDuplicateCharacterInClass" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:regexp-duplicate-character-in-class": { enabled: false, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the consecutive spaces inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="RegExpRepeatedSpace" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:regexp-repeated-space": { enabled: false, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the simplifiable regular expression inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="RegExpSimplifiable" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:regexp-simplifiable": { enabled: false, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the suspicious back reference inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="RegExpSuspiciousBackref" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:regexp-suspicious-back-reference": { enabled: false, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the single character alternation inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="RegExpSingleCharAlternation" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:regexp-single-char-alternation": { enabled: false, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the unnecessary non-capturing group inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="RegExpUnnecessaryNonCapturingGroup" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:regexp-unnecessary-non-capturing-group": { enabled: false, severity: "warning" },
  });
});

it("carries the redundant character escape inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="RegExpRedundantEscape" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:regexp-redundant-escape": { enabled: false, severity: "warning" },
  });
});

it("carries the octal escape inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="RegExpOctalEscape" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:regexp-octal-escape": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the unexpected anchor inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="RegExpUnexpectedAnchor" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:regexp-unexpected-anchor": { enabled: false, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the string concatenation template inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="JSStringConcatenationToES6Template" enabled="true" level="INFORMATION" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:js-string-concatenation-template": { enabled: true, severity: "none" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the Django close tag and broken line comment inspections over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="DjangoCloseTagInspection" enabled="false" level="WARNING" enabled_by_default="false" />' +
    '<inspection_tool class="DjangoBrokenLineCommentInspection" enabled="true" level="ERROR" enabled_by_default="true" />' +
    "</profile>";
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:django-close-tag": { enabled: false, severity: "warning" },
    "builtin:django-broken-line-comment": { enabled: true, severity: "error" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the Django block name inspections over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="DuplicatedBlockNamesInspection" enabled="true" level="WARNING" enabled_by_default="true" />' +
    '<inspection_tool class="EndBlockNamesInspection" enabled="false" level="WARNING" enabled_by_default="false" />' +
    "</profile>";
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:django-duplicated-block-names": { enabled: true, severity: "warning" },
    "builtin:django-end-block-names": { enabled: false, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the extends tag position inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="ExtendsTagPositionInspection" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:django-extends-tag-position": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the Django comparison whitespace inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="DjangoRelationInspection" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:django-comparison-whitespace": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the unresolved static reference inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="DjangoUnresolvedStaticReferenceInspection" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:django-unresolved-static-reference": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the unloaded Django tag and filter inspections over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="DjangoUnresolvedTagInspection" enabled="true" level="WARNING" enabled_by_default="true" />' +
    '<inspection_tool class="DjangoUnresolvedFilterInspection" enabled="false" level="WARNING" enabled_by_default="false" />' +
    "</profile>";
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:django-unloaded-tag": { enabled: true, severity: "warning" },
    "builtin:django-unloaded-filter": { enabled: false, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the comparison with None inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyComparisonWithNoneInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true" />' +
    "</profile>";
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-comparison-with-none": { enabled: true, severity: "weakWarning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the list creation inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyListCreationInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true" />' +
    "</profile>";
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-list-creation": { enabled: true, severity: "weakWarning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the incorrect docstring inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyIncorrectDocstringInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true" />' +
    "</profile>";
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-incorrect-docstring": { enabled: true, severity: "weakWarning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the nested decorators inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyNestedDecoratorsInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-nested-decorators": { enabled: true, severity: "weakWarning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the augment assignment inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyAugmentAssignmentInspection" enabled="true" level="WEAK WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-augment-assignment": { enabled: true, severity: "weakWarning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the decorator outside class inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyDecoratorInspection" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-decorator-outside-class": { enabled: true, severity: "warning" },
  });
});

it("carries the mutable default argument inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyDefaultArgumentInspection" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-default-argument": { enabled: true, severity: "warning" },
  });
});

it("carries the division by zero inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyDivisionByZeroInspection" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:python-division-by-zero": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the lowercase 'long' suffix inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="LongLiteralsEndingWithLowercaseL" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toMatchObject({
    "builtin:java-long-literal-lowercase-l": { enabled: false },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the unnecessary label on break statement inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="UnnecessaryLabelOnBreakStatementInspection" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:java-unnecessary-label-on-break-statement": { enabled: true, severity: "warning" },
  });
});

it("carries the C-style array declaration inspection and its option over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="CStyleArrayDeclaration" enabled="true" level="WEAK WARNING" enabled_by_default="true">' +
    '<option name="ignoreVariables" value="true" /></inspection_tool></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:java-c-style-array-declaration": {
      enabled: true,
      severity: "weakWarning",
      options: { ignoreVariables: true },
    },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the unnecessary semicolon inspection and its option over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="UnnecessarySemicolon" enabled="true" level="WEAK WARNING" enabled_by_default="true">' +
    '<option name="ignoreAfterEnumConstants" value="true" /></inspection_tool></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:java-unnecessary-semicolon": {
      enabled: true,
      severity: "weakWarning",
      options: { ignoreAfterEnumConstants: true },
    },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the unnecessary stop statement inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PhpUnnecessaryStopStatementInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:php-unnecessary-stop-statement": { enabled: true, severity: "weakWarning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the obsolete tag inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="HtmlDeprecatedTag" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:html-deprecated-tag": { enabled: false, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the duplicate id inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="XmlDuplicatedId" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:html-duplicate-id": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the missing closing tag inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="HtmlMissingClosingTag" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:html-missing-closing-tag": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the required alt attribute inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="HtmlRequiredAltAttribute" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:html-required-alt-attribute": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the multiple variables in one declaration inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="MultipleVariablesInDeclarationInspection" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:java-multiple-variables-in-declaration": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the YAML recursive alias inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="YAMLRecursiveAlias" enabled="true" level="ERROR" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:yaml-recursive-alias": { enabled: true, severity: "error" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the traditional array literal inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PhpTraditionalSyntaxArrayLiteralInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:php-traditional-array-literal": { enabled: true, severity: "weakWarning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the trailing spaces in property inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="TrailingSpacesInProperty" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:properties-trailing-spaces": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the incomplete property inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="IncompleteProperty" enabled="false" level="ERROR" enabled_by_default="false"><suffixes>en,fr</suffixes></inspection_tool></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:properties-incomplete": { enabled: false, severity: "error" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the for loop replaceable by while inspection and its option over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="ForLoopReplaceableByWhile" enabled="true" level="WARNING" enabled_by_default="true">' +
    '<option name="m_ignoreLoopsWithoutConditions" value="false" />' +
    "</inspection_tool></profile>";
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:java-for-loop-replaceable-by-while": {
      enabled: true,
      severity: "warning",
      options: { m_ignoreLoopsWithoutConditions: false },
    },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the unnecessary code block inspection and its option over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="UnnecessaryBlockStatementInspection" enabled="true" level="INFORMATION" enabled_by_default="true">' +
    '<option name="ignoreSwitchBranches" value="true" />' +
    "</inspection_tool></profile>";
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:java-unnecessary-block-statement": {
      enabled: true,
      severity: "none",
      options: { ignoreSwitchBranches: true },
    },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the multiple variables in one declaration options over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="MultipleVariablesInDeclarationInspection" enabled="true" level="INFORMATION" enabled_by_default="true">' +
    '<option name="ignoreForLoopDeclarations" value="false" />' +
    "</inspection_tool></profile>";
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:java-multiple-variables-in-declaration": {
      enabled: true,
      severity: "none",
      options: { ignoreForLoopDeclarations: false },
    },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the extra closing tag inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="HtmlExtraClosingTag" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:html-extra-closing-tag": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the required title element inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="HtmlRequiredTitleElement" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:html-required-title-element": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the unnecessary double quotes inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PhpUnnecessaryDoubleQuotesInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:php-unnecessary-double-quotes": { enabled: true, severity: "weakWarning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the empty element content inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="CheckTagEmptyBody" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:xml-empty-tag-body": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the redundant measure unit inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="CssRedundantUnit" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toMatchObject({
    "builtin:css-redundant-unit": { enabled: false },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the misplaced @import inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="CssInvalidImport" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toMatchObject({
    "builtin:css-misplaced-import": { enabled: false },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the overwritten property inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="CssOverwrittenProperties" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toMatchObject({
    "builtin:css-overwritten-property": { enabled: false },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the missing generic font family inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="CssNoGenericFontName" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toMatchObject({
    "builtin:css-generic-font-family": { enabled: false },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the isset nested access inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PhpIssetCanCheckNestedAccessDirectlyInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:php-isset-nested-access": { enabled: true, severity: "weakWarning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the default not last case in switch inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="DefaultNotLastCaseInSwitchInspection" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:java-default-not-last-case-in-switch": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the array push with one element inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PhpArrayPushWithOneElementInspection" enabled="true" level="WEAK WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:php-array-push-single-element": { enabled: true, severity: "weakWarning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the YAML incompatible types inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="YAMLIncompatibleTypes" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:yaml-incompatible-types": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the missorted modifiers inspection and its options over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="MissortedModifiers" enabled="true" level="INFORMATION" enabled_by_default="true">' +
    '<option name="m_requireAnnotationsFirst" value="false" />' +
    '<option name="typeUseWithType" value="true" />' +
    "</inspection_tool></profile>";
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:java-missorted-modifiers": {
      enabled: true,
      severity: "none",
      options: { m_requireAnnotationsFirst: false },
    },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the text label in switch statement inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="TextLabelInSwitchStatement" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:java-text-label-in-switch-statement": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the empty tag inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="CheckEmptyScriptTag" enabled="true" level="WARNING" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:html-empty-self-closing-tag": { enabled: true, severity: "warning" },
  });
  expect(result.unmapped).toEqual([]);
});

it("carries the unnecessary else branch inspection over", () => {
  const xml =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PhpUnnecessaryElseBranchInspection" enabled="true" level="INFORMATION" enabled_by_default="true" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": xml }, {});
  expect(Object.fromEntries(result.writes)["inspections.default"]).toEqual({
    "builtin:php-unnecessary-else-branch": { enabled: true, severity: "none" },
  });
  expect(result.unmapped).toEqual([]);
});
