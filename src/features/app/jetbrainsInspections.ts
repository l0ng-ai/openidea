/**
 * JetBrains inspection profiles (`inspection/*.xml`) → OpenIDEA's. `Default` updates the
 * `Default` profile; any other profile becomes an IDE-level copy of the same name. Only
 * inspections OpenIDEA has a counterpart for are carried over; the rest are listed.
 */
import {
  BUILTIN_INSPECTIONS,
  customProfileId,
  CUCUMBER_UNDEFINED_STEP_INSPECTION,
  GRADLE_CATALOG_REFERENCE_INSPECTION,
  HTML_REQUIRED_ALT_ATTRIBUTE_INSPECTION,
  JAVA_C_STYLE_ARRAY_DECLARATION_INSPECTION,
  JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_INSPECTION,
  JAVA_LONG_LITERAL_LOWERCASE_L_INSPECTION,
  JAVA_MISSORTED_MODIFIERS_INSPECTION,
  HTML_EXTRA_CLOSING_TAG_INSPECTION,
  HTML_REQUIRED_TITLE_ELEMENT_INSPECTION,
  CSS_GENERIC_FONT_FAMILY_INSPECTION,
  CSS_MISPLACED_IMPORT_INSPECTION,
  CSS_OVERWRITTEN_PROPERTY_INSPECTION,
  CSS_REDUNDANT_UNIT_INSPECTION,
  HTML_DEPRECATED_TAG_INSPECTION,
  HTML_DUPLICATE_ID_INSPECTION,
  HTML_EMPTY_SELF_CLOSING_TAG_INSPECTION,
  HTML_MISSING_CLOSING_TAG_INSPECTION,
  JAVA_SERIAL_VERSION_INSPECTION,
  JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_INSPECTION,
  JAVA_UNNECESSARY_BLOCK_STATEMENT_INSPECTION,
  JAVA_UNNECESSARY_SEMICOLON_INSPECTION,
  JS_ARROW_FUNCTION_BRACES_INSPECTION,
  JS_OPERATOR_ASSIGNMENT_INSPECTION,
  JS_STRING_CONCATENATION_INSPECTION,
  MARKDOWN_HEADER_SPACE_INSPECTION,
  MARKDOWN_PIPE_IN_CODE_SPAN_INSPECTION,
  MARKDOWN_LINK_SPACES_INSPECTION,
  MARKDOWN_DUPLICATE_LINK_DEFINITION_INSPECTION,
  MARKDOWN_OUTDATED_TOC_INSPECTION,
  MARKDOWN_UNRESOLVED_LINK_LABEL_INSPECTION,
  MARKDOWN_UNUSED_LINK_DEFINITION_INSPECTION,
  MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION,
  PHP_TRADITIONAL_ARRAY_LITERAL_INSPECTION,
  PROPERTIES_INCOMPLETE_INSPECTION,
  PROPERTIES_TRAILING_SPACES_INSPECTION,
  PHP_UNNECESSARY_DOUBLE_QUOTES_INSPECTION,
  PHP_UNNECESSARY_ELSE_BRANCH_INSPECTION,
  PHP_ISSET_NESTED_ACCESS_INSPECTION,
  PHP_ARRAY_PUSH_SINGLE_ELEMENT_INSPECTION,
  PYTHON_REQUIREMENTS_INSPECTION,
  REGEXP_DUPLICATE_BRANCH_INSPECTION,
  REGEXP_EMPTY_ALTERNATION_BRANCH_INSPECTION,
  REGEXP_REPEATED_SPACE_INSPECTION,
  REGEXP_DUPLICATE_CHARACTER_INSPECTION,
  REGEXP_SUSPICIOUS_BACK_REFERENCE_INSPECTION,
  REGEXP_OCTAL_ESCAPE_INSPECTION,
  REGEXP_SINGLE_CHAR_ALTERNATION_INSPECTION,
  REGEXP_UNNECESSARY_NON_CAPTURING_GROUP_INSPECTION,
  REGEXP_REDUNDANT_ESCAPE_INSPECTION,
  REGEXP_SIMPLIFIABLE_INSPECTION,
  REGEXP_UNEXPECTED_ANCHOR_INSPECTION,
  SPELLING_INSPECTION,
  YAML_RECURSIVE_ALIAS_INSPECTION,
  YAML_INCOMPATIBLE_TYPES_INSPECTION,
  XML_EMPTY_TAG_BODY_INSPECTION,
  newProfileKey,
  validateInspections,
  type CustomProfiles,
  type InspectionLevel,
  type InspectionOverride,
} from "@/platform/inspections";

/** JetBrains inspection short name → OpenIDEA inspection id. */
const BY_SHORT_NAME = new Map<string, string>([
  ["SpellCheckingInspection", SPELLING_INSPECTION],
  ["PyPackageRequirementsInspection", PYTHON_REQUIREMENTS_INSPECTION],
  ["SerializableHasSerialVersionUIDField", JAVA_SERIAL_VERSION_INSPECTION],
  ["ForLoopReplaceableByWhile", JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_INSPECTION],
  ["LongLiteralsEndingWithLowercaseL", JAVA_LONG_LITERAL_LOWERCASE_L_INSPECTION],
  // JetBrains profiles store the shortName, while the auto-map below only generates `MissortedModifiersInspection`.
  ["MissortedModifiers", JAVA_MISSORTED_MODIFIERS_INSPECTION],
  // The short name does not end in "Inspection", so the `${suppressId}Inspection` mapping below misses it.
  ["TextLabelInSwitchStatement", JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_INSPECTION],
  ["CStyleArrayDeclaration", JAVA_C_STYLE_ARRAY_DECLARATION_INSPECTION],
  ["UnnecessarySemicolon", JAVA_UNNECESSARY_SEMICOLON_INSPECTION],
  // Its suppressId is UnnecessaryCodeBlock while the profile names the class UnnecessaryBlockStatementInspection
  // (shortName UnnecessaryBlockStatement), so the `${suppressId}Inspection` mapping below does not match it.
  ["UnnecessaryBlockStatementInspection", JAVA_UNNECESSARY_BLOCK_STATEMENT_INSPECTION],
  ["UnnecessaryBlockStatement", JAVA_UNNECESSARY_BLOCK_STATEMENT_INSPECTION],
  ["JSArrowFunctionBracesCanBeRemoved", JS_ARROW_FUNCTION_BRACES_INSPECTION],
  ["ReplaceAssignmentWithOperatorAssignmentJS", JS_OPERATOR_ASSIGNMENT_INSPECTION],
  ["JSStringConcatenationToES6Template", JS_STRING_CONCATENATION_INSPECTION],
  ["RegExpDuplicateAlternationBranch", REGEXP_DUPLICATE_BRANCH_INSPECTION],
  ["RegExpEmptyAlternationBranch", REGEXP_EMPTY_ALTERNATION_BRANCH_INSPECTION],
  ["RegExpRepeatedSpace", REGEXP_REPEATED_SPACE_INSPECTION],
  ["RegExpDuplicateCharacterInClass", REGEXP_DUPLICATE_CHARACTER_INSPECTION],
  ["RegExpSuspiciousBackref", REGEXP_SUSPICIOUS_BACK_REFERENCE_INSPECTION],
  ["RegExpOctalEscape", REGEXP_OCTAL_ESCAPE_INSPECTION],
  ["RegExpSingleCharAlternation", REGEXP_SINGLE_CHAR_ALTERNATION_INSPECTION],
  ["RegExpUnnecessaryNonCapturingGroup", REGEXP_UNNECESSARY_NON_CAPTURING_GROUP_INSPECTION],
  ["RegExpRedundantEscape", REGEXP_REDUNDANT_ESCAPE_INSPECTION],
  ["RegExpSimplifiable", REGEXP_SIMPLIFIABLE_INSPECTION],
  ["RegExpUnexpectedAnchor", REGEXP_UNEXPECTED_ANCHOR_INSPECTION],
  ["TomlUnresolvedReference", GRADLE_CATALOG_REFERENCE_INSPECTION],
  ["CucumberUndefinedStep", CUCUMBER_UNDEFINED_STEP_INSPECTION],
  ["MavenDuplicateDependenciesInspection", MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION],
  ["MarkdownOutdatedTableOfContents", MARKDOWN_OUTDATED_TOC_INSPECTION],
  ["MarkdownMissingHeaderSpace", MARKDOWN_HEADER_SPACE_INSPECTION],
  ["MarkdownTablePipeInCodeSpan", MARKDOWN_PIPE_IN_CODE_SPAN_INSPECTION],
  ["MarkdownLinkDestinationWithSpaces", MARKDOWN_LINK_SPACES_INSPECTION],
  ["MarkdownUnusedLinkDefinition", MARKDOWN_UNUSED_LINK_DEFINITION_INSPECTION],
  ["MarkdownDuplicateLinkDefinition", MARKDOWN_DUPLICATE_LINK_DEFINITION_INSPECTION],
  ["MarkdownUnresolvedLinkLabel", MARKDOWN_UNRESOLVED_LINK_LABEL_INSPECTION],
  ["HtmlRequiredAltAttribute", HTML_REQUIRED_ALT_ATTRIBUTE_INSPECTION],
  ["YAMLRecursiveAlias", YAML_RECURSIVE_ALIAS_INSPECTION],
  ["YAMLIncompatibleTypes", YAML_INCOMPATIBLE_TYPES_INSPECTION],
  // Its short name already ends in "Inspection", which the auto-map below would double.
  ["PhpTraditionalSyntaxArrayLiteralInspection", PHP_TRADITIONAL_ARRAY_LITERAL_INSPECTION],
  ["TrailingSpacesInProperty", PROPERTIES_TRAILING_SPACES_INSPECTION],
  ["IncompleteProperty", PROPERTIES_INCOMPLETE_INSPECTION],
  ["HtmlExtraClosingTag", HTML_EXTRA_CLOSING_TAG_INSPECTION],
  ["HtmlRequiredTitleElement", HTML_REQUIRED_TITLE_ELEMENT_INSPECTION],
  // This short name does not end in "Inspection", so the `${suppressId}Inspection` mapping below misses it.
  ["CheckEmptyScriptTag", HTML_EMPTY_SELF_CLOSING_TAG_INSPECTION],
  ["XmlDuplicatedId", HTML_DUPLICATE_ID_INSPECTION],
  ["HtmlDeprecatedTag", HTML_DEPRECATED_TAG_INSPECTION],
  ["HtmlMissingClosingTag", HTML_MISSING_CLOSING_TAG_INSPECTION],
  ["CssRedundantUnit", CSS_REDUNDANT_UNIT_INSPECTION],
  ["CssInvalidImport", CSS_MISPLACED_IMPORT_INSPECTION],
  ["CssOverwrittenProperties", CSS_OVERWRITTEN_PROPERTY_INSPECTION],
  ["CssNoGenericFontName", CSS_GENERIC_FONT_FAMILY_INSPECTION],
  // The short name already ends in "Inspection": the suppressId rule below would append a second one.
  ["PhpUnnecessaryDoubleQuotesInspection", PHP_UNNECESSARY_DOUBLE_QUOTES_INSPECTION],
  // Its short name already ends in "Inspection", which the `${suppressId}Inspection` mapping below would double.
  ["PhpUnnecessaryElseBranchInspection", PHP_UNNECESSARY_ELSE_BRANCH_INSPECTION],
  // XML's short name does not end in "Inspection", so the built-in mapping below cannot find it.
  ["CheckTagEmptyBody", XML_EMPTY_TAG_BODY_INSPECTION],
  // PhpStorm's `# noinspection` id for this check already ends in "Inspection".
  ["PhpIssetCanCheckNestedAccessDirectlyInspection", PHP_ISSET_NESTED_ACCESS_INSPECTION],
  // Its `# noinspection` id already ends in "Inspection", so the `${suppressId}Inspection` mapping below misses it.
  ["PhpArrayPushWithOneElementInspection", PHP_ARRAY_PUSH_SINGLE_ELEMENT_INSPECTION],
  // PyCharm's short names are the `# noinspection` id plus "Inspection".
  ...BUILTIN_INSPECTIONS.flatMap((b) => (b.suppressId ? [[`${b.suppressId}Inspection`, b.id] as const] : [])),
]);

/** pycodestyle and pep8-naming codes PyCharm ignores; Ruff and pylsp report them under the same codes. */
const CODE_LISTS = new Set(["PyPep8Inspection", "PyPep8NamingInspection"]);
const CODE_SERVERS = ["lsp:ruff", "lsp:pylsp"];

const LEVELS: Record<string, InspectionLevel> = {
  ERROR: "error",
  WARNING: "warning",
  "WEAK WARNING": "weakWarning",
  "SERVER PROBLEM": "serverProblem",
  TYPO: "typo",
  INFORMATION: "none",
  INFO: "none",
  "TEXT ATTRIBUTES": "none",
};

/** The options each built-in inspection declares, so their `<option>` values are carried over. */
const OPTION_KEYS = new Map(
  BUILTIN_INSPECTIONS.filter((b) => b.options?.length).map(
    (b) => [b.id, new Set(b.options!.map((o) => o.key))] as const,
  ),
);

export interface JetBrainsInspectionsImport {
  /** Writes to the global layer: `inspections.default` and/or `inspections.ideProfiles`. */
  writes: [key: string, value: unknown][];
  /**
   * Profile name → inspections carried over; `id` of a named profile (`ide:<key>`), and
   * whether it replaces an IDE profile of the same name.
   */
  profiles: { name: string; count: number; id?: string; replaces?: boolean }[];
  /** Inspections (and parts of them) with no counterpart here. */
  unmapped: string[];
  invalid: string[];
}

const attr = (el: Element, name: string) => el.getAttribute(name) ?? undefined;

/** Adds the tool's overrides to `out`; whether anything of it was carried over. */
function parseTool(tool: Element, out: Record<string, InspectionOverride>, unmapped: Set<string>): boolean {
  const name = attr(tool, "class");
  if (!name) return false;
  for (const scope of Array.from(tool.children).filter((c) => c.tagName === "scope"))
    unmapped.add(`${name} (${attr(scope, "name") ?? "scope"})`);
  // With scopes, `enabled_by_default` is "everywhere else"; without, `enabled` is the state in
  // the profile (an inspection off by default can be enabled there, leaving `enabled_by_default` false).
  const hasScopes = Array.from(tool.children).some((c) => c.tagName === "scope");
  const on = hasScopes
    ? (attr(tool, "enabled_by_default") ?? attr(tool, "enabled"))
    : (attr(tool, "enabled") ?? attr(tool, "enabled_by_default"));
  const enabled = on === undefined ? undefined : on === "true";
  const level = attr(tool, "level");
  const severity = LEVELS[level ?? ""];
  // A severity defined in the JetBrains IDE (Settings › Editor › Inspections › Severities).
  if (level && !severity) unmapped.add(`${name} (${level})`);
  const options = Array.from(tool.children).filter((c) => c.tagName === "option");

  if (CODE_LISTS.has(name)) {
    const list = options.find((o) => attr(o, "name") === "ignoredErrors");
    const codes = Array.from(list?.querySelectorAll("list > option") ?? []).map((o) => attr(o, "value") ?? "");
    let mapped = false;
    for (const code of codes) {
      if (!/^[EWN]\d{3}$/.test(code)) {
        unmapped.add(`${name}: ${code}`);
        continue;
      }
      for (const server of CODE_SERVERS) out[`${server}:${code}`] = { enabled: false };
      mapped = true;
    }
    if (enabled === false) unmapped.add(name);
    return mapped;
  }

  const id = BY_SHORT_NAME.get(name);
  if (!id) {
    unmapped.add(name);
    return false;
  }
  const entry: InspectionOverride = {};
  if (enabled !== undefined) entry.enabled = enabled;
  if (severity) entry.severity = severity;
  const optionKeys = OPTION_KEYS.get(id);
  if (optionKeys) {
    const flags = options.filter((o) => optionKeys.has(attr(o, "name") ?? "") && attr(o, "value") !== undefined);
    if (flags.length)
      entry.options = Object.fromEntries(flags.map((o) => [attr(o, "name"), attr(o, "value") === "true"]));
  }
  if (!Object.keys(entry).length) return false;
  out[id] = entry;
  return true;
}

/** `files`: the bundle's `inspection/*.xml`; `current`: the global `inspections` setting. */
export function parseJetBrainsInspections(files: Record<string, string>, current: unknown): JetBrainsInspectionsImport {
  const settings = validateInspections(current);
  let defaults = settings.default;
  let customs: CustomProfiles = settings.ideProfiles;
  const result: JetBrainsInspectionsImport = { writes: [], profiles: [], unmapped: [], invalid: [] };
  const unmapped = new Set<string>();
  for (const [file, text] of Object.entries(files)) {
    const doc = new DOMParser().parseFromString(text, "application/xml");
    // App-level files are a bare <profile>; project ones wrap it in a <component>.
    const profile = doc.querySelector("parsererror") ? null : doc.querySelector("profile");
    if (!profile) {
      result.invalid.push(file.slice(file.lastIndexOf("/") + 1));
      continue;
    }
    const named = Array.from(profile.children).find((c) => c.tagName === "option" && attr(c, "name") === "myName");
    const name = (named && attr(named, "value")?.trim()) || file.replace(/^.*\/|\.xml$/g, "");
    const overrides: Record<string, InspectionOverride> = {};
    let count = 0;
    for (const tool of Array.from(profile.children))
      if (tool.tagName === "inspection_tool" && parseTool(tool, overrides, unmapped)) count++;
    if (name === "Default") {
      defaults = { ...defaults, ...overrides };
      result.profiles.push({ name, count });
    } else {
      // Replaces an earlier import of the same profile instead of adding a second one.
      const existing = Object.entries(customs).find(([, p]) => p.name === name)?.[0];
      const key = existing ?? newProfileKey(name, customs);
      customs = { ...customs, [key]: { name, overrides } };
      const replaces = !!existing && !!settings.ideProfiles[existing];
      result.profiles.push({ name, count, id: customProfileId("ide", key), replaces });
    }
  }
  if (defaults !== settings.default) result.writes.push(["inspections.default", defaults]);
  if (customs !== settings.ideProfiles) result.writes.push(["inspections.ideProfiles", customs]);
  result.unmapped = [...unmapped];
  return result;
}
