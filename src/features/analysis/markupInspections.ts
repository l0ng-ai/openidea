/** The IDE's own HTML, XML, YAML and properties inspections; they load with the first such editor. */
import { registerEditorContribution } from "@/editor/api";
import { htmlDeprecatedTagExtension } from "./htmlDeprecatedTag";
import { htmlDuplicateIdExtension } from "./htmlDuplicateId";
import { htmlEmptySelfClosingTagExtension } from "./htmlEmptySelfClosingTag";
import { htmlExtraClosingTagExtension } from "./htmlExtraClosingTag";
import { htmlMissingClosingTagExtension } from "./htmlMissingClosingTag";
import { htmlRequiredAltAttributeExtension } from "./htmlRequiredAltAttribute";
import { htmlRequiredTitleElementExtension } from "./htmlRequiredTitleElement";
import { propertiesIncompleteExtension } from "./propertiesIncomplete";
import { propertiesTrailingSpacesExtension } from "./propertiesTrailingSpaces";
import { xmlEmptyTagBodyExtension } from "./xmlEmptyTagBody";
import { yamlIncompatibleTypesExtension } from "./yamlIncompatibleTypes";
import { yamlRecursiveAliasExtension } from "./yamlRecursiveAlias";

export function activate(): () => void {
  const disposers = [
    registerEditorContribution({
      id: "analysis.html-required-alt-attribute",
      extensions: htmlRequiredAltAttributeExtension,
    }),
    registerEditorContribution({ id: "analysis.yaml-recursive-alias", extensions: yamlRecursiveAliasExtension }),
    registerEditorContribution({ id: "analysis.yaml-incompatible-types", extensions: yamlIncompatibleTypesExtension }),
    registerEditorContribution({
      id: "analysis.properties-trailing-spaces",
      extensions: propertiesTrailingSpacesExtension,
    }),
    registerEditorContribution({ id: "analysis.properties-incomplete", extensions: propertiesIncompleteExtension }),
    registerEditorContribution({ id: "analysis.html-extra-closing-tag", extensions: htmlExtraClosingTagExtension }),
    registerEditorContribution({
      id: "analysis.html-required-title-element",
      extensions: htmlRequiredTitleElementExtension,
    }),
    registerEditorContribution({
      id: "analysis.html-empty-self-closing-tag",
      extensions: htmlEmptySelfClosingTagExtension,
    }),
    registerEditorContribution({ id: "analysis.html-duplicate-id", extensions: htmlDuplicateIdExtension }),
    registerEditorContribution({ id: "analysis.html-deprecated-tag", extensions: htmlDeprecatedTagExtension }),
    registerEditorContribution({
      id: "analysis.html-missing-closing-tag",
      extensions: htmlMissingClosingTagExtension,
    }),
    registerEditorContribution({ id: "analysis.xml-empty-tag-body", extensions: xmlEmptyTagBodyExtension }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
