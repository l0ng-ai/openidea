/**
 * Plugin snippets and file templates feed stores that both the workbench and
 * the standalone Settings window read, so both windows share their projections.
 */
import { fileIconName } from "@/ui";
import { addContributedFileTemplate, addContributedSnippets } from "@/workbench/contributions";
import { matchesPattern } from "./fileMatch";
import { defineUiPoint } from "./projection";
import { usePlugins } from "./store";

interface FileIconDecl {
  id: string;
  patterns: string[];
}

interface SnippetsDecl {
  source: string;
  language: string;
  entries: { name: string; prefixes: string[]; body: string; description: string }[];
}

interface FileTemplateDecl {
  fileName?: string | null;
  variables?: { name: string; prompt: string }[];
  id: string;
  name: string;
  extension: string;
  body: string;
}

/** A new file's icon: the plugin's own file icon for it, else the built-in one. */
function templateIcon(pluginId: string, extension: string, fileName?: string | null): string {
  const file = fileName ?? `untitled.${extension}`;
  const own = usePlugins
    .getState()
    .ui.find(
      (c) =>
        c.pluginId === pluginId &&
        c.point === "fileIcons" &&
        (c.decl as FileIconDecl).patterns.some((p) => matchesPattern(p, file)),
    );
  return own ? `ext:fileIcon/${pluginId}/${(own.decl as FileIconDecl).id}` : fileIconName(file);
}

/** Registers the template contributions shared by the workbench and Settings. */
export function defineTemplateUiPoints(): () => void {
  const disposers = [
    defineUiPoint<SnippetsDecl>("snippets", {
      title: "Snippets",
      project: ({ pluginId, decl }, { plugin }) =>
        addContributedSnippets(
          decl.entries.map((s, i) => ({
            id: `plugin-snippet:${pluginId}:${decl.source}:${i}`,
            pluginName: plugin.name,
            language: decl.language,
            prefixes: s.prefixes,
            body: s.body,
            description: s.description,
          })),
        ),
    }),
    defineUiPoint<FileTemplateDecl>("fileTemplates", {
      title: "File Templates",
      project: ({ pluginId, decl }) =>
        addContributedFileTemplate({
          id: `plugin.${pluginId}.${decl.id}`,
          name: decl.name,
          icon: templateIcon(pluginId, decl.extension, decl.fileName),
          extension: decl.extension,
          nameStyle: "asis",
          fileName: decl.fileName ?? undefined,
          variables: decl.variables,
          inferPackage: true,
          kinds: [{ id: "file", label: decl.name, body: decl.body }],
        }),
    }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
