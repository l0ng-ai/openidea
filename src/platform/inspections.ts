/**
 * Inspection profiles (Settings › Editor › Inspections). Every diagnostic
 * producer is an inspection: a language server (`lsp:<server>`), optionally
 * refined per diagnostic code (`lsp:<server>:<code>`), or a built-in check.
 * The profile in effect disables inspections and remaps their severity; the
 * editor, Problems view and Inspect Code all filter through `applyProfile`.
 * Besides `Default` (IDE) and `Project Default`, profiles made with Copy live
 * at either level (`ide:<key>` / `project:<key>`).
 * Mirrors `ide-core::inspection_settings`.
 */
import { create } from "zustand";
import type { Diagnostic, Severity } from "@/bindings";
import { useProject } from "./project";

export type InspectionLevel = "error" | "warning" | "weakWarning" | "serverProblem" | "typo" | "none";
/** `default`, `project`, `ide:<key>` or `project:<key>`. */
export type ProfileId = string;
export type ProfileLevel = "ide" | "project";

export interface InspectionOverride {
  enabled?: boolean;
  severity?: InspectionLevel;
  /** The inspection's own options (`BuiltinInspection.options`). */
  options?: Readonly<Record<string, boolean>>;
}

export type ProfileOverrides = Readonly<Record<string, InspectionOverride>>;

export interface CustomProfile {
  name: string;
  /** Free-text description shown in Settings › Editor › Inspections. */
  description?: string;
  overrides: ProfileOverrides;
}

export type CustomProfiles = Readonly<Record<string, CustomProfile>>;

export interface InspectionSettingsValid {
  profile: ProfileId;
  default: ProfileOverrides;
  project: ProfileOverrides;
  /** Description of the `Default` profile. */
  defaultDescription: string;
  /** Description of the `Project Default` profile. */
  projectDescription: string;
  ideProfiles: CustomProfiles;
  projectProfiles: CustomProfiles;
}

export const DEFAULT_INSPECTIONS: InspectionSettingsValid = {
  profile: "default",
  default: {},
  project: {},
  defaultDescription: "",
  projectDescription: "",
  ideProfiles: {},
  projectProfiles: {},
};

/** IDEA's highlighting levels and the editor severity each one is shown with. */
export const INSPECTION_LEVELS: readonly { value: InspectionLevel; label: string; severity: Severity }[] = [
  { value: "error", label: "Error", severity: "error" },
  { value: "warning", label: "Warning", severity: "warning" },
  { value: "weakWarning", label: "Weak Warning", severity: "info" },
  { value: "serverProblem", label: "Server Problem", severity: "warning" },
  { value: "typo", label: "Typo", severity: "info" },
  { value: "none", label: "No highlighting", severity: "hint" },
];

export const PROFILE_LABELS: Record<"default" | "project", string> = { default: "Default", project: "Project Default" };

export function levelSeverity(level: InspectionLevel): Severity {
  return INSPECTION_LEVELS.find((l) => l.value === level)?.severity ?? "warning";
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const LEVELS = new Set<string>(INSPECTION_LEVELS.map((l) => l.value));

function validateOverrides(raw: unknown): Record<string, InspectionOverride> {
  const out: Record<string, InspectionOverride> = {};
  for (const [id, v] of Object.entries(obj(raw))) {
    const o = obj(v);
    const entry: InspectionOverride = {};
    if (typeof o.enabled === "boolean") entry.enabled = o.enabled;
    if (typeof o.severity === "string" && LEVELS.has(o.severity)) entry.severity = o.severity as InspectionLevel;
    const options = Object.entries(obj(o.options)).filter(([, v]) => typeof v === "boolean");
    if (options.length) entry.options = Object.fromEntries(options) as Record<string, boolean>;
    if (id && Object.keys(entry).length) out[id] = entry;
  }
  return out;
}

function validateCustom(raw: unknown): Record<string, CustomProfile> {
  const out: Record<string, CustomProfile> = {};
  for (const [key, v] of Object.entries(obj(raw))) {
    const o = obj(v);
    if (!key.trim()) continue;
    const name = typeof o.name === "string" && o.name.trim() ? o.name.trim() : key;
    const description = typeof o.description === "string" ? o.description.trim() : "";
    out[key] = { name, ...(description ? { description } : {}), overrides: validateOverrides(o.overrides) };
  }
  return out;
}

const CUSTOM_ID = /^(ide|project):(.+)$/;

export function validateInspections(raw: unknown): InspectionSettingsValid {
  const r = obj(raw);
  const profile =
    typeof r.profile === "string" && (r.profile === "project" || CUSTOM_ID.test(r.profile)) ? r.profile : "default";
  return {
    profile,
    default: validateOverrides(r.default),
    project: validateOverrides(r.project),
    defaultDescription: typeof r.defaultDescription === "string" ? r.defaultDescription.trim() : "",
    projectDescription: typeof r.projectDescription === "string" ? r.projectDescription.trim() : "",
    ideProfiles: validateCustom(r.ideProfiles),
    projectProfiles: validateCustom(r.projectProfiles),
  };
}

/** Where a profile is stored: its level, and its key among that level's copies (null for the two defaults). */
export function profileLocation(id: ProfileId): { level: ProfileLevel; key: string | null } {
  if (id === "project") return { level: "project", key: null };
  const m = CUSTOM_ID.exec(id);
  if (!m) return { level: "ide", key: null };
  return { level: m[1] as ProfileLevel, key: m[2]! };
}

export const customProfileId = (level: ProfileLevel, key: string): ProfileId => `${level}:${key}`;

function customOf(s: InspectionSettingsValid, id: ProfileId): CustomProfile | undefined {
  const { level, key } = profileLocation(id);
  if (key === null) return undefined;
  return (level === "ide" ? s.ideProfiles : s.projectProfiles)[key];
}

/** Whether profile `id` exists (project-level ones only with a project open). */
export function profileExists(s: InspectionSettingsValid, id: ProfileId, hasProject: boolean): boolean {
  if (id === "default") return true;
  if (profileLocation(id).level === "project" && !hasProject) return false;
  return id === "project" || !!customOf(s, id);
}

/** The profile chosen, if it exists here; else `Default`. */
export function effectiveProfileId(s: InspectionSettingsValid, hasProject: boolean): ProfileId {
  return profileExists(s, s.profile, hasProject) ? s.profile : "default";
}

export function profileLabel(s: InspectionSettingsValid, id: ProfileId): string {
  if (id === "default" || id === "project") return PROFILE_LABELS[id];
  return customOf(s, id)?.name ?? id;
}

/** Description of profile `id`; empty when it has none. */
export function profileDescription(s: InspectionSettingsValid, id: ProfileId): string {
  if (id === "default") return s.defaultDescription;
  if (id === "project") return s.projectDescription;
  return customOf(s, id)?.description ?? "";
}

/** Overrides of profile `id` (empty when it does not exist). */
export function overridesOf(s: InspectionSettingsValid, id: ProfileId): ProfileOverrides {
  if (id === "default") return s.default;
  if (id === "project") return s.project;
  return customOf(s, id)?.overrides ?? {};
}

export interface ProfileEntry {
  id: ProfileId;
  label: string;
  level: ProfileLevel;
}

/** Profiles to choose from: project level first (with a project), then IDE level; copies by name. */
export function listProfiles(s: InspectionSettingsValid, hasProject: boolean): ProfileEntry[] {
  const copies = (level: ProfileLevel, map: CustomProfiles): ProfileEntry[] =>
    Object.entries(map)
      .map(([key, p]) => ({ id: customProfileId(level, key), label: p.name, level }))
      .sort((a, b) => a.label.localeCompare(b.label));
  const project: ProfileEntry[] = hasProject
    ? [{ id: "project", label: PROFILE_LABELS.project, level: "project" }, ...copies("project", s.projectProfiles)]
    : [];
  return [...project, { id: "default", label: PROFILE_LABELS.default, level: "ide" }, ...copies("ide", s.ideProfiles)];
}

/** Error text for a proposed profile name, or null when valid (names are unique per level). */
export function validateProfileName(
  name: string,
  level: ProfileLevel,
  s: InspectionSettingsValid,
  ownId?: ProfileId,
): string | null {
  const n = name.trim();
  if (!n) return "Profile name cannot be empty";
  const taken = listProfiles(s, true).some((p) => p.level === level && p.id !== ownId && p.label === n);
  return taken ? `A profile named '${n}' already exists` : null;
}

/** `<name> copy`, numbered when taken at `level`. */
export function copyProfileName(name: string, level: ProfileLevel, s: InspectionSettingsValid): string {
  const base = `${name} copy`;
  if (!validateProfileName(base, level, s)) return base;
  for (let i = 2; ; i++) if (!validateProfileName(`${base} ${i}`, level, s)) return `${base} ${i}`;
}

/** A fresh storage key for a copy named `name` among `existing`. */
export function newProfileKey(name: string, existing: CustomProfiles): string {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "profile";
  if (!existing[slug]) return slug;
  for (let i = 2; ; i++) if (!existing[`${slug}-${i}`]) return `${slug}-${i}`;
}

// --- inspection identity -----------------------------------------------------

/** A checkbox in the inspection's Options (Settings › Editor › Inspections). */
export interface InspectionOptionSpec {
  key: string;
  label: string;
  default: boolean;
}

export interface BuiltinInspection {
  id: string;
  /** Producer key the diagnostics arrive under. */
  producer: string;
  name: string;
  group: string;
  description: string;
  /** Highlighting level when the profile sets none (else as reported). */
  defaultLevel?: InspectionLevel;
  /** `false`: off until a profile turns it on. */
  defaultEnabled?: boolean;
  /** Each diagnostic code is an inspection of its own (`<id>:<code>`), as a language server's are. */
  byCode?: boolean;
  options?: readonly InspectionOptionSpec[];
  /** Id a `# noinspection` comment names to suppress it (PyCharm's, where PyCharm has the inspection). */
  suppressId?: string;
}

/** Turned on, the Java language server's compiler reports it (`ide-sdk` `SERIAL_VERSION_INSPECTION`). */
export const JAVA_SERIAL_VERSION_INSPECTION = "java:missing-serial-version";

/** Producer key of the unnecessary label on break statement inspection's diagnostics. */
export const JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_PRODUCER = "java-unnecessary-label-on-break-statement";
export const JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_INSPECTION = "builtin:java-unnecessary-label-on-break-statement";

/** IDEA's `ForLoopReplaceableByWhile` inspection (`editor/lsp/semantic/java/forLoopReplaceableByWhile.ts`). */
export const JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_PRODUCER = "java-for-loop-replaceable-by-while";
export const JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_INSPECTION = "builtin:java-for-loop-replaceable-by-while";

/** Producer key of the lowercase `long` suffix inspection's diagnostics. */
export const JAVA_LONG_LITERAL_LOWERCASE_L_PRODUCER = "java-long-literal-lowercase-l";
export const JAVA_LONG_LITERAL_LOWERCASE_L_INSPECTION = "builtin:java-long-literal-lowercase-l";

/** Producer key of the unnecessary block statement inspection's diagnostics. */
export const JAVA_UNNECESSARY_BLOCK_STATEMENT_PRODUCER = "java-unnecessary-block-statement";
export const JAVA_UNNECESSARY_BLOCK_STATEMENT_INSPECTION = "builtin:java-unnecessary-block-statement";

/** Producer key of the multiple variables in one declaration inspection's diagnostics. */
export const JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_PRODUCER = "java-multiple-variables-in-declaration";
export const JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION = "builtin:java-multiple-variables-in-declaration";

/** Producer key of the default not last case in switch inspection's diagnostics. */
export const JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_PRODUCER = "java-default-not-last-case-in-switch";
export const JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_INSPECTION = "builtin:java-default-not-last-case-in-switch";

/** Producer key of the missorted modifiers inspection's diagnostics. */
export const JAVA_MISSORTED_MODIFIERS_PRODUCER = "java-missorted-modifiers";
export const JAVA_MISSORTED_MODIFIERS_INSPECTION = "builtin:java-missorted-modifiers";

/** Producer key of the text label in switch statement inspection's diagnostics. */
export const JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_PRODUCER = "java-text-label-in-switch-statement";
export const JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_INSPECTION = "builtin:java-text-label-in-switch-statement";

/** Producer key of the C-style array declaration inspection's diagnostics. */
export const JAVA_C_STYLE_ARRAY_DECLARATION_PRODUCER = "java-c-style-array-declaration";
export const JAVA_C_STYLE_ARRAY_DECLARATION_INSPECTION = "builtin:java-c-style-array-declaration";

/** Producer key of the unnecessary semicolon inspection's diagnostics. */
export const JAVA_UNNECESSARY_SEMICOLON_PRODUCER = "java-unnecessary-semicolon";
export const JAVA_UNNECESSARY_SEMICOLON_INSPECTION = "builtin:java-unnecessary-semicolon";

/** Producer key of the Typo inspection's diagnostics. */
export const SPELLING_PRODUCER = "spelling";
export const SPELLING_INSPECTION = "builtin:spelling";

/** Syntax errors of the built-in parser, for files no language server checks. */
export const SYNTAX_ERRORS_PRODUCER = "syntax";

export const DEPENDENCY_PRODUCER = "dependency-versions";
export const DEPENDENCY_INSPECTION = "builtin:dependency-versions";
export const PYTHON_REQUIREMENTS_PRODUCER = "python-requirements";
export const PYTHON_REQUIREMENTS_INSPECTION = "builtin:python-requirements";
/** C / C++ prototypes clangd finds no definition for (`editor/lsp/semantic/cpp/unimplemented.ts`). */
export const CPP_UNIMPLEMENTED_PRODUCER = "cpp-unimplemented";
export const CPP_UNIMPLEMENTED_INSPECTION = "builtin:cpp-unimplemented";
/** C# types no code outside themselves uses (`features/dotnet/unusedTypes.ts`). */
export const CSHARP_UNUSED_TYPES_PRODUCER = "csharp-unused-types";
export const CSHARP_UNUSED_TYPES_INSPECTION = "builtin:csharp-unused-types";

/** Conflict markers left in a file by a merge, rebase, cherry-pick or stash that stopped on conflicts. */
export const CONFLICT_MARKERS_PRODUCER = "merge-conflict-markers";
export const CONFLICT_MARKERS_INSPECTION = "builtin:merge-conflict-markers";

/** Invalid JSON request bodies in `.http` / `.rest` files (`features/http-client/jsonValidation.ts`). */
export const HTTP_JSON_BODY_PRODUCER = "http-json-body";
export const HTTP_JSON_BODY_INSPECTION = "builtin:http-json-body";

/** Names in a Gradle version catalog without an entry (`features/build-tools/unresolvedCatalogReferences.ts`). */
export const GRADLE_CATALOG_REFERENCE_PRODUCER = "gradle-catalog-unresolved-reference";
export const GRADLE_CATALOG_REFERENCE_INSPECTION = "builtin:gradle-catalog-unresolved-reference";

/** Duplicate `<dependency>` declarations in Maven POM files (`features/build-tools/pomDuplicateDependencies.ts`). */
export const MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER = "maven-duplicate-dependencies";
export const MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION = "builtin:maven-duplicate-dependencies";

/** Undefined `${property}` references in Maven POM files (`features/build-tools/pomUndefinedProperties.ts`). */
export const MAVEN_UNDEFINED_PROPERTY_PRODUCER = "maven-undefined-property";
export const MAVEN_UNDEFINED_PROPERTY_INSPECTION = "builtin:maven-undefined-property";

/** Built-in Maven POM model inspections (`features/build-tools/pomModelInspections.ts`). */
export const MAVEN_MISSING_COORDINATE_PRODUCER = "maven-missing-coordinate";
export const MAVEN_MISSING_COORDINATE_INSPECTION = "builtin:maven-missing-coordinate";
export const MAVEN_MISSING_VERSION_PRODUCER = "maven-missing-version";
export const MAVEN_MISSING_VERSION_INSPECTION = "builtin:maven-missing-version";
export const MAVEN_INVALID_MODEL_VALUE_PRODUCER = "maven-invalid-model-value";
export const MAVEN_INVALID_MODEL_VALUE_INSPECTION = "builtin:maven-invalid-model-value";
export const MAVEN_DUPLICATE_DEFINITION_PRODUCER = "maven-duplicate-definition";
export const MAVEN_DUPLICATE_DEFINITION_INSPECTION = "builtin:maven-duplicate-definition";
export const MAVEN_UNKNOWN_ELEMENT_PRODUCER = "maven-unknown-element";
export const MAVEN_UNKNOWN_ELEMENT_INSPECTION = "builtin:maven-unknown-element";

/** Gherkin steps no step definition of the project matches. */
export const CUCUMBER_UNDEFINED_STEP_PRODUCER = "cucumber-undefined-step";
export const CUCUMBER_UNDEFINED_STEP_INSPECTION = "builtin:cucumber-undefined-step";

/** `needs:` of a GitHub workflow's jobs (`features/github-workflows`). */
export const WORKFLOW_UNDEFINED_NEEDS_PRODUCER = "github-workflow-undefined-needs";
export const WORKFLOW_CYCLIC_NEEDS_PRODUCER = "github-workflow-cyclic-needs";

/** `.editorconfig` lines that do nothing (`features/editorconfig/inspections.ts`). */
export const EDITORCONFIG_INVALID_VALUE_PRODUCER = "editorconfig-invalid-value";
export const EDITORCONFIG_DUPLICATE_PROPERTY_PRODUCER = "editorconfig-duplicate-property";
export const EDITORCONFIG_MISPLACED_ROOT_PRODUCER = "editorconfig-misplaced-root";
export const EDITORCONFIG_DUPLICATE_SECTION_PRODUCER = "editorconfig-duplicate-section";
export const EDITORCONFIG_SPACE_IN_PATTERN_PRODUCER = "editorconfig-space-in-pattern";
export const EDITORCONFIG_OVERRIDDEN_PROPERTY_PRODUCER = "editorconfig-overridden-property";
export const EDITORCONFIG_REDUNDANT_PROPERTY_PRODUCER = "editorconfig-redundant-property";
export const EDITORCONFIG_UNNECESSARY_BRACES_PRODUCER = "editorconfig-unnecessary-braces";
export const EDITORCONFIG_REDUNDANT_ALTERNATIVE_PRODUCER = "editorconfig-redundant-alternative";

/** Markdown tables of contents that differ from the headings (`features/viewers/markdown/outdatedTable.ts`). */
export const MARKDOWN_OUTDATED_TOC_PRODUCER = "markdown-outdated-toc";
export const MARKDOWN_OUTDATED_TOC_INSPECTION = "builtin:markdown-outdated-toc";

/** Markdown headings without a space after `#` (`features/viewers/markdown/headerSpace.ts`). */
export const MARKDOWN_HEADER_SPACE_PRODUCER = "markdown-header-space";
export const MARKDOWN_HEADER_SPACE_INSPECTION = "builtin:markdown-header-space";

/** Markdown table cells cut inside a code span (`features/viewers/markdown/pipeInCodeSpan.ts`). */
export const MARKDOWN_PIPE_IN_CODE_SPAN_PRODUCER = "markdown-pipe-in-code-span";
export const MARKDOWN_PIPE_IN_CODE_SPAN_INSPECTION = "builtin:markdown-pipe-in-code-span";

/** Markdown links to files with spaces in the address (`features/viewers/markdown/linkSpaces.ts`). */
export const MARKDOWN_LINK_SPACES_PRODUCER = "markdown-link-spaces";
export const MARKDOWN_LINK_SPACES_INSPECTION = "builtin:markdown-link-spaces";

/** Markdown `[label]: address` lines (`features/viewers/markdown/linkDefinitionInspections.ts`). */
export const MARKDOWN_UNUSED_LINK_DEFINITION_PRODUCER = "markdown-unused-link-definition";
export const MARKDOWN_UNUSED_LINK_DEFINITION_INSPECTION = "builtin:markdown-unused-link-definition";
export const MARKDOWN_DUPLICATE_LINK_DEFINITION_PRODUCER = "markdown-duplicate-link-definition";
export const MARKDOWN_DUPLICATE_LINK_DEFINITION_INSPECTION = "builtin:markdown-duplicate-link-definition";
export const MARKDOWN_UNRESOLVED_LINK_LABEL_PRODUCER = "markdown-unresolved-link-label";
export const MARKDOWN_UNRESOLVED_LINK_LABEL_INSPECTION = "builtin:markdown-unresolved-link-label";

/** Django template names in `{% extends %}` / `{% include %}` that resolve to no template (`features/django/templateInspections.ts`). */
export const DJANGO_MISSING_TEMPLATE_PRODUCER = "django-missing-template";
export const DJANGO_MISSING_TEMPLATE_INSPECTION = "builtin:django-missing-template";

/** Jinja2 template names in `{% extends %}`, `{% include %}`, `{% import %}` and `{% from %}` that resolve to no template (`features/jinja/templateInspections.ts`). */
export const JINJA_MISSING_TEMPLATE_PRODUCER = "jinja-missing-template";
export const JINJA_MISSING_TEMPLATE_INSPECTION = "builtin:jinja-missing-template";

/** Django template URL names in `{% url %}` that no project URLconf defines (`features/django/urlInspections.ts`). */
export const DJANGO_UNRESOLVED_URL_PRODUCER = "django-unresolved-url";
export const DJANGO_UNRESOLVED_URL_INSPECTION = "builtin:django-unresolved-url";
/** Django template tags used without `{% load %}` that a project or bundled library defines (`features/django/templateLoadInspections.ts`). */
export const DJANGO_UNLOADED_TAG_PRODUCER = "django-unloaded-tag";
export const DJANGO_UNLOADED_TAG_INSPECTION = "builtin:django-unloaded-tag";
export const DJANGO_UNLOADED_FILTER_PRODUCER = "django-unloaded-filter";
export const DJANGO_UNLOADED_FILTER_INSPECTION = "builtin:django-unloaded-filter";

/** Django template partial names in `{% partial %}` that the template does not define (`features/django/templatePartials.ts`). */
export const DJANGO_UNRESOLVED_PARTIAL_PRODUCER = "django-unresolved-partial";
export const DJANGO_UNRESOLVED_PARTIAL_INSPECTION = "builtin:django-unresolved-partial";

/**
 * Django template arguments in `{% url %}` tags that do not match the URL pattern
 * (`features/django/urlArgumentInspections.ts`).
 */
export const DJANGO_URL_ARGUMENTS_PRODUCER = "django-url-arguments";
export const DJANGO_URL_ARGUMENTS_INSPECTION = "builtin:django-url-arguments";
/** Django template block tags that are unclosed, stray or out of place (`features/django/templateSyntaxInspections.ts`). */
export const DJANGO_CLOSE_TAG_PRODUCER = "django-close-tag";
export const DJANGO_CLOSE_TAG_INSPECTION = "builtin:django-close-tag";

/** Django template one-line comments with an unpaired `{#` or `#}` (`features/django/templateSyntaxInspections.ts`). */
export const DJANGO_BROKEN_LINE_COMMENT_PRODUCER = "django-broken-line-comment";
export const DJANGO_BROKEN_LINE_COMMENT_INSPECTION = "builtin:django-broken-line-comment";

/** Django template `{% block %}` tags whose name an earlier block already used (`features/django/templateSyntaxInspections.ts`). */
export const DJANGO_DUPLICATED_BLOCK_NAMES_PRODUCER = "django-duplicated-block-names";
export const DJANGO_DUPLICATED_BLOCK_NAMES_INSPECTION = "builtin:django-duplicated-block-names";

/** Django template `{% endblock %}` / `{% endpartialdef %}` names that differ from their opening tag (`features/django/templateSyntaxInspections.ts`). */
export const DJANGO_END_BLOCK_NAMES_PRODUCER = "django-end-block-names";
export const DJANGO_END_BLOCK_NAMES_INSPECTION = "builtin:django-end-block-names";
/** Django template `{% extends %}` tags that are not the first tag in the template (`features/django/templateSyntaxInspections.ts`). */
export const DJANGO_EXTENDS_TAG_POSITION_PRODUCER = "django-extends-tag-position";
export const DJANGO_EXTENDS_TAG_POSITION_INSPECTION = "builtin:django-extends-tag-position";

/** Django template comparison operators without whitespace before or after (`features/django/templateSyntaxInspections.ts`). */
export const DJANGO_COMPARISON_WHITESPACE_PRODUCER = "django-comparison-whitespace";
export const DJANGO_COMPARISON_WHITESPACE_INSPECTION = "builtin:django-comparison-whitespace";
/** Django template `{% static %}` paths that match no file in the project's static roots (`features/django/staticReferenceInspections.ts`). */
export const DJANGO_UNRESOLVED_STATIC_REFERENCE_PRODUCER = "django-unresolved-static-reference";
export const DJANGO_UNRESOLVED_STATIC_REFERENCE_INSPECTION = "builtin:django-unresolved-static-reference";

/** Python inheritance checks the IDE computes from its own inheritance graph (no server offers one). */
export const PYTHON_CIRCULAR_BASES_PRODUCER = "python-circular-bases";
export const PYTHON_CIRCULAR_BASES_INSPECTION = "builtin:python-circular-bases";
export const PYTHON_OVERRIDE_PRODUCER = "python-override";
export const PYTHON_OVERRIDE_INSPECTION = "builtin:python-override";
export const PYTHON_ABSTRACT_METHOD_PRODUCER = "python-abstract-method";
export const PYTHON_ABSTRACT_METHOD_INSPECTION = "builtin:python-abstract-method";
export const PYTHON_REDUNDANT_OVERRIDE_PRODUCER = "python-redundant-override";
export const PYTHON_REDUNDANT_OVERRIDE_INSPECTION = "builtin:python-redundant-override";
export const PYTHON_METHOD_MAY_BE_STATIC_PRODUCER = "python-method-may-be-static";
export const PYTHON_METHOD_MAY_BE_STATIC_INSPECTION = "builtin:python-method-may-be-static";
export const PYTHON_SIMPLIFY_BOOLEAN_CHECK_PRODUCER = "python-simplify-boolean-check";
export const PYTHON_SIMPLIFY_BOOLEAN_CHECK_INSPECTION = "builtin:python-simplify-boolean-check";

/** WebStorm's ES6 shorthand object property inspection (`editor/lsp/semantic/javascript/shorthandProperty.ts`). */
export const JS_SHORTHAND_PROPERTY_PRODUCER = "js-shorthand-object-property";
export const JS_SHORTHAND_PROPERTY_INSPECTION = "builtin:js-shorthand-object-property";
/** WebStorm's operator assignment inspection (`editor/lsp/semantic/javascript/operatorAssignment.ts`). */
export const JS_OPERATOR_ASSIGNMENT_PRODUCER = "js-operator-assignment";
export const JS_OPERATOR_ASSIGNMENT_INSPECTION = "builtin:js-operator-assignment";
/** WebStorm's arrow function braces inspection (`editor/lsp/semantic/javascript/arrowFunctionBraces.ts`). */
export const JS_ARROW_FUNCTION_BRACES_PRODUCER = "js-arrow-function-braces";
export const JS_ARROW_FUNCTION_BRACES_INSPECTION = "builtin:js-arrow-function-braces";
/** WebStorm's string concatenation inspection (`editor/lsp/semantic/javascript/stringConcatenation.ts`). */
export const JS_STRING_CONCATENATION_PRODUCER = "js-string-concatenation-template";
export const JS_STRING_CONCATENATION_INSPECTION = "builtin:js-string-concatenation-template";
/** IDEA's duplicate branch in alternation inspection (`editor/lsp/semantic/javascript/duplicateAlternationBranch.ts`). */
export const REGEXP_DUPLICATE_BRANCH_PRODUCER = "regexp-duplicate-alternation-branch";
export const REGEXP_DUPLICATE_BRANCH_INSPECTION = "builtin:regexp-duplicate-alternation-branch";
/** IDEA's empty branch in alternation inspection (`editor/lsp/semantic/javascript/emptyAlternationBranch.ts`). */
export const REGEXP_EMPTY_ALTERNATION_BRANCH_PRODUCER = "regexp-empty-alternation-branch";
export const REGEXP_EMPTY_ALTERNATION_BRANCH_INSPECTION = "builtin:regexp-empty-alternation-branch";
/** IDEA's consecutive spaces inspection (`editor/lsp/semantic/javascript/repeatedSpace.ts`). */
export const REGEXP_REPEATED_SPACE_PRODUCER = "regexp-repeated-space";
export const REGEXP_REPEATED_SPACE_INSPECTION = "builtin:regexp-repeated-space";
/** IDEA's duplicate character in character class inspection (`editor/lsp/semantic/javascript/duplicateClassCharacter.ts`). */
export const REGEXP_DUPLICATE_CHARACTER_PRODUCER = "regexp-duplicate-character-in-class";
export const REGEXP_DUPLICATE_CHARACTER_INSPECTION = "builtin:regexp-duplicate-character-in-class";
/** IDEA's suspicious back reference inspection (`editor/lsp/semantic/javascript/suspiciousBackReference.ts`). */
export const REGEXP_SUSPICIOUS_BACK_REFERENCE_PRODUCER = "regexp-suspicious-back-reference";
export const REGEXP_SUSPICIOUS_BACK_REFERENCE_INSPECTION = "builtin:regexp-suspicious-back-reference";
/** IDEA's octal escape inspection (`editor/lsp/semantic/javascript/octalEscape.ts`). */
export const REGEXP_OCTAL_ESCAPE_PRODUCER = "regexp-octal-escape";
export const REGEXP_OCTAL_ESCAPE_INSPECTION = "builtin:regexp-octal-escape";
/** IDEA's single character alternation inspection (`editor/lsp/semantic/javascript/singleCharAlternation.ts`). */
export const REGEXP_SINGLE_CHAR_ALTERNATION_PRODUCER = "regexp-single-char-alternation";
export const REGEXP_SINGLE_CHAR_ALTERNATION_INSPECTION = "builtin:regexp-single-char-alternation";
/** IDEA's unnecessary non-capturing group inspection (`editor/lsp/semantic/javascript/unnecessaryNonCapturingGroup.ts`). */
export const REGEXP_UNNECESSARY_NON_CAPTURING_GROUP_PRODUCER = "regexp-unnecessary-non-capturing-group";
export const REGEXP_UNNECESSARY_NON_CAPTURING_GROUP_INSPECTION = "builtin:regexp-unnecessary-non-capturing-group";
/** IDEA's redundant character escape inspection (`editor/lsp/semantic/javascript/redundantEscape.ts`). */
export const REGEXP_REDUNDANT_ESCAPE_PRODUCER = "regexp-redundant-escape";
export const REGEXP_REDUNDANT_ESCAPE_INSPECTION = "builtin:regexp-redundant-escape";
/** IDEA's regular expression can be simplified inspection (`editor/lsp/semantic/javascript/simplifiableRegExp.ts`). */
export const REGEXP_SIMPLIFIABLE_PRODUCER = "regexp-simplifiable";
export const REGEXP_SIMPLIFIABLE_INSPECTION = "builtin:regexp-simplifiable";
/** IDEA's begin or end anchor in unexpected position inspection (`editor/lsp/semantic/javascript/unexpectedAnchor.ts`). */
export const REGEXP_UNEXPECTED_ANCHOR_PRODUCER = "regexp-unexpected-anchor";
export const REGEXP_UNEXPECTED_ANCHOR_INSPECTION = "builtin:regexp-unexpected-anchor";
/** PhpStorm's unnecessary stop statement inspection (`editor/lsp/semantic/php/unnecessaryStopStatement.ts`). */
export const PHP_UNNECESSARY_STOP_STATEMENT_PRODUCER = "php-unnecessary-stop-statement";
export const PHP_UNNECESSARY_STOP_STATEMENT_INSPECTION = "builtin:php-unnecessary-stop-statement";
/** PhpStorm's unnecessary double quotes inspection (`editor/lsp/semantic/php/unnecessaryDoubleQuotes.ts`). */
export const PHP_UNNECESSARY_DOUBLE_QUOTES_PRODUCER = "php-unnecessary-double-quotes";
export const PHP_UNNECESSARY_DOUBLE_QUOTES_INSPECTION = "builtin:php-unnecessary-double-quotes";

/** PhpStorm's isset nested access inspection (`editor/lsp/semantic/php/issetNestedAccess.ts`). */
export const PHP_ISSET_NESTED_ACCESS_PRODUCER = "php-isset-nested-access";
export const PHP_ISSET_NESTED_ACCESS_INSPECTION = "builtin:php-isset-nested-access";

/** A value returned from a PHP `void` function (`editor/lsp/semantic/php/voidReturnValue.ts`). */
export const PHP_VOID_RETURN_VALUE_PRODUCER = "php-void-return-value";
export const PHP_VOID_RETURN_VALUE_INSPECTION = "builtin:php-void-return-value";

/** PhpStorm's 'array_push()' with single element inspection (`editor/lsp/semantic/php/arrayPushSingleElement.ts`). */
export const PHP_ARRAY_PUSH_SINGLE_ELEMENT_PRODUCER = "php-array-push-single-element";
export const PHP_ARRAY_PUSH_SINGLE_ELEMENT_INSPECTION = "builtin:php-array-push-single-element";

/** PhpStorm's language-level migration inspections for calls (`editor/lsp/semantic/php/modernCalls.ts`). */
export const PHP_STR_FUNCTIONS_PRODUCER = "php-str-functions";
export const PHP_STR_FUNCTIONS_INSPECTION = "builtin:php-str-functions";
export const PHP_DIRNAME_FILE_PRODUCER = "php-dirname-file";
export const PHP_DIRNAME_FILE_INSPECTION = "builtin:php-dirname-file";
export const PHP_ISSET_COALESCE_PRODUCER = "php-isset-coalesce";
export const PHP_ISSET_COALESCE_INSPECTION = "builtin:php-isset-coalesce";
export const PHP_IS_NULL_PRODUCER = "php-is-null";
export const PHP_IS_NULL_INSPECTION = "builtin:php-is-null";
export const PHP_GET_CLASS_PRODUCER = "php-get-class";
export const PHP_GET_CLASS_INSPECTION = "builtin:php-get-class";
export const PHP_TYPE_CAST_PRODUCER = "php-type-cast";
export const PHP_TYPE_CAST_INSPECTION = "builtin:php-type-cast";
export const PHP_COMBINED_ASSIGNMENT_PRODUCER = "php-combined-assignment";
export const PHP_COMBINED_ASSIGNMENT_INSPECTION = "builtin:php-combined-assignment";
export const PHP_ALIAS_FUNCTION_PRODUCER = "php-alias-function";
export const PHP_ALIAS_FUNCTION_INSPECTION = "builtin:php-alias-function";
export const PHP_SHORT_TERNARY_PRODUCER = "php-short-ternary";
export const PHP_SHORT_TERNARY_INSPECTION = "builtin:php-short-ternary";
export const PHP_REDUNDANT_CAST_PRODUCER = "php-redundant-cast";
export const PHP_REDUNDANT_CAST_INSPECTION = "builtin:php-redundant-cast";
export const PHP_STATIC_CLOSURE_PRODUCER = "php-static-closure";
export const PHP_STATIC_CLOSURE_INSPECTION = "builtin:php-static-closure";
export const PHP_NULLSAFE_PRODUCER = "php-nullsafe";
export const PHP_NULLSAFE_INSPECTION = "builtin:php-nullsafe";
export const PHP_FIRST_CLASS_CALLABLE_PRODUCER = "php-first-class-callable";
export const PHP_FIRST_CLASS_CALLABLE_INSPECTION = "builtin:php-first-class-callable";
export const PHP_IMPLODE_ORDER_PRODUCER = "php-implode-order";
export const PHP_IMPLODE_ORDER_INSPECTION = "builtin:php-implode-order";

/** PhpStorm's unnecessary else branch inspection (`editor/lsp/semantic/php/unnecessaryElseBranch.ts`). */
export const PHP_UNNECESSARY_ELSE_BRANCH_PRODUCER = "php-unnecessary-else-branch";
export const PHP_UNNECESSARY_ELSE_BRANCH_INSPECTION = "builtin:php-unnecessary-else-branch";

/** PhpStorm's 'switch' can be replaced with 'match' inspection (`editor/lsp/semantic/php/switchMatch.ts`). */
export const PHP_SWITCH_MATCH_PRODUCER = "php-switch-match";
export const PHP_SWITCH_MATCH_INSPECTION = "builtin:php-switch-match";
export const PYTHON_LOOP_TARGET_PRODUCER = "python-assignment-to-loop-or-with-parameter";
export const PYTHON_LOOP_TARGET_INSPECTION = "builtin:python-assignment-to-loop-or-with-parameter";
export const PYTHON_SINGLE_QUOTED_DOCSTRING_PRODUCER = "python-single-quoted-docstring";
export const PYTHON_SINGLE_QUOTED_DOCSTRING_INSPECTION = "builtin:python-single-quoted-docstring";
export const PYTHON_SHADOWING_NAMES_PRODUCER = "python-shadowing-names";
export const PYTHON_SHADOWING_NAMES_INSPECTION = "builtin:python-shadowing-names";
export const PYTHON_UNNECESSARY_BACKSLASH_PRODUCER = "python-unnecessary-backslash";
export const PYTHON_UNNECESSARY_BACKSLASH_INSPECTION = "builtin:python-unnecessary-backslash";
export const PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_PRODUCER = "python-method-first-arg-assignment";
export const PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_INSPECTION = "builtin:python-method-first-arg-assignment";
export const PYTHON_CHAINED_COMPARISONS_PRODUCER = "python-chained-comparisons";
export const PYTHON_CHAINED_COMPARISONS_INSPECTION = "builtin:python-chained-comparisons";
export const PYTHON_REDUNDANT_PARENTHESES_PRODUCER = "python-redundant-parentheses";
export const PYTHON_REDUNDANT_PARENTHESES_INSPECTION = "builtin:python-redundant-parentheses";
export const PYTHON_COMPARISON_WITH_NONE_PRODUCER = "python-comparison-with-none";
export const PYTHON_COMPARISON_WITH_NONE_INSPECTION = "builtin:python-comparison-with-none";
export const PYTHON_LIST_CREATION_PRODUCER = "python-list-creation";
export const PYTHON_LIST_CREATION_INSPECTION = "builtin:python-list-creation";
export const PYTHON_INCORRECT_DOCSTRING_PRODUCER = "python-incorrect-docstring";
export const PYTHON_INCORRECT_DOCSTRING_INSPECTION = "builtin:python-incorrect-docstring";
/** PyCharm's "Missing or empty docstring" inspection (`features/analysis/pythonMissingDocstring.ts`). */
export const PYTHON_MISSING_DOCSTRING_PRODUCER = "python-missing-docstring";
export const PYTHON_MISSING_DOCSTRING_INSPECTION = "builtin:python-missing-docstring";
export const PYTHON_NESTED_DECORATORS_PRODUCER = "python-nested-decorators";
export const PYTHON_NESTED_DECORATORS_INSPECTION = "builtin:python-nested-decorators";
export const PYTHON_DICT_CREATION_PRODUCER = "python-dict-creation";
export const PYTHON_DICT_CREATION_INSPECTION = "builtin:python-dict-creation";
export const PYTHON_SHADOWING_BUILTINS_PRODUCER = "python-shadowing-builtins";
export const PYTHON_SHADOWING_BUILTINS_INSPECTION = "builtin:python-shadowing-builtins";
export const PYTHON_AUGMENT_ASSIGNMENT_PRODUCER = "python-augment-assignment";
export const PYTHON_AUGMENT_ASSIGNMENT_INSPECTION = "builtin:python-augment-assignment";
/** Python class-specific decorators used outside a class (`features/analysis/pythonDecoratorOutsideClass.ts`). */
export const PYTHON_DECORATOR_OUTSIDE_CLASS_PRODUCER = "python-decorator-outside-class";
export const PYTHON_DECORATOR_OUTSIDE_CLASS_INSPECTION = "builtin:python-decorator-outside-class";

/** PyCharm's mutable default argument inspection (`features/analysis/pythonDefaultArgument.ts`). */
export const PYTHON_DEFAULT_ARGUMENT_PRODUCER = "python-default-argument";
export const PYTHON_DEFAULT_ARGUMENT_INSPECTION = "builtin:python-default-argument";

/** PyCharm's "Division by zero" inspection (`features/analysis/pythonDivisionByZero.ts`). */
export const PYTHON_DIVISION_BY_ZERO_PRODUCER = "python-division-by-zero";
export const PYTHON_DIVISION_BY_ZERO_INSPECTION = "builtin:python-division-by-zero";

/**
 * PyCharm's "Function call can be replaced with set literal" inspection
 * (`features/analysis/pythonSetFunctionToLiteral.ts`).
 */
export const PYTHON_SET_FUNCTION_TO_LITERAL_PRODUCER = "python-set-function-to-literal";
export const PYTHON_SET_FUNCTION_TO_LITERAL_INSPECTION = "builtin:python-set-function-to-literal";

/** PyCharm's "Overly broad 'except' clause" inspection (`features/analysis/pythonBroadException.ts`). */
export const PYTHON_BROAD_EXCEPTION_PRODUCER = "python-broad-exception";
export const PYTHON_BROAD_EXCEPTION_INSPECTION = "builtin:python-broad-exception";

/** PyCharm's "Incorrect property definition" inspection (`features/analysis/pythonPropertyDefinition.ts`). */
export const PYTHON_PROPERTY_DEFINITION_PRODUCER = "python-property-definition";
export const PYTHON_PROPERTY_DEFINITION_INSPECTION = "builtin:python-property-definition";

/** PyCharm's "Dictionary contains duplicate keys" inspection (`features/analysis/pythonDuplicateDictKeys.ts`). */
export const PYTHON_DUPLICATE_DICT_KEYS_PRODUCER = "python-duplicate-dict-keys";
export const PYTHON_DUPLICATE_DICT_KEYS_INSPECTION = "builtin:python-duplicate-dict-keys";

/** PyCharm's "Redundant semicolon" inspection (`features/analysis/pythonTrailingSemicolon.ts`). */
export const PYTHON_TRAILING_SEMICOLON_PRODUCER = "python-trailing-semicolon";
export const PYTHON_TRAILING_SEMICOLON_INSPECTION = "builtin:python-trailing-semicolon";

/** JetBrains' "Missing required 'alt' attribute" accessibility inspection (`features/analysis/htmlRequiredAltAttribute.ts`). */
export const HTML_REQUIRED_ALT_ATTRIBUTE_PRODUCER = "html-required-alt-attribute";
export const HTML_REQUIRED_ALT_ATTRIBUTE_INSPECTION = "builtin:html-required-alt-attribute";

/** JetBrains' YAML "Recursive alias" inspection (`features/analysis/yamlRecursiveAlias.ts`). */
export const YAML_RECURSIVE_ALIAS_PRODUCER = "yaml-recursive-alias";
export const YAML_RECURSIVE_ALIAS_INSPECTION = "builtin:yaml-recursive-alias";

/** JetBrains' YAML "Suspicious type mismatch" inspection (`features/analysis/yamlIncompatibleTypes.ts`). */
export const YAML_INCOMPATIBLE_TYPES_PRODUCER = "yaml-incompatible-types";
export const YAML_INCOMPATIBLE_TYPES_INSPECTION = "builtin:yaml-incompatible-types";

/** PhpStorm's traditional array literal inspection (`editor/lsp/semantic/php/traditionalArrayLiteral.ts`). */
export const PHP_TRADITIONAL_ARRAY_LITERAL_PRODUCER = "php-traditional-array-literal";
export const PHP_TRADITIONAL_ARRAY_LITERAL_INSPECTION = "builtin:php-traditional-array-literal";

/** JetBrains' "Trailing spaces in property" inspection (`features/analysis/propertiesTrailingSpaces.ts`). */
export const PROPERTIES_TRAILING_SPACES_PRODUCER = "properties-trailing-spaces";
export const PROPERTIES_TRAILING_SPACES_INSPECTION = "builtin:properties-trailing-spaces";

/** JetBrains' "Property is incomplete" inspection (`features/analysis/propertiesIncomplete.ts`). */
export const PROPERTIES_INCOMPLETE_PRODUCER = "properties-incomplete";
export const PROPERTIES_INCOMPLETE_INSPECTION = "builtin:properties-incomplete";

/** JetBrains' "Redundant closing tag" inspection (`features/analysis/htmlExtraClosingTag.ts`). */
export const HTML_EXTRA_CLOSING_TAG_PRODUCER = "html-extra-closing-tag";
export const HTML_EXTRA_CLOSING_TAG_INSPECTION = "builtin:html-extra-closing-tag";

/**
 * JetBrains' "Missing required 'title' element" accessibility inspection
 * (`features/analysis/htmlRequiredTitleElement.ts`).
 */
export const HTML_REQUIRED_TITLE_ELEMENT_PRODUCER = "html-required-title-element";
export const HTML_REQUIRED_TITLE_ELEMENT_INSPECTION = "builtin:html-required-title-element";

/** JetBrains' "Empty tag" inspection (`features/analysis/htmlEmptySelfClosingTag.ts`). */
export const HTML_EMPTY_SELF_CLOSING_TAG_PRODUCER = "html-empty-self-closing-tag";
export const HTML_EMPTY_SELF_CLOSING_TAG_INSPECTION = "builtin:html-empty-self-closing-tag";

/** IDEA's "Duplicate 'id' attribute" inspection in HTML files (`features/analysis/htmlDuplicateId.ts`). */
export const HTML_DUPLICATE_ID_PRODUCER = "html-duplicate-id";
export const HTML_DUPLICATE_ID_INSPECTION = "builtin:html-duplicate-id";

/** JetBrains' "Obsolete tag" inspection (`features/analysis/htmlDeprecatedTag.ts`). */
export const HTML_DEPRECATED_TAG_PRODUCER = "html-deprecated-tag";
export const HTML_DEPRECATED_TAG_INSPECTION = "builtin:html-deprecated-tag";

/** JetBrains' "Missing closing tag" inspection (`features/analysis/htmlMissingClosingTag.ts`). */
export const HTML_MISSING_CLOSING_TAG_PRODUCER = "html-missing-closing-tag";
export const HTML_MISSING_CLOSING_TAG_INSPECTION = "builtin:html-missing-closing-tag";

/** JetBrains' "Redundant measure unit" inspection (`features/analysis/cssRedundantUnit.ts`). */
export const CSS_REDUNDANT_UNIT_PRODUCER = "css-redundant-unit";
export const CSS_REDUNDANT_UNIT_INSPECTION = "builtin:css-redundant-unit";

/** JetBrains' "Misplaced @import" inspection (`features/analysis/cssMisplacedImport.ts`). */
export const CSS_MISPLACED_IMPORT_PRODUCER = "css-misplaced-import";
export const CSS_MISPLACED_IMPORT_INSPECTION = "builtin:css-misplaced-import";

/** JetBrains' "Overwritten property" inspection (`features/analysis/cssOverwrittenProperty.ts`). */
export const CSS_OVERWRITTEN_PROPERTY_PRODUCER = "css-overwritten-property";
export const CSS_OVERWRITTEN_PROPERTY_INSPECTION = "builtin:css-overwritten-property";

/** JetBrains' "Missing generic font family name" inspection (`features/analysis/cssGenericFontFamily.ts`). */
export const CSS_GENERIC_FONT_FAMILY_PRODUCER = "css-generic-font-family";
export const CSS_GENERIC_FONT_FAMILY_INSPECTION = "builtin:css-generic-font-family";

/** IDEA's "Empty element content" inspection (`features/analysis/xmlEmptyTagBody.ts`). */
export const XML_EMPTY_TAG_BODY_PRODUCER = "xml-empty-tag-body";
export const XML_EMPTY_TAG_BODY_INSPECTION = "builtin:xml-empty-tag-body";

/** IDEA's Typo options: which parts of source files are checked (plain text always is). */
export const SPELLING_OPTIONS = {
  code: "processCode",
  literals: "processLiterals",
  comments: "processComments",
} as const;

/** Checks the IDE runs itself (not a language server). */
export const BUILTIN_INSPECTIONS: readonly BuiltinInspection[] = [
  {
    id: CONFLICT_MARKERS_INSPECTION,
    producer: CONFLICT_MARKERS_PRODUCER,
    name: "Unresolved merge conflict markers",
    group: "Version control",
    description:
      "Reports the <<<<<<<, ======= and >>>>>>> lines a merge leaves in a file, whatever its language and whether or not a language server is installed.",
    defaultLevel: "error",
  },
  {
    id: DEPENDENCY_INSPECTION,
    producer: DEPENDENCY_PRODUCER,
    name: "Newer dependency version available",
    group: "Dependencies",
    description:
      "Reports newer published versions that manifest requirements in Cargo.toml, Gradle version catalogs or Maven POM files do not already allow.",
    defaultLevel: "weakWarning",
  },
  {
    id: PYTHON_REQUIREMENTS_INSPECTION,
    producer: PYTHON_REQUIREMENTS_PRODUCER,
    name: "Unsatisfied package requirements",
    group: "Python",
    description:
      "Reports requirements in requirements.txt and pyproject.toml that the project's Python interpreter does not have installed, or whose installed version does not match.",
    defaultLevel: "warning",
  },
  {
    id: CPP_UNIMPLEMENTED_INSPECTION,
    producer: CPP_UNIMPLEMENTED_PRODUCER,
    name: "Function declared but never defined",
    group: "C/C++",
    description:
      "Reports C and C++ function declarations (in headers, namespaces and classes) that clangd finds no definition for, once it has indexed the project. Pure virtual, defaulted and deleted functions, operators and Qt signals are left out.",
    defaultLevel: "weakWarning",
  },
  {
    id: CSHARP_UNUSED_TYPES_INSPECTION,
    producer: CSHARP_UNUSED_TYPES_PRODUCER,
    name: "Type is never used",
    group: "C#",
    description:
      "Reports C# classes, structs, interfaces and enums that no code in the solution outside the type itself refers to, found with Find Usages once the language server has loaded the solution. Left out, as code may use them without a reference: public and protected types of class libraries, types with attributes (serialization, reflection, [UsedImplicitly], [PublicAPI]), types a framework finds by itself (controllers, middleware, hosted services, handlers, Unity components, test classes, entry points, classes found by assembly scanning), partial and static types, and names mentioned in string literals, in Razor, XAML, JSON, XML, config or MSBuild files, or in F# or Visual Basic code.",
    defaultLevel: "weakWarning",
  },
  {
    id: "builtin:syntax",
    producer: SYNTAX_ERRORS_PRODUCER,
    name: "Syntax errors",
    group: "General",
    description:
      "Reports code the built-in parser cannot read, in files no language server checks (none is configured for the language, or it is not installed, stopped or crashed). A running language server reports syntax errors itself.",
    defaultLevel: "error",
  },
  {
    id: "builtin:file-references",
    producer: "file-references",
    name: "Unresolved file references",
    group: "General",
    description:
      "Reports paths in HTML attributes, CSS url() and @import that do not name an existing file, resolved relative to the file, the project root and its resource roots.",
  },
  {
    id: "builtin:thymeleaf-references",
    producer: "thymeleaf-references",
    name: "Unresolved template and fragment references",
    group: "Thymeleaf",
    description:
      "Reports Thymeleaf fragment expressions under src/main/resources that name a missing template, or a fragment the template does not define. Templates are looked up where application.properties or .yml puts them with spring.thymeleaf.prefix and suffix; off when the prefix is not a classpath: folder.",
    defaultLevel: "warning",
  },
  {
    id: DJANGO_MISSING_TEMPLATE_INSPECTION,
    producer: DJANGO_MISSING_TEMPLATE_PRODUCER,
    name: "Unresolved Django template reference",
    group: "Django",
    description:
      "Reports template names in {% extends %} and {% include %} tags that do not name a template in the project's or an app's templates folder. Alt+Enter offers to create the template in the project's templates folder.",
    defaultLevel: "warning",
  },
  {
    id: DJANGO_UNRESOLVED_URL_INSPECTION,
    producer: DJANGO_UNRESOLVED_URL_PRODUCER,
    name: "Unresolved Django URL reference",
    group: "Django",
    description:
      "Reports literal quoted URL names in {% url %} tags that no urls.py file of the project defines. Names whose namespace is unknown, or whose URL configuration is dynamic, external or could not be read completely, are left alone.",
    defaultLevel: "warning",
  },
  {
    id: DJANGO_UNRESOLVED_PARTIAL_INSPECTION,
    producer: DJANGO_UNRESOLVED_PARTIAL_PRODUCER,
    name: "Unresolved Django partial name",
    group: "Django",
    description:
      "Reports names in {% partial %} tags that no {% partialdef %} tag of the same template defines. Alt+Enter offers to create the partial definition after the {% partial %} tag.",
    defaultLevel: "warning",
  },
  {
    id: DJANGO_UNLOADED_TAG_INSPECTION,
    suppressId: "DjangoUnresolvedTag",
    producer: DJANGO_UNLOADED_TAG_PRODUCER,
    name: "Unresolved Django template tag",
    group: "Django",
    description:
      "Reports tags used in a Django template without a {% load %} of a project app's templatetags library or one of Django's bundled libraries that defines them. Libraries listed in the TEMPLATES settings' builtins option count as loaded. Alt+Enter offers 'Load from <library>' to insert the load tag after {% extends %} or at the top of the template.",
    defaultLevel: "warning",
  },
  {
    id: DJANGO_UNLOADED_FILTER_INSPECTION,
    suppressId: "DjangoUnresolvedFilter",
    producer: DJANGO_UNLOADED_FILTER_PRODUCER,
    name: "Unresolved Django template filter",
    group: "Django",
    description:
      "Reports filters used in a Django template without a {% load %} of a project app's templatetags library or one of Django's bundled libraries that defines them. Libraries listed in the TEMPLATES settings' builtins option count as loaded. Alt+Enter offers 'Load from <library>' to insert the load tag after {% extends %} or at the top of the template.",
    defaultLevel: "warning",
  },
  {
    id: "builtin:build",
    producer: "build",
    name: "Build problems",
    group: "General",
    description: "Compiler errors and warnings of the last Build Project, shown at their source positions.",
  },
  {
    id: JAVA_SERIAL_VERSION_INSPECTION,
    producer: "jdt-serial-version",
    name: "Serializable class without 'serialVersionUID'",
    group: "Java",
    description:
      "Reports classes that implement Serializable but declare no serialVersionUID field. Alt+Enter on the class name adds a default or a generated ID. The Java language server checks it, and restarts when this is changed.",
    defaultLevel: "warning",
    defaultEnabled: false,
  },
  {
    id: JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_INSPECTION,
    suppressId: "UnnecessaryLabelOnBreakStatement",
    producer: JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_PRODUCER,
    name: "Unnecessary label on 'break' statement",
    group: "Java",
    description:
      "Reports a labeled 'break' statement whose label names the innermost loop or 'switch' that directly wraps it, since the break already leaves it without the label. Labels needed to leave an outer loop, switch or block, and breaks inside lambdas or classes, are left alone. Alt+Enter offers 'Remove label' to write 'break;'. The inspection reads only the syntax tree.",
    defaultLevel: "warning",
  },
  {
    id: JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_INSPECTION,
    suppressId: "ForLoopReplaceableByWhile",
    producer: JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_PRODUCER,
    name: "'for' loop may be replaced by 'while' loop",
    group: "Java",
    description:
      "Reports 'for' loops that have no initializer and no update and whose condition is not 'true', such as 'for (; it.hasNext(); )'. The option Ignore 'infinite' for loops without conditions (on by default) leaves loops without a condition ('for (;;)') and loops whose condition is 'true' ('for (; true; )') alone; with the option off they are reported too. The quick fix Replace with 'while' rewrites the loop as a braced 'while' loop, keeping the condition and the body: 'for (; cond; ) body' becomes 'while (cond) { body }' and an empty body becomes '{}'. Loops with an initializer or update are left alone (JetBrains also registers an INFORMATION-level on-the-fly action for them, moving the initializer before the loop and the update into the body, which is not implemented). The check reads only the syntax tree.",
    defaultLevel: "warning",
    options: [
      {
        key: "m_ignoreLoopsWithoutConditions",
        label: "Ignore 'infinite' for loops without conditions",
        default: true,
      },
    ],
  },
  {
    id: JAVA_LONG_LITERAL_LOWERCASE_L_INSPECTION,
    suppressId: "LongLiteralEndingWithLowercaseL",
    producer: JAVA_LONG_LITERAL_LOWERCASE_L_PRODUCER,
    name: "'long' literal ending with 'l' instead of 'L'",
    group: "Java",
    description:
      "Reports a 'long' literal that ends with a lowercase 'l', such as '100l', since the letter is easily read as the digit one. Alt+Enter offers 'Replace 'l' with 'L'', which writes '100L'. The check reads only the syntax tree.",
    defaultLevel: "warning",
  },
  {
    id: JAVA_UNNECESSARY_BLOCK_STATEMENT_INSPECTION,
    suppressId: "UnnecessaryCodeBlock",
    producer: JAVA_UNNECESSARY_BLOCK_STATEMENT_PRODUCER,
    name: "Unnecessary code block",
    group: "Java",
    description:
      "Reports a block statement directly inside a method, constructor, initializer or lambda body, or directly after a 'case' or 'default' label of a 'switch' statement, since the braces can be removed without changing the code. Blocks that are the body of an 'if', 'else', loop, 'try', 'catch', 'finally', 'synchronized', method, constructor, initializer, lambda or 'switch' rule, labeled blocks, incomplete code and blocks declaring variables that conflict with the enclosing block are left alone. The option Ignore branches of 'switch' statements skips blocks directly after a 'case' or 'default' label. Alt+Enter offers 'Unwrap block' to replace the braces with the statements inside, keeping comments and indentation. The inspection is on by default at JetBrains' INFORMATION level, which OpenIDEA shows with the 'none' (hint) level; the check reads only the syntax tree.",
    // As in JetBrains, INFORMATION means no highlighting by default (`none` maps to the hint severity).
    defaultLevel: "none",
    options: [{ key: "ignoreSwitchBranches", label: "Ignore branches of 'switch' statements", default: false }],
  },
  {
    id: "builtin:phpstan",
    producer: "phpstan",
    name: "PHPStan",
    group: "PHP",
    description:
      "Errors the project's vendor/bin/phpstan reports in a PHP file when it is saved, shown at their lines. PHPStan reads phpstan.neon, phpstan.neon.dist or phpstan.dist.neon from the project root, or the configuration file chosen in Settings › Languages & Frameworks › PHP. Each rule PHPStan has reported is listed below by its identifier and can be turned off or re-graded on its own.",
    defaultLevel: "warning",
    byCode: true,
  },
  {
    id: PHP_UNNECESSARY_STOP_STATEMENT_INSPECTION,
    suppressId: "PhpUnnecessaryStopStatement",
    producer: PHP_UNNECESSARY_STOP_STATEMENT_PRODUCER,
    name: "Unnecessary 'return/continue' statement",
    group: "PHP",
    description:
      "Reports unnecessary return and continue statements that can be safely removed: a bare 'return;' that is the last statement of a function or method, and a bare 'continue;' that is the last statement of a loop. Alt+Enter removes the statement, together with its line when it is alone on it. Return or continue statements with an expression, unbraced loop bodies, statements inside nested blocks such as 'if', 'switch', 'try' or 'finally', closures and incomplete code are left alone. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
  {
    id: PHP_TRADITIONAL_ARRAY_LITERAL_INSPECTION,
    suppressId: "PhpTraditionalSyntaxArrayLiteralInspection",
    producer: PHP_TRADITIONAL_ARRAY_LITERAL_PRODUCER,
    name: "Traditional syntax array literal detected",
    group: "PHP",
    description:
      "Reports traditional array syntax (array()) in array literals and suggests replacing it with short array syntax ([]), turning array(1, 2) into [1, 2] and converting the array() literals nested in it together. Short array literals, Foo::array(...) method calls, incomplete literals, and 'array' in comments, strings, types, attributes and named arguments are left alone. Alt+Enter offers Convert to short array syntax. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
    defaultEnabled: false,
  },
  {
    id: PHP_UNNECESSARY_DOUBLE_QUOTES_INSPECTION,
    suppressId: "PhpUnnecessaryDoubleQuotesInspection",
    producer: PHP_UNNECESSARY_DOUBLE_QUOTES_PRODUCER,
    name: "Double quotes are unnecessary",
    group: "PHP",
    description:
      "Reports double-quoted string literals that do not contain string interpolation, escape sequences or single quotes, so they can be written with single quotes instead. Any backslash counts as an escape sequence, even before another backslash, a double quote or a dollar sign, so strings with escapes are left alone; interpolated variables such as $name, {$name} or ${name}, strings containing a single quote, heredoc and nowdoc literals, and strings in embedded non-PHP code are left alone too. The 'Replace unnecessary double quotes' quick fix rewrites the literal with single quotes, keeping its value. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
    defaultEnabled: false,
  },
  {
    id: CUCUMBER_UNDEFINED_STEP_INSPECTION,
    producer: CUCUMBER_UNDEFINED_STEP_PRODUCER,
    name: "Undefined step",
    group: "Gherkin",
    description:
      "Reports steps of a .feature file that no step definition of the project matches (Cucumber expressions and regular expressions, in JavaScript, TypeScript, Java and Kotlin files). Projects without step definitions in those files are not checked. Alt+Enter creates the definition.",
    defaultLevel: "warning",
  },
  {
    id: "builtin:github-workflow-undefined-needs",
    producer: WORKFLOW_UNDEFINED_NEEDS_PRODUCER,
    name: "Undefined job dependency",
    group: "GitHub Actions",
    description:
      "Reports names in the 'needs' of a GitHub workflow job that no job of the workflow has. GitHub does not run such a workflow.",
    defaultLevel: "error",
  },
  {
    id: "builtin:github-workflow-cyclic-needs",
    producer: WORKFLOW_CYCLIC_NEEDS_PRODUCER,
    name: "Cyclic job dependency",
    group: "GitHub Actions",
    description:
      "Reports 'needs' of a GitHub workflow job that make the job wait for itself, directly or through other jobs. GitHub does not run such a workflow.",
    defaultLevel: "error",
  },
  {
    id: PYTHON_CIRCULAR_BASES_INSPECTION,
    suppressId: "PyCircularInheritance",
    producer: PYTHON_CIRCULAR_BASES_PRODUCER,
    name: "Circular inheritance",
    group: "Python",
    description:
      "Reports a Python class that ends up among its own ancestors: Python raises 'Cannot create a consistent MRO' when the module is imported.",
    defaultLevel: "error",
  },
  {
    id: PYTHON_OVERRIDE_INSPECTION,
    suppressId: "PyOverrideDecorator",
    producer: PYTHON_OVERRIDE_PRODUCER,
    name: "Inconsistent '@override'",
    group: "Python",
    description:
      "Reports a method marked typing.override that no base class declares. Only hierarchies the IDE's index knows completely are checked: a base outside the project may declare the method, so those are left alone.",
    defaultLevel: "warning",
  },
  {
    id: PYTHON_ABSTRACT_METHOD_INSPECTION,
    suppressId: "PyAbstractClass",
    producer: PYTHON_ABSTRACT_METHOD_PRODUCER,
    name: "Abstract method not implemented",
    group: "Python",
    description:
      "Reports a class that leaves a base class's @abstractmethod unimplemented, in a hierarchy the IDE's index knows completely. A class that declares an abstract method of its own is abstract, so it is not reported.",
    defaultLevel: "warning",
  },
  {
    id: PYTHON_REDUNDANT_OVERRIDE_INSPECTION,
    suppressId: "PyRedundantOverride",
    producer: PYTHON_REDUNDANT_OVERRIDE_PRODUCER,
    name: "Redundant override",
    group: "Python",
    description:
      "Reports a method whose body only repeats the inherited one — 'pass' over a method that does nothing, or calling 'super()' with the same arguments — so the override can be removed.",
    defaultLevel: "weakWarning",
  },
  {
    id: PYTHON_METHOD_MAY_BE_STATIC_INSPECTION,
    suppressId: "PyMethodMayBeStatic",
    producer: PYTHON_METHOD_MAY_BE_STATIC_PRODUCER,
    name: "Method may be static",
    group: "Python",
    description:
      "Reports a method that never uses 'self': it can be a @staticmethod. Methods with decorators, dunder methods, stubs (pass, '...', a docstring or one raise) and methods that use super() are left alone, as are methods that override a base class's and classes whose hierarchy the IDE's index does not know completely. Alt+Enter makes the method static.",
    defaultLevel: "weakWarning",
  },
  {
    id: "builtin:sql",
    producer: "sql-inspections",
    name: "Unresolved database references",
    group: "SQL",
    description:
      "Reports tables, columns and aliases in query consoles that the data source's schema does not contain.",
  },
  {
    id: HTML_REQUIRED_ALT_ATTRIBUTE_INSPECTION,
    suppressId: "HtmlRequiredAltAttribute",
    producer: HTML_REQUIRED_ALT_ATTRIBUTE_PRODUCER,
    name: "Missing required 'alt' attribute",
    group: "HTML",
    description:
      "Reports an HTML area, img, applet or input[type=image] element that has no alt attribute. Custom elements (tag names with a hyphen), input elements whose type is missing or is not image, and files in other languages are left alone. Alt+Enter inserts an empty alt attribute before the end of the tag, reusing the quote style of the tag's existing attributes. The check reads only the syntax tree.",
    defaultLevel: "warning",
  },
  {
    id: HTML_EXTRA_CLOSING_TAG_INSPECTION,
    suppressId: "HtmlExtraClosingTag",
    producer: HTML_EXTRA_CLOSING_TAG_PRODUCER,
    name: "Redundant closing tag",
    group: "HTML",
    description:
      "Reports closing tags of HTML void elements, such as </br> after <br> or </img> after <img>, that never take a closing tag. The closing tag must directly follow its element, with only whitespace between; standalone closing tags, closing tags whose element is not right before them, non-void elements, custom elements, namespaced names and content inside SVG or MathML are left alone. Alt+Enter removes the extra closing tag. The check reads only the syntax tree.",
    defaultLevel: "warning",
  },
  {
    id: HTML_REQUIRED_TITLE_ELEMENT_INSPECTION,
    suppressId: "HtmlRequiredTitleElement",
    producer: HTML_REQUIRED_TITLE_ELEMENT_PRODUCER,
    name: "Missing required 'title' element",
    group: "HTML",
    description:
      "Reports an HTML <head> element that has no direct <title> child. Tag names are matched ignoring case, and a title nested inside another element does not count. Custom elements (tag names with a hyphen) and files in other languages are left alone; a self-closing <head/> is reported too, since browsers treat it as an open head. Alt+Enter adds <title></title> before </head>, on its own line one indent step deeper than the head when the closing tag is alone on its line, and expands <head/> to <head><title></title></head>; a head with no closing tag gets no quick fix. The check reads only the syntax tree.",
    defaultLevel: "warning",
  },
  {
    id: HTTP_JSON_BODY_INSPECTION,
    producer: HTTP_JSON_BODY_PRODUCER,
    name: "Invalid JSON request body",
    group: "HTTP Client",
    description:
      "Reports JSON syntax errors in HTTP Client (.http / .rest) request bodies with a JSON Content-Type or a headerless JSON-like body, while accepting {{variable}} placeholders.",
    defaultLevel: "error",
  },
  {
    id: GRADLE_CATALOG_REFERENCE_INSPECTION,
    producer: GRADLE_CATALOG_REFERENCE_PRODUCER,
    name: "Unresolved reference in version catalog",
    group: "Gradle",
    description:
      "Reports version.ref values and bundle members in a Gradle version catalog that name no version or library of the catalog. Gradle rejects such a catalog.",
    defaultLevel: "warning",
  },
  {
    id: MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION,
    producer: MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER,
    name: "Duplicate dependencies",
    group: "Maven",
    description:
      "Reports duplicate <dependency> declarations with the same groupId, artifactId, type and classifier inside a Maven POM <dependencies> block. Alt+Enter removes the duplicate declaration.",
    defaultLevel: "warning",
  },
  {
    id: MAVEN_UNDEFINED_PROPERTY_INSPECTION,
    producer: MAVEN_UNDEFINED_PROPERTY_PRODUCER,
    name: "Undefined Maven property",
    group: "Maven",
    description:
      "Reports ${property} references in a Maven POM that no property in the POM, its parent chain, active profiles or Maven built-ins defines. Alt+Enter adds the property to <properties>.",
    defaultLevel: "warning",
  },
  {
    id: MAVEN_MISSING_COORDINATE_INSPECTION,
    producer: MAVEN_MISSING_COORDINATE_PRODUCER,
    name: "Missing Maven coordinate",
    group: "Maven",
    description:
      "Reports required <groupId>, <artifactId> or <version> children missing from a Maven POM <dependency> or <parent> element. Alt+Enter adds the missing element.",
    defaultLevel: "error",
  },
  {
    id: MAVEN_MISSING_VERSION_INSPECTION,
    producer: MAVEN_MISSING_VERSION_PRODUCER,
    name: "Missing dependency version",
    group: "Maven",
    description:
      "Reports <dependency> declarations with no <version> and no <dependencyManagement> entry providing one.",
    defaultLevel: "error",
  },
  {
    id: MAVEN_INVALID_MODEL_VALUE_INSPECTION,
    producer: MAVEN_INVALID_MODEL_VALUE_PRODUCER,
    name: "Invalid Maven model value",
    group: "Maven",
    description: "Reports <scope>, <packaging>, <optional> or <modelVersion> values Maven does not accept.",
    defaultLevel: "warning",
  },
  {
    id: MAVEN_DUPLICATE_DEFINITION_INSPECTION,
    producer: MAVEN_DUPLICATE_DEFINITION_PRODUCER,
    name: "Duplicate Maven definition",
    group: "Maven",
    description:
      "Reports duplicate <property>, <plugin>, <profile> or <repository> declarations in a Maven POM. Alt+Enter removes a duplicate that repeats the first declaration exactly.",
    defaultLevel: "warning",
  },
  {
    id: MAVEN_UNKNOWN_ELEMENT_INSPECTION,
    producer: MAVEN_UNKNOWN_ELEMENT_PRODUCER,
    name: "Unknown Maven element",
    group: "Maven",
    description:
      "Reports elements the Maven model schema (maven-4.0.0.xsd) does not allow in their context — usually a misspelled tag name like <dependancies>.",
    defaultLevel: "error",
  },
  {
    id: "builtin:editorconfig-invalid-value",
    producer: EDITORCONFIG_INVALID_VALUE_PRODUCER,
    name: "Invalid property value",
    group: "EditorConfig",
    description:
      "Reports values in .editorconfig that the IDE does not read for the property, such as 'spaces' for indent_style or a comment after the value.",
    defaultLevel: "warning",
  },
  {
    id: "builtin:editorconfig-duplicate-property",
    producer: EDITORCONFIG_DUPLICATE_PROPERTY_PRODUCER,
    name: "Duplicate property",
    group: "EditorConfig",
    description:
      "Reports properties in .editorconfig that a later line of the same section sets again. The last one applies. Alt+Enter removes the overridden line.",
    defaultLevel: "warning",
  },
  {
    id: "builtin:editorconfig-misplaced-root",
    producer: EDITORCONFIG_MISPLACED_ROOT_PRODUCER,
    name: "'root' inside a section",
    group: "EditorConfig",
    description:
      "Reports 'root' in a section of .editorconfig, where it has no effect: it belongs above the first section. Alt+Enter moves it to the top of the file.",
    defaultLevel: "warning",
  },
  {
    id: "builtin:editorconfig-duplicate-section",
    producer: EDITORCONFIG_DUPLICATE_SECTION_PRODUCER,
    name: "Duplicate section",
    group: "EditorConfig",
    description:
      "Reports sections of .editorconfig with the same file pattern. Alt+Enter merges two of them when no file gets another value from it.",
    defaultLevel: "warning",
  },
  {
    id: "builtin:editorconfig-space-in-pattern",
    producer: EDITORCONFIG_SPACE_IN_PATTERN_PRODUCER,
    name: "Space in file pattern",
    group: "EditorConfig",
    description:
      "Reports spaces around the alternatives in a file pattern of .editorconfig: [*.{js, ts}] does not match .ts files. Alt+Enter removes them.",
    defaultLevel: "warning",
  },
  {
    id: "builtin:editorconfig-overridden-property",
    producer: EDITORCONFIG_OVERRIDDEN_PROPERTY_PRODUCER,
    name: "Overridden property",
    group: "EditorConfig",
    description:
      "Reports properties in .editorconfig that a later section sets again for all the same files, as [*] after [*.md] does. Alt+Enter removes them.",
    defaultLevel: "warning",
  },
  {
    id: "builtin:editorconfig-redundant-property",
    producer: EDITORCONFIG_REDUNDANT_PROPERTY_PRODUCER,
    name: "Redundant property",
    group: "EditorConfig",
    description:
      "Reports properties in .editorconfig that repeat the value the same files already have from an earlier section. Alt+Enter removes them.",
    defaultLevel: "weakWarning",
  },
  {
    id: "builtin:editorconfig-unnecessary-braces",
    producer: EDITORCONFIG_UNNECESSARY_BRACES_PRODUCER,
    name: "Unnecessary braces",
    group: "EditorConfig",
    description:
      "Reports braces around a single name in a file pattern of .editorconfig: in other tools [*.{js}] can match only files that end with .{js}. Alt+Enter removes the braces.",
    defaultLevel: "warning",
  },
  {
    id: "builtin:editorconfig-redundant-alternative",
    producer: EDITORCONFIG_REDUNDANT_ALTERNATIVE_PRODUCER,
    name: "Duplicate or redundant pattern",
    group: "EditorConfig",
    description:
      "Reports alternatives in a file pattern of .editorconfig that are listed twice, as in [*.{js,ts,js}], or that another one covers, as in [{*.js,*}]. Alt+Enter removes them.",
    defaultLevel: "warning",
  },
  {
    id: MARKDOWN_OUTDATED_TOC_INSPECTION,
    producer: MARKDOWN_OUTDATED_TOC_PRODUCER,
    name: "Outdated table of contents",
    group: "Markdown",
    description:
      "Reports a table of contents between two <!-- TOC --> comments whose entries differ from the headings of the Markdown file. Alt+Enter updates it.",
    defaultLevel: "warning",
  },
  {
    id: MARKDOWN_HEADER_SPACE_INSPECTION,
    producer: MARKDOWN_HEADER_SPACE_PRODUCER,
    name: "Missing space after header marker",
    group: "Markdown",
    description:
      "Reports text such as '##Title' at the start of a Markdown paragraph: without a space after '#' it is not a heading. A number after '#', as in '#12', is not reported. Alt+Enter inserts the space.",
    defaultLevel: "warning",
  },
  {
    id: MARKDOWN_PIPE_IN_CODE_SPAN_INSPECTION,
    producer: MARKDOWN_PIPE_IN_CODE_SPAN_PRODUCER,
    name: "Unescaped pipe in code span",
    group: "Markdown",
    description:
      "Reports code spans in a Markdown table with an unescaped '|', such as `a|b`: it starts a new cell there too. In the header, it keeps the table from showing. Alt+Enter escapes it.",
    defaultLevel: "warning",
  },
  {
    id: MARKDOWN_LINK_SPACES_INSPECTION,
    producer: MARKDOWN_LINK_SPACES_PRODUCER,
    name: "Links should not contain spaces",
    group: "Markdown",
    description:
      "Reports links and images of a Markdown file whose address is a file path with spaces, such as '[Notes](some file.md)': Markdown shows them as text. Alt+Enter replaces the spaces with '%20'.",
    defaultLevel: "warning",
  },
  {
    id: MARKDOWN_UNUSED_LINK_DEFINITION_INSPECTION,
    producer: MARKDOWN_UNUSED_LINK_DEFINITION_PRODUCER,
    name: "Unused link definition",
    group: "Markdown",
    description: "Reports link definitions in Markdown ([label]: address) that no link or image of the file refers to.",
    defaultLevel: "warning",
  },
  {
    id: MARKDOWN_DUPLICATE_LINK_DEFINITION_INSPECTION,
    producer: MARKDOWN_DUPLICATE_LINK_DEFINITION_PRODUCER,
    name: "Duplicate link definition",
    group: "Markdown",
    description:
      "Reports link definitions in Markdown ([label]: address) whose label an earlier one has. The first one applies.",
    defaultLevel: "warning",
  },
  {
    id: MARKDOWN_UNRESOLVED_LINK_LABEL_INSPECTION,
    producer: MARKDOWN_UNRESOLVED_LINK_LABEL_PRODUCER,
    name: "Unresolved link label",
    group: "Markdown",
    description:
      "Reports labels in Markdown links and images, such as [text][label], that no link definition ([label]: address) of the file has. They show as plain text. [label] without a text is reported only for images.",
    defaultLevel: "warning",
  },
  {
    id: SPELLING_INSPECTION,
    producer: SPELLING_PRODUCER,
    name: "Typo",
    group: "Proofreading",
    description:
      "Reports misspelt words in comments, string literals and the names declarations introduce (camelCase and snake_case parts checked separately), and in plain text and Markdown. Agent nouns of known words (checkpointer) and, in names, two known words run together (filepath) are accepted. Words can be saved to the project or application dictionary (Editor › Natural Languages › Spelling). Correcting a name renames the symbol and its references.",
    defaultLevel: "typo",
    options: [
      { key: SPELLING_OPTIONS.code, label: "Process code", default: true },
      { key: SPELLING_OPTIONS.literals, label: "Process literals", default: true },
      { key: SPELLING_OPTIONS.comments, label: "Process comments", default: true },
    ],
  },
  {
    id: JS_SHORTHAND_PROPERTY_INSPECTION,
    suppressId: "ES6ShorthandObjectProperty",
    producer: JS_SHORTHAND_PROPERTY_PRODUCER,
    name: "Property can be replaced with shorthand",
    group: "JavaScript and TypeScript",
    description:
      "Reports object literal and destructuring properties whose key and value are the same name, such as {foo: foo}, and offers to replace them with the shorthand form {foo}. A destructuring default such as {foo: foo = 1} becomes {foo = 1}. The reverse action expands a shorthand property: {foo} becomes {foo: foo} and {foo = 1} becomes {foo: foo = 1}. Computed and string keys, methods, getters and setters, rest properties and properties with comments inside are left alone, as is a property named __proto__ in an object literal, where the longhand form sets the prototype.",
    // As in WebStorm, not highlighted by default; the action is offered at the caret either way.
    defaultLevel: "none",
  },
  {
    id: PYTHON_SIMPLIFY_BOOLEAN_CHECK_INSPECTION,
    suppressId: "PySimplifyBooleanCheck",
    producer: PYTHON_SIMPLIFY_BOOLEAN_CHECK_PRODUCER,
    name: "Redundant boolean variable check",
    group: "Python",
    description:
      "Reports comparisons with True, False, [] and, unless 'Ignore comparison to zero' is on, 0 in 'if', 'elif' and 'while' conditions that can be replaced by the value itself or its negation. Syntax only: comparisons with 'is' and 'is not' are not reported. Alt+Enter replaces the comparison with the simplified expression.",
    defaultLevel: "weakWarning",
    options: [{ key: "ignoreComparisonToZero", label: "Ignore comparison to zero", default: true }],
  },
  {
    id: PYTHON_LOOP_TARGET_INSPECTION,
    suppressId: "PyAssignmentToLoopOrWithParameter",
    producer: PYTHON_LOOP_TARGET_PRODUCER,
    name: "Assignments to 'for' loop or 'with' statement parameter",
    group: "Python",
    description:
      "Reports a target of a `for` loop or a `with` statement that repeats a name already bound by an enclosing `for` or `with` target in the same function. The name `_` is ignored, and attribute and subscript targets are not checked. Inner statements in a parent `for` loop's `else` branch are allowed, and nested functions, classes and lambdas are separate scopes. This is a syntax-only check with no quick fix.",
    defaultLevel: "weakWarning",
  },
  {
    id: PYTHON_SINGLE_QUOTED_DOCSTRING_INSPECTION,
    suppressId: "PySingleQuotedDocstring",
    producer: PYTHON_SINGLE_QUOTED_DOCSTRING_PRODUCER,
    name: "Single quoted docstring",
    group: "Python",
    description:
      "Reports module, class and function docstrings whose delimiters are not triple double quotes, including single-quoted, double-quoted and triple-single-quoted strings. Alt+Enter converts the docstring to the triple double-quoted string form, keeping its prefix and escaping quotes when needed. Empty docstrings are not reported.",
    defaultLevel: "weakWarning",
  },
  {
    id: PYTHON_SHADOWING_NAMES_INSPECTION,
    suppressId: "PyShadowingNames",
    producer: PYTHON_SHADOWING_NAMES_PRODUCER,
    name: "Shadowing names from outer scopes",
    group: "Python",
    description:
      "Reports a name, parameter or nested definition that shadows a binding from an enclosing scope. 'self', '_' and underscore-prefixed parameters, class-level definitions, names declared 'global' or 'nonlocal' and comprehension variables are left alone. Alt+Enter renames the element.",
    defaultLevel: "weakWarning",
  },
  {
    id: JINJA_MISSING_TEMPLATE_INSPECTION,
    producer: JINJA_MISSING_TEMPLATE_PRODUCER,
    name: "Unresolved Jinja2 template reference",
    group: "Django",
    description:
      "Reports Jinja2 template names in {% extends %}, {% include %}, {% import %} and {% from %} tags that do not name a template in the project's templates folders. Dynamic names and includes with 'ignore missing' are left alone. Alt+Enter offers to create the template in the project's templates folder.",
    defaultLevel: "warning",
  },
  {
    id: PYTHON_UNNECESSARY_BACKSLASH_INSPECTION,
    suppressId: "PyUnnecessaryBackslash",
    producer: PYTHON_UNNECESSARY_BACKSLASH_PRODUCER,
    name: "Redundant backslash",
    group: "Python",
    description:
      "Reports a backslash line continuation inside parentheses, brackets, braces, parameter lists or argument lists where the brackets already join the lines. Backslashes outside brackets and inside strings or comments are not reported. Alt+Enter removes the unnecessary backslash.",
    defaultLevel: "warning",
  },
  {
    id: PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_INSPECTION,
    suppressId: "PyMethodFirstArgAssignment",
    producer: PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_PRODUCER,
    name: "Reassigning the first argument of a method",
    group: "Python",
    description:
      "Reports a method's first parameter, such as self or cls, being reassigned in the method body, including inside nested functions and as a nested function or class name. Static methods, class bodies, module-level code and first parameters declared as *args or **kwargs are not checked. This is a syntax-only check with no quick fix.",
    defaultLevel: "warning",
  },
  {
    id: PYTHON_CHAINED_COMPARISONS_INSPECTION,
    suppressId: "PyChainedComparisons",
    producer: PYTHON_CHAINED_COMPARISONS_PRODUCER,
    name: "Too complex chained comparisons",
    group: "Python",
    description:
      "Reports an 'and' chain of comparisons that share an operand and can be written as one comparison chain, such as 'a < b and b < c' for 'a < b < c'. Existing chains are flattened, and operators are inverted when the shared operand is on the left. Comparisons with 'in', 'is', 'not in' and 'is not', parenthesized comparisons, and chains containing comments or line breaks are left alone. Chained comparisons with a constant as the shared operand are reported unless 'Ignore statements with a constant in the middle' is on. Alt+Enter simplifies the chain.",
    defaultLevel: "weakWarning",
    options: [
      {
        key: "ignoreConstantInTheMiddle",
        label: "Ignore statements with a constant in the middle",
        default: false,
      },
    ],
  },
  {
    id: PYTHON_REDUNDANT_PARENTHESES_INSPECTION,
    suppressId: "PyRedundantParentheses",
    producer: PYTHON_REDUNDANT_PARENTHESES_PRODUCER,
    name: "Redundant parentheses",
    group: "Python",
    description:
      "Reports parentheses that do not change how an expression is read: around a name or literal, the condition of an 'if', 'elif' or 'while' statement, the value of a 'return' or 'yield', an 'and' or 'or' group whose operands are both parenthesized, nested parentheses and an empty base class list such as 'class A():'. Parentheses that span lines, contain comments or surround tuples outside 'return' and 'yield' are left alone. Alt+Enter removes the redundant parentheses. The options skip a literal or name that is an operand of '%', tuples in 'return' and 'yield', and empty base class lists.",
    defaultLevel: "weakWarning",
    options: [
      { key: "myIgnorePercOperator", label: "Ignore argument of % operator", default: false },
      { key: "myIgnoreTupleInReturn", label: "Ignore tuples", default: false },
      { key: "myIgnoreEmptyBaseClasses", label: "Ignore empty lists of base classes", default: false },
    ],
  },
  {
    id: DJANGO_URL_ARGUMENTS_INSPECTION,
    suppressId: "DjangoUrlArguments",
    producer: DJANGO_URL_ARGUMENTS_PRODUCER,
    name: "Incorrect arguments in the {% url %} tag",
    group: "Django",
    description:
      "Reports arguments in {% url %} tags that do not match the URL pattern: missing required arguments, unknown or extra arguments, and literal values that do not match the route's converter or regular expression. Names whose URL configuration is dynamic, external or could not be read, names defined by several patterns with different arguments, and optional regex groups are left alone.",
    defaultLevel: "warning",
  },
  {
    id: JS_OPERATOR_ASSIGNMENT_INSPECTION,
    suppressId: "AssignmentReplaceableWithOperatorAssignmentJS",
    producer: JS_OPERATOR_ASSIGNMENT_PRODUCER,
    name: "Assignment can be replaced with operator assignment",
    group: "JavaScript and TypeScript",
    description:
      "Reports an assignment that repeats its target on the left of a binary expression, such as x = x + 1, and offers to replace it with the operator assignment x += 1. Works for +, -, *, /, %, **, <<, >>, >>>, &, | and ^. The target must be a variable or a plain property access such as obj.count or this.total, without calls, computed keys, optional chains or type assertions, and the binary expression must start with that same target. Assignments whose right side reassigns the target or its base, expressions with comments inside and incomplete code are left alone. Comparisons and &&, || and ?? are not reported.",
    defaultLevel: "warning",
    defaultEnabled: false,
  },
  {
    id: JS_ARROW_FUNCTION_BRACES_INSPECTION,
    suppressId: "JSArrowFunctionBracesCanBeRemoved",
    producer: JS_ARROW_FUNCTION_BRACES_PRODUCER,
    name: "Redundant braces around arrow function body",
    group: "JavaScript and TypeScript",
    description:
      "Reports braces around an arrow function body that holds only a return statement, such as (x) => { return x + 1; }, and offers to remove the braces and the return: (x) => x + 1. The expression is wrapped in parentheses when needed, as for an object literal. Comments inside the braces, directive prologues, blocks with several statements and incomplete code are left alone.",
    defaultLevel: "none",
  },
  {
    id: JS_STRING_CONCATENATION_INSPECTION,
    suppressId: "JSStringConcatenationToES6Template",
    producer: JS_STRING_CONCATENATION_PRODUCER,
    name: "String concatenation is used instead of template literal",
    group: "JavaScript and TypeScript",
    description:
      'Reports a + chain that joins string literals and expressions, such as "result: " + a + ".", and offers to replace it with a template literal: `result: ${a}.`. The chain must start with a string literal and contain at least one expression; chains of constants and chains with comments are left alone.',
    // As in WebStorm, INFORMATION means no highlighting by default; the action is offered at the caret either way.
    defaultLevel: "none",
  },
  {
    id: REGEXP_DUPLICATE_BRANCH_INSPECTION,
    suppressId: "RegExpDuplicateAlternationBranch",
    producer: REGEXP_DUPLICATE_BRANCH_PRODUCER,
    name: "Duplicate branch in alternation",
    group: "RegExp",
    description:
      "Reports a branch that repeats an earlier one in a regular expression literal in JavaScript and TypeScript, such as the second alpha in /alpha|bravo|alpha/. It can never match anything the first one doesn't. Alt+Enter removes it. Branches with a capturing group are left alone, because removing one would renumber the groups after it.",
    defaultLevel: "warning",
  },
  {
    id: REGEXP_EMPTY_ALTERNATION_BRANCH_INSPECTION,
    suppressId: "RegExpEmptyAlternationBranch",
    producer: REGEXP_EMPTY_ALTERNATION_BRANCH_PRODUCER,
    name: "Empty branch in alternation",
    group: "RegExp",
    description:
      "Reports an empty branch in an alternation in a regular expression literal in JavaScript and TypeScript, such as the one in /(alpha||bravo)/. It matches the empty string, which is usually not what is meant. Alt+Enter removes it. A single empty branch at the start or the end of an alternation is not reported.",
    defaultLevel: "warning",
  },
  {
    id: REGEXP_REPEATED_SPACE_INSPECTION,
    suppressId: "RegExpRepeatedSpace",
    producer: REGEXP_REPEATED_SPACE_PRODUCER,
    name: "Consecutive spaces",
    group: "RegExp",
    description:
      "Reports two or more consecutive spaces in a regular expression literal in JavaScript and TypeScript. It is hard to see how many there are. Alt+Enter replaces them with a single space and a counted quantifier.",
    defaultLevel: "warning",
  },
  {
    id: REGEXP_DUPLICATE_CHARACTER_INSPECTION,
    suppressId: "RegExpDuplicateCharacterInClass",
    producer: REGEXP_DUPLICATE_CHARACTER_PRODUCER,
    name: "Duplicate character in character class",
    group: "RegExp",
    description:
      "Reports a character or a predefined class such as \\w that repeats an earlier one in a character class of a regular expression literal in JavaScript and TypeScript, such as the second a in /[aabc]/. It can be removed without changing what the expression matches, and Alt+Enter does so. Characters that a range or a predefined class in the same brackets already covers are not reported.",
    defaultLevel: "warning",
  },
  {
    id: REGEXP_SUSPICIOUS_BACK_REFERENCE_INSPECTION,
    suppressId: "RegExpSuspiciousBackref",
    producer: REGEXP_SUSPICIOUS_BACK_REFERENCE_PRODUCER,
    name: "Suspicious back reference",
    group: "RegExp",
    description:
      "Reports a back reference to a group that can't have matched when it is reached, in a regular expression literal in JavaScript and TypeScript: the group is defined later, as in /\\1(abc)/, is in another branch, as in /a(b)c|(xy)\\1z/, contains the reference, or is in a negative lookaround. In JavaScript such a reference matches the empty string, so the expression matches more than it says.",
    defaultLevel: "warning",
  },
  {
    id: REGEXP_OCTAL_ESCAPE_INSPECTION,
    suppressId: "RegExpOctalEscape",
    producer: REGEXP_OCTAL_ESCAPE_PRODUCER,
    name: "Octal escape",
    group: "RegExp",
    description:
      "Reports an octal escape in a regular expression literal in JavaScript and TypeScript, such as /\\033\\[/. It is easily confused with a back reference: /\\1/ is an octal escape only as long as the expression has no group. Alt+Enter replaces it with a hexadecimal escape: \\x1b.",
    // As in IDEA, INFORMATION means no highlighting by default; the action is offered at the caret either way.
    defaultLevel: "none",
  },
  {
    id: REGEXP_SINGLE_CHAR_ALTERNATION_INSPECTION,
    suppressId: "RegExpSingleCharAlternation",
    producer: REGEXP_SINGLE_CHAR_ALTERNATION_PRODUCER,
    name: "Single character alternation",
    group: "RegExp",
    description:
      "Reports an alternation of single characters in a regular expression literal in JavaScript and TypeScript, such as a|b|c. The character class [abc] matches the same, is simpler and can be faster. Alt+Enter replaces the alternation with it.",
    defaultLevel: "warning",
  },
  {
    id: REGEXP_UNNECESSARY_NON_CAPTURING_GROUP_INSPECTION,
    suppressId: "RegExpUnnecessaryNonCapturingGroup",
    producer: REGEXP_UNNECESSARY_NON_CAPTURING_GROUP_PRODUCER,
    name: "Unnecessary non-capturing group",
    group: "RegExp",
    description:
      "Reports a non-capturing group that changes nothing in a regular expression literal in JavaScript and TypeScript, such as the one in /abc (?:def) ghi/. Without it the expression matches the same and is easier to read. Alt+Enter removes its parentheses.",
    defaultLevel: "warning",
  },
  {
    id: REGEXP_REDUNDANT_ESCAPE_INSPECTION,
    suppressId: "RegExpRedundantEscape",
    producer: REGEXP_REDUNDANT_ESCAPE_PRODUCER,
    name: "Redundant character escape",
    group: "RegExp",
    description:
      "Reports an escaped character that means the same without its backslash in a regular expression literal in JavaScript and TypeScript, such as the ones in /\\-\\;[\\.]/, which is /-;[.]/. Escaped braces and square brackets are not reported: they are easier to read with the backslash. Alt+Enter removes the backslash.",
    defaultLevel: "warning",
  },
  {
    id: REGEXP_SIMPLIFIABLE_INSPECTION,
    suppressId: "RegExpSimplifiable",
    producer: REGEXP_SIMPLIFIABLE_PRODUCER,
    name: "Regular expression can be simplified",
    group: "RegExp",
    description:
      "Reports a part of a regular expression literal in JavaScript and TypeScript that has a shorter equivalent: [a] is a, [^\\d] is \\D, [a-a] is [a], xx* is x+, and the quantifiers {0,1}, {0,} and {1,} are ?, * and +. A quantifier {1} is redundant. Alt+Enter replaces or removes it.",
    defaultLevel: "weakWarning",
  },
  {
    id: REGEXP_UNEXPECTED_ANCHOR_INSPECTION,
    suppressId: "RegExpUnexpectedAnchor",
    producer: REGEXP_UNEXPECTED_ANCHOR_PRODUCER,
    name: "Begin or end anchor in unexpected position",
    group: "RegExp",
    description:
      "Reports a ^ or $ that can't match where it is, in a regular expression literal in JavaScript and TypeScript: something always comes before the ^, as in /a^b/, or after the $, as in /a$b/. With the m flag they also match at line terminators, so /a\\n^b/m is not reported. An anchor meant as a character needs a backslash: \\^ or \\$.",
    defaultLevel: "warning",
  },
  {
    id: DJANGO_CLOSE_TAG_INSPECTION,
    suppressId: "DjangoCloseTag",
    producer: DJANGO_CLOSE_TAG_PRODUCER,
    name: "Mismatched opening and closing tags",
    group: "Django",
    description:
      "Reports block tags in Django templates that have no matching closing tag, closing tags without an opening tag, and middle tags such as {% else %} or {% empty %} outside the block that accepts them. Unknown custom tags and the content of {% comment %} and {% verbatim %} blocks are left alone.",
    defaultLevel: "warning",
  },
  {
    id: DJANGO_BROKEN_LINE_COMMENT_INSPECTION,
    suppressId: "DjangoBrokenLineComment",
    producer: DJANGO_BROKEN_LINE_COMMENT_PRODUCER,
    name: "Broken line comment",
    group: "Django",
    description:
      "Reports one-line Django template comments that start with {# without ending in #} on the same line, or end with #} without an opening {#. The content of {% comment %} and {% verbatim %} blocks is left alone.",
    defaultLevel: "warning",
  },
  {
    id: DJANGO_DUPLICATED_BLOCK_NAMES_INSPECTION,
    suppressId: "DuplicatedBlockNames",
    producer: DJANGO_DUPLICATED_BLOCK_NAMES_PRODUCER,
    name: "Duplicated block names",
    group: "Django",
    description: "Reports duplicated block names in Django templates.",
    defaultLevel: "warning",
  },
  {
    id: DJANGO_END_BLOCK_NAMES_INSPECTION,
    suppressId: "EndBlockNames",
    producer: DJANGO_END_BLOCK_NAMES_PRODUCER,
    name: "Django endblock name doesn't match the block name",
    group: "Django",
    description:
      "Reports incorrect names of the closing blocks, such as {% endblock other %} closing {% block name %}.",
    defaultLevel: "warning",
  },
  {
    id: DJANGO_UNRESOLVED_STATIC_REFERENCE_INSPECTION,
    suppressId: "DjangoUnresolvedStaticReference",
    producer: DJANGO_UNRESOLVED_STATIC_REFERENCE_PRODUCER,
    name: "Unresolved static reference",
    group: "Django",
    description: "Reports unresolved references to static resources.",
    defaultLevel: "warning",
  },
  {
    id: PYTHON_COMPARISON_WITH_NONE_INSPECTION,
    suppressId: "PyComparisonWithNone",
    producer: PYTHON_COMPARISON_WITH_NONE_PRODUCER,
    name: "Using equality operators to compare with None",
    group: "Python",
    description:
      "Reports comparisons with None performed with equality operators, such as x == None or x != None. Only the right operand is checked: None == x is left alone. Alt+Enter replaces == with is and != with is not.",
    defaultLevel: "weakWarning",
  },
  {
    id: PYTHON_LIST_CREATION_INSPECTION,
    suppressId: "PyListCreation",
    producer: PYTHON_LIST_CREATION_PRODUCER,
    name: "List initialization can be replaced with a literal",
    group: "Python",
    description:
      "Reports multi-step list initializations that can be written as a list literal, such as a = [] followed by a.append(1) and a.append(2), and offers to rewrite them as a = [1, 2]. Only consecutive a.append(...) statements in the same block are folded; other statements, reassignments, append calls with comments or unusual arguments and the name appended to itself stop the sequence.",
    defaultLevel: "weakWarning",
  },
  {
    id: PYTHON_INCORRECT_DOCSTRING_INSPECTION,
    suppressId: "PyIncorrectDocstring",
    producer: PYTHON_INCORRECT_DOCSTRING_PRODUCER,
    name: "Incorrect docstring",
    group: "Python",
    description:
      "Reports function parameters that have no entry in a structured docstring and docstring parameter entries that are not function parameters. reStructuredText (:param x: and its aliases), Epytext (@param x:), Google (Args:, Arguments:, Parameters:) and NumPy (Parameters, Other Parameters) docstrings are recognised. Functions without a docstring or with a plain docstring, module and class docstrings, and a first parameter named self or cls are left alone. Alt+Enter adds a missing parameter entry or removes an unexpected one in the docstring's format. This is a syntax-only check.",
    defaultLevel: "weakWarning",
  },
  {
    id: PYTHON_MISSING_DOCSTRING_INSPECTION,
    suppressId: "PyMissingOrEmptyDocstring",
    producer: PYTHON_MISSING_DOCSTRING_PRODUCER,
    name: "Missing or empty docstring",
    group: "Python",
    description:
      "Reports public modules, classes and functions that have no docstring, and docstrings with no text. Names that start with an underscore, tests, property setters and deleters, overloads and empty files are left alone, and so are a class and a method when a base class documents them, or may document them because it is defined in another file. Alt+Enter on a function name inserts a docstring stub. The inspection is off by default, as in PyCharm.",
    defaultLevel: "weakWarning",
    defaultEnabled: false,
  },
  {
    id: PYTHON_NESTED_DECORATORS_INSPECTION,
    suppressId: "PyNestedDecorators",
    producer: PYTHON_NESTED_DECORATORS_PRODUCER,
    name: "Problematic nesting of decorators",
    group: "Python",
    description:
      "Reports a decorator placed above '@classmethod' or '@staticmethod' that receives the descriptor they return instead of a plain callable. The outer decorators known to handle the descriptor ('final', 'no_type_check', 'overload', 'override', 'type_check_only', 'singledispatchmethod', 'field_validator', 'model_validator', 'validator', 'cache_page', 'retry') are not reported, and only the outermost affected decorator is reported. Only plain 'classmethod' and 'staticmethod' references are treated as the inner decorator, matched by the decorator's last name component without resolving aliases. Alt+Enter removes the reported decorator's line.",
    defaultLevel: "weakWarning",
  },
  {
    id: PYTHON_DICT_CREATION_INSPECTION,
    suppressId: "PyDictCreation",
    producer: PYTHON_DICT_CREATION_PRODUCER,
    name: "Dictionary initialization can be replaced with a literal",
    group: "Python",
    description:
      "Reports a dictionary initialized by assigning a dictionary literal such as d = {} and then assigning its keys one by one with d['a'] = 1, which can be written as one dictionary literal such as d = {'a': 1}, and offers to rewrite it. Only consecutive name[key] = value statements in the same block are merged; keys must be literals, and comments, multi-line or unpacked literals, trailing commas, non-literal keys, slices, nested subscripts, values that refer to the dictionary itself and other statements stop the sequence.",
    defaultLevel: "weakWarning",
  },
  {
    id: PYTHON_SHADOWING_BUILTINS_INSPECTION,
    suppressId: "PyShadowingBuiltins",
    producer: PYTHON_SHADOWING_BUILTINS_PRODUCER,
    name: "Shadowing built-in names",
    group: "Python",
    description:
      "Reports a function, class, parameter or assignment target that uses the name of a Python built-in, such as 'def list():' or 'list = []'. Built-in names are the ones the highlighter knows. Names with a single leading underscore, definitions directly in a class body, attribute and subscript targets and imports are left alone; a name that also shadows an outer-scope binding is reported by this check as well as by 'Shadowing names from outer scopes'. Alt+Enter renames the element. PyCharm's option to ignore a custom list of names is not available.",
    defaultLevel: "weakWarning",
  },
  {
    id: PYTHON_AUGMENT_ASSIGNMENT_INSPECTION,
    suppressId: "PyAugmentAssignment",
    producer: PYTHON_AUGMENT_ASSIGNMENT_PRODUCER,
    name: "Assignment can be replaced with augmented assignment",
    group: "Python",
    description:
      "Reports an assignment that repeats its target on one side of a binary expression with a literal on the other, such as 'x = x + 1', and offers to replace it with the augmented assignment 'x += 1'. Works for +, -, *, /, //, %, **, &, |, ^, << and >>; the target must be a plain variable name, and for +, *, | and & it may also be the right operand. The literal must be a number, a string (including prefixed strings and plain f-strings without placeholders), True, False or None, since the check reads only the syntax tree and x += y can mutate a list in place where x = x + y creates a new one. Collection literals, negative numbers, strings with interpolations, parenthesized expressions, attributes and subscripts, annotated and chained assignments, assignments with a line continuation, and incomplete code are left alone. The inspection is off by default, as in PyCharm.",
    defaultLevel: "weakWarning",
    defaultEnabled: false,
  },
  {
    id: PYTHON_DECORATOR_OUTSIDE_CLASS_INSPECTION,
    suppressId: "PyDecorator",
    producer: PYTHON_DECORATOR_OUTSIDE_CLASS_PRODUCER,
    name: "Class-specific decorator is used outside the class",
    group: "Python",
    description:
      "Reports a decorator written exactly as '@classmethod' or '@staticmethod' on a function outside any class, such as a module-level function, a function inside a module-level 'if', 'try' or 'with' block, or a function nested in another function or method. Methods in a class body, including inside class-level 'if' or 'try' blocks and nested classes, and decorators on classes are left alone. Only the exact decorator text is matched: '@classmethod()', '@builtins.classmethod', aliased names, decorators with arguments and decorators with a trailing comment are not reported, and functions with syntax errors in their signature are skipped. Alt+Enter removes the decorator's line when the decorator is on a line of its own. This is a syntax-only check.",
    defaultLevel: "warning",
  },
  {
    id: PYTHON_DEFAULT_ARGUMENT_INSPECTION,
    suppressId: "PyDefaultArgument",
    producer: PYTHON_DEFAULT_ARGUMENT_PRODUCER,
    name: "The default argument is mutable",
    group: "Python",
    description:
      "Reports a function parameter whose default value is syntactically mutable: a list, dictionary or set literal, a list, dictionary or set comprehension, or an unshadowed list(), dict() or set() call without arguments. Immutable defaults such as (), numbers, strings, None, True, False, tuple() and frozenset(), custom mutable types and aliases such as MyList() or collections.defaultdict(), lambda parameters, calls with arguments, attribute calls, generator expressions, functions whose file binds or imports list, dict or set, and defaults containing comments or syntax errors are left alone. Alt+Enter replaces the parameter with name=None and inserts 'if name is None: name = <default value>' at the top of the function body, after a docstring and leading __init__() calls; an annotated parameter loses its annotation, a pass placeholder is replaced and a simple one-line suite is expanded. The inspection reads only the syntax tree.",
    defaultLevel: "warning",
  },
  {
    id: PYTHON_DIVISION_BY_ZERO_INSPECTION,
    suppressId: "PyDivisionByZero",
    producer: PYTHON_DIVISION_BY_ZERO_PRODUCER,
    name: "Division by zero",
    group: "Python",
    description:
      "Reports a division, floor division, remainder or corresponding augmented assignment whose divisor is a syntactically known zero and whose dividend is a syntactically known built-in number: a numeric literal, a unary or parenthesized numeric literal, or a same-scope name assigned a numeric literal or annotated int, float or complex. Zero divisors include zero literals in any numeric format, False, unary + or - and parenthesized zeros, and same-scope names assigned a zero literal; complex dividends are reported only for '/'. Names assigned conditionally, names rebound via global or nonlocal, outer-scope names, attributes and call results are left alone, and '%' is skipped when the dividend is a string, bytes or bytearray literal or a same-scope name assigned or annotated as one. The check reads only the syntax tree. This is a syntax-only check with no quick fix and no constant folding: PyCharm's type evaluation of the dividend and its checks for divmod, operator functions and Fraction are not available. '# noinspection PyDivisionByZero' suppresses it.",
    defaultLevel: "warning",
  },
  {
    id: PYTHON_SET_FUNCTION_TO_LITERAL_INSPECTION,
    suppressId: "PySetFunctionToLiteral",
    producer: PYTHON_SET_FUNCTION_TO_LITERAL_PRODUCER,
    name: "Function call can be replaced with set literal",
    group: "Python",
    description:
      "Reports a call to the built-in set() with a single argument that is a non-empty list, tuple or set literal, such as set([1, 2]) or set((1, 2)), which can be written as a set literal such as {1, 2}. Calls without arguments, empty literals, string arguments, dictionary literals such as set({1: 2}), generator and comprehension arguments, parenthesized non-tuples, calls with multiple or keyword arguments or * and ** unpacking, calls with comments inside them, calls with syntax errors, and calls where the file binds or imports the name set are left alone. Alt+Enter replaces the call with a set literal; a multi-line call is reported without the fix. Unlike PyCharm, dictionary literals are not reported because rewriting set({1: 2}) to {1: 2} would change the result from a set to a dictionary. '# noinspection PySetFunctionToLiteral' suppresses the inspection. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
  {
    id: PYTHON_BROAD_EXCEPTION_INSPECTION,
    suppressId: "PyBroadException",
    producer: PYTHON_BROAD_EXCEPTION_PRODUCER,
    name: "Overly broad 'except' clause",
    group: "Python",
    description:
      "Reports a bare 'except:' clause, or an 'except' clause catching a plain 'Exception' or 'BaseException' name that is not bound or imported elsewhere in the file. A clause with an 'as' target is reported only when the target name is not referenced in the clause body, and a clause whose body directly re-raises with 'raise' is not reported. Qualified names such as 'builtins.Exception', tuples such as 'except (Exception, ValueError):', aliases and 'except*' clauses are skipped. The check reads only the syntax tree. This is a syntax-only check with no quick fix; '# noinspection PyBroadException' suppresses it.",
    defaultLevel: "weakWarning",
  },
  {
    id: PYTHON_PROPERTY_DEFINITION_INSPECTION,
    suppressId: "PyPropertyDefinition",
    producer: PYTHON_PROPERTY_DEFINITION_PRODUCER,
    name: "Incorrect property definition",
    group: "Python",
    description:
      "Reports incorrect property definitions in a class body: a method decorated with '@property' is checked as a getter, and one decorated with '@name.setter' or '@name.deleter' is checked as a setter or deleter when its name matches the decorator, otherwise the mismatch is reported on the decorator. Getter and deleter signatures should be (self) and setter signatures (self, value); a getter should return a value, yield or raise, while a setter or deleter should not return a value or yield. Abstract methods (abstractmethod and abstractproperty decorators) and classes based on Protocol or typing.Protocol are skipped by the return checks. In a class-body 'name = property(...)' call, a non-string literal doc argument and a non-callable literal fget, fset or fdel argument other than None are reported; names, lambdas and calls are not resolved. Parameter lists with *, ** or / markers or syntax errors are skipped. Alt+Enter offers 'Update parameters' to replace the parameter list while keeping the existing first parameter (or self) and, for a setter, the second parameter (or value), and the return annotation; the fix is not offered for a multi-line parameter list or one with comments. The check reads only the syntax tree and, unlike PyCharm, does not resolve named callables passed to property() or check their signatures and return types. '# noinspection PyPropertyDefinition' suppresses it.",
    defaultLevel: "warning",
  },
  {
    id: PYTHON_DUPLICATE_DICT_KEYS_INSPECTION,
    suppressId: "PyDictDuplicateKeys",
    producer: PYTHON_DUPLICATE_DICT_KEYS_PRODUCER,
    name: "Dictionary contains duplicate keys",
    group: "Python",
    description:
      "Reports a dictionary literal or dict() call that lists the same statically known key more than once, with every occurrence of the duplicate key range. String keys are compared by decoded value (quote style, prefixes and escapes included, raw strings keep backslashes, plain f-strings without replacement fields count, bytes stay separate from str); numbers are compared by value across int, float and complex spellings (1, 1.0, 1e0, 0x1 and 1+0j collide; True, False and None are kept as written and are not equated with 1 and 0); plain names and dotted attribute chains are compared by their source text. Calls, subscripts, collections, comprehensions, unpacking, parenthesized keys and f-strings with replacement fields are skipped, and so is any literal whose escapes cannot be decoded reliably. dict() keyword arguments and a single list or tuple literal of two-element tuples are checked when dict is not bound or imported anywhere in the file. Alt+Enter offers 'Remove this key' for dictionary literals, deleting the entry and its separator comma when the entry has no comments and removing its lines would not break formatting; dict() calls get no quick fix. This is a syntax-only check: PyCharm's type inference is not available and bytes and str keys are deliberately not conflated. '# noinspection PyDictDuplicateKeys' suppresses it.",
    defaultLevel: "warning",
  },
  {
    id: PYTHON_TRAILING_SEMICOLON_INSPECTION,
    suppressId: "PyTrailingSemicolon",
    producer: PYTHON_TRAILING_SEMICOLON_PRODUCER,
    name: "Redundant semicolon",
    group: "Python",
    description:
      "Reports a semicolon after the last statement of a line, where it separates nothing. In a script with '# %%' cells, a semicolon after a top-level expression is left alone: it hides the expression's output. Alt+Enter removes the semicolon.",
    defaultLevel: "warning",
  },
  {
    id: DJANGO_EXTENDS_TAG_POSITION_INSPECTION,
    suppressId: "ExtendsTagPosition",
    producer: DJANGO_EXTENDS_TAG_POSITION_PRODUCER,
    name: "Misplaced {% extends %} tag",
    group: "Django",
    description: "Reports {% extends %} tags that are not the first tag in a template.",
    defaultLevel: "warning",
  },
  {
    id: DJANGO_COMPARISON_WHITESPACE_INSPECTION,
    suppressId: "DjangoRelation",
    producer: DJANGO_COMPARISON_WHITESPACE_PRODUCER,
    name: "Invalid comparison expression in Django template",
    group: "Django",
    description: "Reports missing whitespaces before and after comparison operators in Django templates.",
    defaultLevel: "warning",
  },
  {
    id: YAML_RECURSIVE_ALIAS_INSPECTION,
    suppressId: "YAMLRecursiveAlias",
    producer: YAML_RECURSIVE_ALIAS_PRODUCER,
    name: "Recursive alias",
    group: "YAML",
    description:
      "Reports a YAML alias (*name) whose anchor (&name) has a value that contains the alias, such as 'x: &an {y: *an}', an indented block below the anchor with 'y: *an', a sequence item '*a', a merge key '<<: *a' or an alias inside a tagged value: expanding it would never end. Aliases outside the anchored value, aliases with no matching anchor and aliases whose anchor is in another document are left alone. An alias resolves to the last anchor of the same name before it in its document. The check reads only the syntax tree. This is a syntax-only check with no quick fix.",
    defaultLevel: "error",
  },
  {
    id: PROPERTIES_TRAILING_SPACES_INSPECTION,
    suppressId: "TrailingSpacesInProperty",
    producer: PROPERTIES_TRAILING_SPACES_PRODUCER,
    name: "Trailing spaces in property",
    group: "Properties files",
    description:
      "Reports trailing whitespace at the end of a property key or value, including escaped whitespace: a backslash before a space, or \\t, \\n, \\r, \\f or \\uXXXX for a whitespace character. In a key, whitespace must be escaped to be part of the key, so the spaces and tabs between a key and its separator are not reported; comments and blank lines are skipped. Alt+Enter removes the reported whitespace. The check reads only the text. JetBrains' 'Ignore visible whitespaces' option is not exposed, as JetBrains stores it as an attribute of the inspection in its profile XML rather than as an option, so imported profiles cannot carry it.",
    defaultLevel: "warning",
  },
  {
    id: PROPERTIES_INCOMPLETE_INSPECTION,
    suppressId: "IncompleteProperty",
    producer: PROPERTIES_INCOMPLETE_PRODUCER,
    name: "Property is incomplete",
    group: "Properties files",
    description:
      "Reports a key of a .properties file that other files of the same resource bundle do not have: messages.properties, messages_fr.properties and messages_pt_BR.properties in one folder are a bundle. A program that asks for a missing key gets the text of a more general locale or an error; messages_pt_BR.properties is not expected to repeat a key of messages_pt.properties. Alt+Enter adds the entry to the file you choose, to be translated there. JetBrains' list of ignored locales is not supported and is not read from imported profiles.",
    defaultLevel: "warning",
  },
  {
    id: XML_EMPTY_TAG_BODY_INSPECTION,
    suppressId: "CheckTagEmptyBody",
    producer: XML_EMPTY_TAG_BODY_PRODUCER,
    name: "Empty element content",
    group: "XML",
    description:
      "Reports an XML element whose opening tag is immediately followed by its closing tag, such as <a></a>, with no text, whitespace, comment, child element or other content between them. Alt+Enter offers 'Collapse empty tag', which rewrites <a></a> as <a/> and <a b=1></a> as <a b=1 /> so the slash stays out of an unquoted attribute value. Self-closing, incomplete and mismatched tags are not reported. Only XML files are checked; XAML (.axaml) and UXML files and the XML syntax in HTML or other markup are left alone.",
    defaultLevel: "warning",
  },
  {
    id: PHP_ISSET_NESTED_ACCESS_INSPECTION,
    suppressId: "PhpIssetCanCheckNestedAccessDirectlyInspection",
    producer: PHP_ISSET_NESTED_ACCESS_PRODUCER,
    name: "'isset' can check nested array access and sub properties directly",
    group: "PHP",
    description:
      "Reports constructions like `isset($a['a']) && isset($a['a']['b']) && isset($b) && isset($b->b)` that can be replaced with `isset($a['a']['b']) && isset($b->b)`.",
    defaultLevel: "weakWarning",
  },
  {
    id: JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION,
    suppressId: "MultipleVariablesInDeclaration",
    producer: JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_PRODUCER,
    name: "Multiple variables in one declaration",
    group: "Java",
    description:
      "Reports a local variable declaration or field that declares two or more variables at once, such as 'int a = 1, b = 2;'. Enum constants, enhanced 'for' declarations and try-with-resources declarations are left alone. At the default level nothing is highlighted and Alt+Enter offers the fix; a higher level highlights the first variable's name. With \"Ignore 'for' loop declarations\" on (the default), a 'for' loop initializer is not reported. With \"Only warn on different array dimensions in a single declaration\" on, only a declaration whose variables differ in array dimensions is reported. Alt+Enter offers 'Split into separate declarations': modifiers, annotations and comments between declarators are kept, C-style array brackets move into the type, and a 'for' initializer keeps its first variable in the header (its last when a later variable's initializer refers to an earlier variable) and moves the others before the loop, wrapping a loop that is not already in a block. The inspection reads only the syntax tree.",
    defaultLevel: "none",
    options: [
      { key: "ignoreForLoopDeclarations", label: "Ignore 'for' loop declarations", default: true },
      {
        key: "onlyWarnArrayDimensions",
        label: "Only warn on different array dimensions in a single declaration",
        default: false,
      },
    ],
  },
  {
    id: JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_INSPECTION,
    suppressId: "DefaultNotLastCaseInSwitch",
    producer: JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_PRODUCER,
    name: "'default' not last case in 'switch'",
    group: "Java",
    description:
      "Reports a 'default' label in a 'switch' statement that is followed by another case label. Alt+Enter offers the fix to move the default branch to the end of the switch: the text from the 'default' label to the next label, comments included, is moved to the end of the switch body. Arrow rules always offer the fix. For old-style 'default:' labels the direct statement before the next label must be a 'break' or 'yield' statement, the direct statement before 'default' must also be one when another label precedes it, and the last branch must end with 'break', 'return', 'throw', 'continue' or 'yield', so moving 'default' past it cannot change which branch runs. Switch expressions, guard clauses, incomplete switches and switches with syntax errors are left alone. The inspection reads only the syntax tree.",
    defaultLevel: "warning",
  },
  {
    id: PHP_VOID_RETURN_VALUE_INSPECTION,
    producer: PHP_VOID_RETURN_VALUE_PRODUCER,
    name: "Value returned from a 'void' function",
    group: "PHP",
    description:
      "Reports 'return <value>;' in a function, method or closure declared ': void', which PHP rejects with \"A void function must not return a value\". Alt+Enter offers 'Delete return argument', which leaves 'return;', and, when the syntax tells the value's type ('$this' in a class, 'new Foo()', literals, casts, '.' and comparisons), 'Change return type from 'void' to '<type>''. Arrow functions and incomplete code are left alone. The check reads only the syntax tree. It is off by default because Intelephense reports the same error; the quick fixes are offered on Intelephense's error too. Turn it on for the other PHP servers.",
    defaultLevel: "error",
    // Intelephense, the default PHP server, reports the same error (P1006).
    defaultEnabled: false,
  },
  {
    id: PHP_ARRAY_PUSH_SINGLE_ELEMENT_INSPECTION,
    suppressId: "PhpArrayPushWithOneElementInspection",
    producer: PHP_ARRAY_PUSH_SINGLE_ELEMENT_PRODUCER,
    name: "'array_push()' with single element",
    group: "PHP",
    description:
      "Reports 'array_push()' calls that add a single element to an array, since '$array[] = $value' does the same without the overhead of calling a function. Only a call that is a whole expression statement with exactly two arguments and no spread or named arguments is reported: the first argument must be a writable variable, property or subscript and the second a single element. Calls whose return value is used, calls with more or fewer elements, calls with a relative namespace name (such as 'Foo\\array_push'), method calls, non-writable targets, calls with comments inside and incomplete code are left alone. Alt+Enter offers 'Replace with array append' to rewrite the call as '$array[] = $value'. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
  {
    id: PHP_STR_FUNCTIONS_INSPECTION,
    producer: PHP_STR_FUNCTIONS_PRODUCER,
    name: "'strpos()' or 'substr()' can be replaced with 'str_*()'",
    group: "PHP",
    description:
      "Reports 'strpos()' and 'substr()' comparisons that PHP 8.0 spells with 'str_contains()', 'str_starts_with()' or 'str_ends_with()': 'strpos($h, $n) !== false' (and '=== false', negated), 'strpos($h, $n) === 0', 'substr($h, 0, 3) === 'abc'', 'substr($h, 0, strlen($n)) === $n' and 'substr($h, -3) === 'abc''. Alt+Enter offers 'Replace with 'str_contains()'' (or the other function). Only strict comparisons are reported, since 'strpos()' returns 0 at the start of the string; the compared literal's length must match the one passed to 'substr()'. Calls with spread or named arguments, comments inside and incomplete code are left alone, and nothing is reported when the project's PHP language level is below 8.0. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
  {
    id: PHP_DIRNAME_FILE_INSPECTION,
    producer: PHP_DIRNAME_FILE_PRODUCER,
    name: "'dirname(__FILE__)' can be replaced with '__DIR__'",
    group: "PHP",
    description:
      "Reports 'dirname(__FILE__)', which is the same as '__DIR__'. Alt+Enter offers 'Replace with '__DIR__''; 'dirname(__FILE__, 2)' becomes 'dirname(__DIR__)'. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
  {
    id: PHP_ISSET_COALESCE_INSPECTION,
    producer: PHP_ISSET_COALESCE_PRODUCER,
    name: "'isset' can be replaced with '??'",
    group: "PHP",
    description:
      "Reports ternaries such as 'isset($a) ? $a : $b' and '!isset($a) ? $b : $a' that the null coalescing operator spells as '$a ?? $b'. Alt+Enter offers 'Replace with '??''. The value must be the same expression as the one 'isset()' checks, and 'isset()' must have a single argument. Nothing is reported when the project's PHP language level is below 7.0. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
  {
    id: PHP_IS_NULL_INSPECTION,
    producer: PHP_IS_NULL_PRODUCER,
    name: "'is_null()' can be replaced with a comparison",
    group: "PHP",
    description:
      "Reports 'is_null($x)' calls, which a comparison spells as '$x === null' ('!is_null($x)' as '$x !== null') without calling a function. Alt+Enter offers 'Replace with '=== null''; parentheses are added where the comparison would otherwise bind differently. It is off by default, since both spellings are common. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
    defaultEnabled: false,
  },
  {
    id: PHP_GET_CLASS_INSPECTION,
    producer: PHP_GET_CLASS_PRODUCER,
    name: "'get_class()' can be replaced with '::class'",
    group: "PHP",
    description:
      "Reports 'get_class()' calls that a class name constant spells without calling a function: 'get_class()' in a class, trait or enum method as 'self::class', 'get_class($this)' as 'static::class' and, from PHP 8.0, 'get_class($x)' as '$x::class'. Alt+Enter offers 'Replace with 'self::class'' (or the other constant). Calls outside a method, with an argument other than a variable, and incomplete code are left alone, and nothing is reported when the project's PHP language level is below 5.5. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
  {
    id: PHP_TYPE_CAST_INSPECTION,
    producer: PHP_TYPE_CAST_PRODUCER,
    name: "Function call can be replaced with a type cast",
    group: "PHP",
    description:
      "Reports 'intval($x)', 'floatval($x)', 'doubleval($x)', 'strval($x)' and 'boolval($x)' calls, which a type cast spells as '(int) $x', '(float) $x', '(string) $x' and '(bool) $x' without calling a function. Alt+Enter offers 'Replace with '(int)' cast'; parentheses are added where the cast would otherwise bind differently. 'intval()' with a base, calls with spread or named arguments and incomplete code are left alone. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
  {
    id: PHP_COMBINED_ASSIGNMENT_INSPECTION,
    producer: PHP_COMBINED_ASSIGNMENT_PRODUCER,
    name: "Assignment can be replaced with a combined assignment",
    group: "PHP",
    description:
      "Reports assignments such as '$x = $x + 1' that a combined assignment operator spells as '$x += 1', for the arithmetic, bitwise, '.' and, from PHP 7.4, '??' operators; '$s = $s . 'a' . 'b'' becomes '$s .= 'a' . 'b''. Alt+Enter offers 'Replace with '+='' (or the other operator). The assigned variable, property or array element must be the left operand, and it must not contain calls, 'new', '++'/'--' or assignments, which would run twice. Comments inside and incomplete code are left alone. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
  {
    id: PHP_ALIAS_FUNCTION_INSPECTION,
    producer: PHP_ALIAS_FUNCTION_PRODUCER,
    name: "Function alias usage",
    group: "PHP",
    description:
      "Reports calls of function aliases, such as 'sizeof()', 'join()', 'chop()', 'is_integer()', 'is_long()', 'is_double()', 'is_writeable()', 'key_exists()', 'fputs()', 'strchr()', 'pos()', 'ini_alter()', 'show_source()' and 'diskfreespace()', and replaces the name with the function's own: 'count()', 'implode()', 'rtrim()' and so on. Alt+Enter offers 'Replace with 'count()''. Only global calls are reported. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
  {
    id: PHP_SHORT_TERNARY_INSPECTION,
    producer: PHP_SHORT_TERNARY_PRODUCER,
    name: "Ternary can be replaced with '?:'",
    group: "PHP",
    description:
      "Reports ternaries such as '$a ? $a : $b' whose condition and value are the same expression, which the short ternary spells as '$a ?: $b'. Alt+Enter offers 'Replace with '?:''. Conditions with calls, 'new', '++'/'--' or assignments, which the short form would run once instead of twice, comments inside and incomplete code are left alone, and nothing is reported when the project's PHP language level is below 5.3. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
  {
    id: PHP_REDUNDANT_CAST_INSPECTION,
    producer: PHP_REDUNDANT_CAST_PRODUCER,
    name: "Redundant cast",
    group: "PHP",
    description:
      "Reports casts that change nothing: a cast of the same cast, such as '(int) (int) $x', and a cast of a literal that already has the type, such as '(int) 5', '(string) 'a'', '(bool) true' or '(array) []'. Alt+Enter offers 'Remove redundant cast'. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
  {
    id: PHP_STATIC_CLOSURE_INSPECTION,
    producer: PHP_STATIC_CLOSURE_PRODUCER,
    name: "Closure can be static",
    group: "PHP",
    description:
      "Reports closures and arrow functions that never use '$this', such as 'function ($x) { return $x * 2; }', which can be declared 'static' so that they do not keep the object they were created in alive. Alt+Enter offers 'Make closure static'. Closures that read '$this' anywhere inside, nested closures included, or that include another file, comments inside and incomplete code are left alone, and nothing is reported when the project's PHP language level is below 5.4. It is off by default, because frameworks such as Pest and Laravel bind closures to an object, which fails for a static closure. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
    defaultEnabled: false,
  },
  {
    id: PHP_NULLSAFE_INSPECTION,
    producer: PHP_NULLSAFE_PRODUCER,
    name: "Ternary can be replaced with '?->'",
    group: "PHP",
    description:
      "Reports ternaries such as '$a !== null ? $a->b() : null' and '$a === null ? null : $a->b', which the nullsafe operator spells as '$a?->b()'. Alt+Enter offers 'Replace with '?->''. The checked expression must be a variable, property, array element or static property without calls, 'new', '++'/'--' or assignments, the other branch must be 'null', and the value must access a member of the checked expression with '->', possibly followed by more calls, properties or array elements. Only strict comparisons are reported; comments inside and incomplete code are left alone, and nothing is reported when the project's PHP language level is below 8.0. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
  {
    id: PHP_FIRST_CLASS_CALLABLE_INSPECTION,
    producer: PHP_FIRST_CLASS_CALLABLE_PRODUCER,
    name: "'Closure::fromCallable()' can be replaced with a first-class callable",
    group: "PHP",
    description:
      "Reports 'Closure::fromCallable()' calls with a function name, a 'Class::method' string, '[$this, 'method']', '[Foo::class, 'method']' or '['Foo', 'method']', which the first-class callable syntax spells as 'strlen(...)', '$this->method(...)' or 'Foo::method(...)'. Alt+Enter offers 'Replace with first-class callable'. A name taken from a string gets a leading '\\' in a file with a namespace or 'use' imports, since a string is always fully qualified. Other variables, which may hold an object or a class name, and incomplete code are left alone, and nothing is reported when the project's PHP language level is below 8.1. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
  {
    id: PHP_IMPLODE_ORDER_INSPECTION,
    producer: PHP_IMPLODE_ORDER_PRODUCER,
    name: "Legacy 'implode()' argument order",
    group: "PHP",
    description:
      "Reports 'implode()' and 'join()' calls whose separator, a string literal, comes last, such as 'implode($pieces, ',')'. PHP 7.4 deprecated this order and PHP 8.0 removed it. Alt+Enter offers 'Swap arguments', which gives 'implode(',', $pieces)'. Calls whose first argument is also a string literal are left alone. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
  {
    id: YAML_INCOMPATIBLE_TYPES_INSPECTION,
    suppressId: "YAMLIncompatibleTypes",
    producer: YAML_INCOMPATIBLE_TYPES_PRODUCER,
    name: "Suspicious type mismatch",
    group: "YAML",
    description:
      "Reports a YAML scalar inside a sequence whose estimated type differs from the most popular type of the scalars at the same key path in that sequence. Unquoted true/false and the case variants of on/off/yes/no are booleans; unquoted numeric forms (base 2, 8, 10 and 16, sexagesimal, comma-grouped, and decimal or hexadecimal floating point) are numbers; quoted scalars are strings; explicit tags such as !!int, !!float and !!str force a type. Alt+Enter offers 'Wrap with quotes', and when another unquoted sibling exists 'Wrap all scalars in sequence with quotes', reusing the first quoted sibling's quote style (double quotes by default) and escaping quotes and backslashes. Files covered by a JSON schema reported by the language server or by the project's JSON Schema mappings are skipped; scalars outside a sequence, collection values, aliases and block scalars are left alone. The check reads only the syntax tree.",
    defaultLevel: "warning",
  },
  {
    id: JAVA_MISSORTED_MODIFIERS_INSPECTION,
    suppressId: "MissortedModifiers",
    producer: JAVA_MISSORTED_MODIFIERS_PRODUCER,
    name: "Missorted modifiers",
    group: "Java",
    description:
      "Reports Java modifier lists that are not in JetBrains' canonical order, such as 'static public final' or 'public @Deprecated void', and offers 'Sort modifiers' to rewrite them as 'public static final' or '@Deprecated public void'. Keyword modifiers follow the order public, protected, private, abstract, default, static, final, transient, volatile, synchronized, native, strictfp, transitive, sealed, non-sealed. With 'Check annotation order' on (the default), annotations after keyword modifiers are moved before them only when they are not directly before a type, so 'public @Deprecated void f()' is fixed to '@Deprecated public void f()' while 'public @Nullable String f()' is left alone; a type-adjacent annotation list still has its keyword modifiers sorted. With the option off, annotations stay in place and only keyword modifiers are sorted. A comment between modifiers keeps the list from being reported or fixed, and module 'requires' modifiers are not checked. The inspection is on by default at JetBrains' INFORMATION level, which OpenIDEA shows with the 'none' (hint) level; Alt+Enter offers the fix. The check reads only the syntax tree.",
    // As in JetBrains, INFORMATION means no highlighting by default (`none` maps to the hint severity).
    defaultLevel: "none",
    options: [{ key: "m_requireAnnotationsFirst", label: "Check annotation order", default: true }],
  },
  {
    id: JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_INSPECTION,
    suppressId: "TextLabelInSwitchStatement",
    producer: JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_PRODUCER,
    name: "Text label in 'switch' statement",
    group: "Java",
    description:
      "Reports a statement label written directly inside a 'switch' statement, such as 'case 1: loop: for (...)' or 'case 1: case2: break;', since it is often a typo for a 'case' label or an accidental jump target. Labels nested inside a block or another statement ('case 1: { inner: ... }') are not reported. Only classic 'switch' statements are checked; arrow rules, switch expressions, guard clauses, incomplete switches and switches with syntax errors are left alone. A label that a nested 'break label' uses is reported too, as in JetBrains. There is no quick fix. The inspection reads only the syntax tree.",
    defaultLevel: "warning",
  },
  {
    id: JAVA_C_STYLE_ARRAY_DECLARATION_INSPECTION,
    suppressId: "CStyleArrayDeclaration",
    producer: JAVA_C_STYLE_ARRAY_DECLARATION_PRODUCER,
    name: "C-style array declaration",
    group: "Java",
    description:
      "Reports array brackets written after a variable name or a method's parameter list, such as 'String args[]' or 'int sizes()[]'. Alt+Enter offers 'Replace with Java-style array declaration' to write them after the type: 'String[] args', 'int[] sizes()'. Variables declared together with different brackets, such as 'int a[], b;', are split into separate declarations. Record components and varargs parameters, where such brackets don't compile, and incomplete code are left alone. The check reads only the syntax tree.",
    defaultLevel: "warning",
    options: [{ key: "ignoreVariables", label: "Ignore C-style declarations in variables", default: false }],
  },
  {
    id: JAVA_UNNECESSARY_SEMICOLON_INSPECTION,
    suppressId: "UnnecessarySemicolon",
    producer: JAVA_UNNECESSARY_SEMICOLON_PRODUCER,
    name: "Unnecessary semicolon",
    group: "Java",
    description:
      "Reports a semicolon that ends nothing: the second one in 'foo();;', one after the closing brace of a class, method or block, one after the last resource of 'try (...)', and one after the constants of an enum without other members. Alt+Enter offers 'Remove unnecessary semicolon'. An empty statement that is the body of an 'if', a loop or a label, a semicolon between imports, and incomplete code are left alone. The check reads only the syntax tree.",
    defaultLevel: "warning",
    options: [
      { key: "ignoreAfterEnumConstants", label: "Ignore unnecessary semicolons after enum constants", default: false },
    ],
  },
  {
    id: HTML_EMPTY_SELF_CLOSING_TAG_INSPECTION,
    suppressId: "CheckEmptyScriptTag",
    producer: HTML_EMPTY_SELF_CLOSING_TAG_PRODUCER,
    name: "Empty tag",
    group: "HTML",
    description:
      "Reports an HTML element that takes a closing tag but is written self-closing, such as <div/>, <script/> or <iframe/>, because browsers ignore the slash and put what follows the tag inside the element. Void elements such as <br/> and <img/>, custom elements (tag names with a hyphen), namespaced names, content inside SVG or MathML, tags that have their closing tag, as in <div/>text</div>, and files in other languages are left alone. Alt+Enter offers 'Expand tag', rewriting <div/> as <div></div> and keeping the tag's attributes. The check reads only the syntax tree.",
    defaultLevel: "warning",
  },
  {
    id: CSS_GENERIC_FONT_FAMILY_INSPECTION,
    suppressId: "CssNoGenericFontName",
    producer: CSS_GENERIC_FONT_FAMILY_PRODUCER,
    name: "Missing generic font family name",
    group: "CSS",
    description:
      "Reports a 'font-family' or 'font' that names no generic font family, such as 'sans-serif', 'serif' or 'monospace', since the browser's default font shows where none of the listed fonts is installed. Values with variables or functions, '@font-face' and fonts of icons, symbols or emoji are left alone. There is no quick fix. CSS, Sass and Less files are checked, and the styles in HTML, Vue and Svelte files.",
    defaultLevel: "warning",
  },
  {
    id: CSS_MISPLACED_IMPORT_INSPECTION,
    suppressId: "CssInvalidImport",
    producer: CSS_MISPLACED_IMPORT_PRODUCER,
    name: "Misplaced @import",
    group: "CSS",
    description:
      "Reports an '@import' in CSS that comes after other rules, such as style rules, '@media' or '@font-face', since browsers ignore it there. Only '@charset' and '@layer' statements may come before the first '@import', and nothing between two of them. Alt+Enter offers 'Move '@import' to the top', which moves all misplaced ones of the style sheet, unless that would move them above an '@layer' rule, where it could change the order of the layers. Style sheets that import Tailwind CSS are left alone, since Tailwind takes '@import' anywhere, and so are Sass and Less. CSS files are checked, and the styles in HTML, Vue and Svelte files.",
    defaultLevel: "warning",
  },
  {
    id: CSS_OVERWRITTEN_PROPERTY_INSPECTION,
    suppressId: "CssOverwrittenProperties",
    producer: CSS_OVERWRITTEN_PROPERTY_PRODUCER,
    name: "Overwritten property",
    group: "CSS",
    description:
      "Reports a declaration that has no effect because another one in the same rule sets the same property, or a shorthand that includes it, such as 'margin-top: 1px' before 'margin: 0'. Alt+Enter offers 'Remove overwritten declaration'. A declaration that may be there for browsers that don't know the later value, such as 'height: 100vh' before 'height: 100dvh', is left alone, and so are values with different Sass or Less variables. CSS, Sass and Less files are checked, and the styles in HTML, Vue and Svelte files.",
    defaultLevel: "warning",
  },
  {
    id: CSS_REDUNDANT_UNIT_INSPECTION,
    suppressId: "CssRedundantUnit",
    producer: CSS_REDUNDANT_UNIT_PRODUCER,
    name: "Redundant measure unit",
    group: "CSS",
    description:
      "Reports a zero length written with its unit, such as 'margin: 0px', since a zero length needs none. Alt+Enter offers 'Remove unit', which writes '0'. Only units that can be removed without changing the result are reported: values of custom properties, Sass and Less variables, arithmetic, calc() and other math functions, 'flex' and 'line-height' (where a plain 0 is a number) and other kinds of units, such as '0%' or '0s', are left alone. CSS, Sass and Less files are checked, and the styles in HTML, Vue and Svelte files.",
    defaultLevel: "warning",
  },
  {
    id: HTML_DUPLICATE_ID_INSPECTION,
    suppressId: "XmlDuplicatedId",
    producer: HTML_DUPLICATE_ID_PRODUCER,
    name: "Duplicate 'id' attribute",
    group: "HTML",
    description:
      "Reports each id that more than one element of an HTML file has. The content of a <template> or <noscript> element and of a Thymeleaf fragment is checked on its own. Files with template engine tags such as {% if %}, <% %>, <?php or {{#if}}, ids filled in by a template, and elements shown on a condition (v-if, *ngIf, th:if) with their content are left alone.",
    defaultLevel: "error",
  },
  {
    id: HTML_DEPRECATED_TAG_INSPECTION,
    suppressId: "HtmlDeprecatedTag",
    producer: HTML_DEPRECATED_TAG_PRODUCER,
    name: "Obsolete tag",
    group: "HTML",
    description:
      "Reports elements that the HTML standard no longer has, such as <center>, <font>, <strike> or <marquee>. Alt+Enter replaces an element with a tag that looks the same, such as <s> for <strike>, or with CSS, where that keeps the look. Files with an HTML 4 or XHTML 1 doctype and the content of SVG and MathML are left alone.",
    defaultLevel: "warning",
  },
  {
    id: HTML_MISSING_CLOSING_TAG_INSPECTION,
    suppressId: "HtmlMissingClosingTag",
    producer: HTML_MISSING_CLOSING_TAG_PRODUCER,
    name: "Missing closing tag",
    group: "HTML",
    description:
      "Reports elements whose closing tag is left out where HTML allows it, such as <li>, <p>, <td> or <option>. Some coding styles require it. Alt+Enter adds the tag where the element ends. Nothing is highlighted unless you choose a higher severity. Files with template engine tags such as {% if %}, <% %>, <?php or {{#if}} are left alone.",
    // As in JetBrains, INFORMATION means no highlighting by default (`none` maps to the hint severity).
    defaultLevel: "none",
  },
  {
    id: PHP_UNNECESSARY_ELSE_BRANCH_INSPECTION,
    suppressId: "PhpUnnecessaryElseBranchInspection",
    producer: PHP_UNNECESSARY_ELSE_BRANCH_PRODUCER,
    name: "Unnecessary 'else'",
    group: "PHP",
    description:
      "Reports the else branches in if statements whose preceding branches always execute a terminating statement such as return or throw. Such branches are redundant and can be safely omitted. Only direct terminating statements count: every preceding if and elseif branch must end with a return statement with an expression or a throw statement, as the last direct statement of a complete block or as the branch's single statement. The inspection is at JetBrains' INFORMATION level, which OpenIDEA shows with the 'none' (hint) level, so nothing is highlighted by default and Alt+Enter offers 'Remove else' at the caret; a higher level highlights the else keyword. The fix removes the else keyword, unwraps an else block and leaves its statements after the if, keeping indentation; an else body that contains comments gets no fix. Alternative syntax (else:/endif), exit/die, goto, loops, nested control flow, try/catch, bare return, comments between a branch and the else or between else and its body, and incomplete code are left alone. The check reads only the syntax tree.",
    // As in JetBrains, INFORMATION means no highlighting by default (`none` maps to the hint severity).
    defaultLevel: "none",
  },
  {
    id: PHP_SWITCH_MATCH_INSPECTION,
    producer: PHP_SWITCH_MATCH_PRODUCER,
    name: "'switch' can be replaced with 'match' expression",
    group: "PHP",
    description:
      "Reports a 'switch' whose every branch assigns the same variable, or whose every branch returns a value, so that it can be written as one 'match' expression (PHP 8.0). Alt+Enter offers 'Replace 'switch' with 'match''. Cases that fall through together become one arm ('2, 3 => \u2026') and a branch may throw ('default => throw new E()'). A 'default' branch is required, since 'match' throws where 'switch' would do nothing, and every branch but the last must end with 'break;' unless it returns or throws. Branches with other statements, 'break 2', the 'switch (): endswitch;' form, comments and incomplete code are left alone, and nothing is reported when the project's PHP language level is below 8.0. Note that 'match' compares with '===' where 'switch' compares with '=='. The check reads only the syntax tree.",
    defaultLevel: "weakWarning",
  },
];

const BUILTIN_BY_PRODUCER = new Map(BUILTIN_INSPECTIONS.map((b) => [b.producer, b]));
const BUILTIN_BY_ID = new Map(BUILTIN_INSPECTIONS.map((b) => [b.id, b]));

/**
 * Default levels for language-server diagnostic codes that should not open at
 * the level the server reports. A profile's severity override still wins.
 */
const SERVER_CODE_DEFAULT_LEVELS: Readonly<Record<string, InspectionLevel>> = {
  // marksman's "Link to non-existent document": missing `[[notes]]` targets are common.
  "lsp:marksman:2": "warning",
};

/** Default level of inspection `id`, or `undefined` when it uses the reported level. */
export function defaultLevelOf(id: string): InspectionLevel | undefined {
  return BUILTIN_BY_ID.get(id)?.defaultLevel ?? SERVER_CODE_DEFAULT_LEVELS[id];
}

/** Whether inspection `id` is on when a profile doesn't say. */
export function enabledByDefault(id: string): boolean {
  return BUILTIN_BY_ID.get(id)?.defaultEnabled ?? true;
}

/** Language-server codes a built-in inspection reports too, in the files open in the editor, by its id. */
const REPLACED_SERVER_CODES: Readonly<Record<string, string>> = {
  "lsp:java-analyzer:c-style-array": JAVA_C_STYLE_ARRAY_DECLARATION_INSPECTION,
};

/** Whether server code `id` is left to its built-in inspection, which `profile` has on. */
function isReplaced(profile: ProfileOverrides, id: string): boolean {
  const builtin = REPLACED_SERVER_CODES[id];
  return !!builtin && (profile[builtin]?.enabled ?? enabledByDefault(builtin));
}

/** Whether `diagnostics` are all left to a built-in inspection, which has fixes of its own. */
export function areReplaced(profile: ProfileOverrides, diagnostics: readonly Diagnostic[]): boolean {
  return (
    diagnostics.length > 0 &&
    diagnostics.every(
      (d) => !!d.code && isReplaced(profile, codeInspectionId(producerInspectionId(producerOf(d)), d.code)),
    )
  );
}

/** Option `key` of inspection `id` under `profile` (its default when unset). */
export function inspectionOption(profile: ProfileOverrides, id: string, key: string): boolean {
  const value = profile[id]?.options?.[key];
  if (typeof value === "boolean") return value;
  return BUILTIN_BY_ID.get(id)?.options?.find((o) => o.key === key)?.default ?? true;
}

/** The inspection a diagnostic of `producer` belongs to: its code's own when it has one. */
export interface InspectionRef {
  id: string;
  name: string;
}

export function diagnosticInspection(producer: string, d: Pick<Diagnostic, "code">): InspectionRef | null {
  if (!producer) return null;
  // Producers that publish several inspections (the Python inheritance checks) set each one's id as the code.
  const own = d.code ? BUILTIN_BY_ID.get(d.code) : undefined;
  if (own) return { id: own.id, name: own.name };
  const builtin = BUILTIN_BY_PRODUCER.get(producer);
  if (builtin && !(builtin.byCode && d.code)) return { id: builtin.id, name: builtin.name };
  const base = producerInspectionId(producer);
  const name = builtin?.name ?? producer;
  return d.code ? { id: codeInspectionId(base, d.code), name: `${name} ${d.code}` } : { id: base, name };
}

/** The `# noinspection` id of inspection `id`, if it can be suppressed that way. */
export function suppressIdOf(id: string): string | undefined {
  return BUILTIN_BY_ID.get(id)?.suppressId;
}

/** Inspection id of everything a producer reports. */
export function producerInspectionId(producer: string): string {
  return BUILTIN_BY_PRODUCER.get(producer)?.id ?? `lsp:${producer}`;
}

export const codeInspectionId = (base: string, code: string) => `${base}:${code}`;

/** Producer of a diagnostic: the reporting server, else the event's producer, else its `source`. */
export function producerOf(d: Diagnostic, fallback?: string): string {
  return d.server ?? fallback ?? d.source ?? "";
}

/** Set on diagnostics shown at the Typo level (rendered as a typo, not a weak warning). */
export interface TypoStyled {
  typo?: boolean;
}

export const isTypoStyled = (d: object): boolean => (d as TypoStyled).typo === true;

/**
 * `items` of `producer` under `profile`: disabled inspections dropped, severity
 * overrides applied (a code's own override wins over its server's, which wins
 * over a built-in check's default level). Returns `items` itself when the
 * profile changes nothing.
 */
export function applyProfile<D extends Diagnostic>(
  profile: ProfileOverrides,
  producer: string,
  items: readonly D[],
  keepReplaced = false,
): readonly D[] {
  const base = producerInspectionId(producer);
  const own = profile[base];
  if (!(own?.enabled ?? enabledByDefault(base))) return [];
  const fallback = BUILTIN_BY_PRODUCER.get(producer)?.defaultLevel;
  let changed = false;
  const out: D[] = [];
  for (const d of items) {
    const codeId = d.code ? codeInspectionId(base, d.code) : undefined;
    const code = codeId ? profile[codeId] : undefined;
    if (code?.enabled === false || (!keepReplaced && codeId && isReplaced(profile, codeId))) {
      changed = true;
      continue;
    }
    const level = code?.severity ?? own?.severity ?? (codeId && defaultLevelOf(codeId)) ?? fallback;
    const severity = level ? levelSeverity(level) : d.severity;
    if (level === "typo") {
      changed = true;
      out.push({ ...d, severity, typo: true });
    } else if (severity !== d.severity) {
      changed = true;
      out.push({ ...d, severity });
    } else {
      out.push(d);
    }
  }
  return changed ? out : items;
}

/**
 * Applies `profile` to diagnostics of mixed producers (Inspect Code results). They come from the
 * servers alone, so a code that a built-in inspection replaces in the editor stays.
 */
export function applyProfileMixed<D extends Diagnostic>(profile: ProfileOverrides, items: readonly D[]): D[] {
  const byProducer = new Map<string, D[]>();
  for (const d of items) {
    const p = producerOf(d);
    let list = byProducer.get(p);
    if (!list) byProducer.set(p, (list = []));
    list.push(d);
  }
  return [...byProducer].flatMap(([p, list]) => applyProfile(profile, p, list, true));
}

/**
 * `items` of `producer` with only the profile's severity remapping applied:
 * an inspection turned off still reports, at the severity the profile sets
 * for it (its code's own override winning over the producer's). Used by
 * "Run Inspection by Name", which runs the chosen inspection whatever the
 * profile says about it.
 */
export function applyProfileSeverity<D extends Diagnostic>(
  profile: ProfileOverrides,
  producer: string,
  items: readonly D[],
): readonly D[] {
  const base = producerInspectionId(producer);
  const own = profile[base];
  const fallback = BUILTIN_BY_PRODUCER.get(producer)?.defaultLevel;
  let changed = false;
  const out: D[] = [];
  for (const d of items) {
    const codeId = d.code ? codeInspectionId(base, d.code) : undefined;
    const code = codeId ? profile[codeId] : undefined;
    const level = code?.severity ?? own?.severity ?? (codeId && defaultLevelOf(codeId)) ?? fallback;
    const severity = level ? levelSeverity(level) : d.severity;
    if (level === "typo") {
      changed = true;
      out.push({ ...d, severity, typo: true });
    } else if (severity !== d.severity) {
      changed = true;
      out.push({ ...d, severity });
    } else {
      out.push(d);
    }
  }
  return changed ? out : items;
}

// --- profile in effect --------------------------------------------------------

let cache: { raw: unknown; hasProject: boolean; id: ProfileId; value: ProfileOverrides } | null = null;

function current(): { id: ProfileId; value: ProfileOverrides } {
  const { settings, project } = useProject.getState();
  const raw = obj(settings).inspections;
  const hasProject = !!project;
  if (cache && cache.raw === raw && cache.hasProject === hasProject) return cache;
  const valid = validateInspections(raw);
  const id = effectiveProfileId(valid, hasProject);
  cache = { raw, hasProject, id, value: overridesOf(valid, id) };
  return cache;
}

/** Overrides of the profile in effect. */
export function inspectionProfile(): ProfileOverrides {
  return current().value;
}

export function activeProfileId(): ProfileId {
  return current().id;
}

/** Overrides of a named profile from the effective settings. */
export function profileOverrides(id: ProfileId): ProfileOverrides {
  return overridesOf(inspectionSettings(), id);
}

/** Validated inspection settings (effective). */
export function inspectionSettings(): InspectionSettingsValid {
  return validateInspections(obj(useProject.getState().settings).inspections);
}

/** Calls `listener` whenever the profile in effect changes (its content, not just identity). */
export function subscribeInspectionProfile(listener: () => void): () => void {
  let last = JSON.stringify(inspectionProfile());
  return useProject.subscribe((s, prev) => {
    if (s.settings === prev.settings && s.project === prev.project) return;
    const next = JSON.stringify(inspectionProfile());
    if (next === last) return;
    last = next;
    listener();
  });
}

// --- diagnostic codes seen ----------------------------------------------------

/** A diagnostic code met at runtime, offered as its own inspection in Settings. */
export interface SeenCode {
  producer: string;
  code: string;
  source: string;
  sample: string;
}

const SEEN_KEY = "openidea.inspections.seenCodes";
const SEEN_LIMIT = 500;
let seen: Map<string, SeenCode> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function loadSeen(): Map<string, SeenCode> {
  if (seen) return seen;
  seen = new Map();
  try {
    const raw = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "[]");
    if (Array.isArray(raw)) {
      for (const e of raw) {
        const o = obj(e);
        if (typeof o.producer === "string" && typeof o.code === "string") {
          seen.set(`${o.producer}\u0000${o.code}`, {
            producer: o.producer,
            code: o.code,
            source: typeof o.source === "string" ? o.source : "",
            sample: typeof o.sample === "string" ? o.sample : "",
          });
        }
      }
    }
  } catch {
    // Unavailable storage: the list lives for this session only.
  }
  return seen;
}

/**
 * Names of the producers that aren't language servers, for Settings ›
 * Inspections: plugins (`plugin:<id>`) by their names.
 */
export const useProducerNames = create<{ names: ReadonlyMap<string, string> }>(() => ({ names: new Map() }));

/** Records the codes of a producer's diagnostics (persisted, shared with the Settings window). */
export function noteDiagnosticCodes(producer: string, items: readonly Diagnostic[]) {
  if (!producer) return;
  const map = loadSeen();
  let added = false;
  for (const d of items) {
    if (!d.code) continue;
    const key = `${producer}\u0000${d.code}`;
    if (map.has(key)) continue;
    map.set(key, { producer, code: d.code, source: d.source ?? "", sample: d.message.slice(0, 200) });
    added = true;
  }
  if (!added) return;
  while (map.size > SEEN_LIMIT) map.delete(map.keys().next().value!);
  saveTimer ??= setTimeout(() => {
    saveTimer = null;
    try {
      localStorage.setItem(SEEN_KEY, JSON.stringify([...map.values()]));
    } catch {
      // Ignored: see loadSeen.
    }
  }, 1000);
}

/** Codes seen in any window (re-read from storage, merged with this window's unsaved ones). */
export function seenDiagnosticCodes(): SeenCode[] {
  const mine = seen;
  seen = null;
  const map = loadSeen();
  for (const [k, v] of mine ?? []) if (!map.has(k)) map.set(k, v);
  return [...map.values()];
}
