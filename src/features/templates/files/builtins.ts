/** Built-in file templates for the "New ▸" menu, with the includes and code templates they `#parse`. */
import type { FileTemplate, TemplateFragment } from "./model";

/** Includes tab: fragments file templates pull in with `#parse("…")`. */
export const BUILTIN_INCLUDES: readonly TemplateFragment[] = [{ name: "File Header", body: "" }];

/** Opens empty: the notebook editor adds the first cell. */
const JUPYTER_NOTEBOOK_BODY = `{
 "cells": [],
 "metadata": {
  "kernelspec": {
   "display_name": "Python 3",
   "language": "python",
   "name": "python3"
  },
  "language_info": {
   "name": "python"
  }
 },
 "nbformat": 4,
 "nbformat_minor": 5
}
`;

/** Starts with a Markdown heading named after the file. */
const JUPYTER_TITLED_NOTEBOOK_BODY = `{
 "cells": [
  {
   "cell_type": "markdown",
   "id": "cell-title",
   "metadata": {},
   "source": [
    "# $NAME$"
   ]
  }
 ],
 "metadata": {
  "kernelspec": {
   "display_name": "Python 3",
   "language": "python",
   "name": "python3"
  },
  "language_info": {
   "name": "python"
  }
 },
 "nbformat": 4,
 "nbformat_minor": 5
}
`;

/** Code tab: the members the built-in test templates generate. */
export const BUILTIN_CODE_TEMPLATES: readonly TemplateFragment[] = [
  {
    name: "JUnit5 Test Method",
    description: "Java Class › JUnit 5 Test",
    body: "@Test\nvoid test() {\n    $END$\n}\n",
  },
  {
    name: "Kotlin JUnit5 Test Method",
    description: "Kotlin Class/File › JUnit 5 Test",
    body: "@Test\nfun test() {\n    $END$\n}\n",
  },
  {
    name: "Go Test Function",
    description: "Go File › Test file",
    body: "func Test$NAME$(t *testing.T) {\n\t$END$\n}\n",
  },
  {
    name: "Zig Test Function",
    description: "Zig File › Test file",
    body: 'test "$NAME$" {\n    $END$\n}\n',
  },
  {
    name: "Rust Test Function",
    description: "Rust File › Test module",
    body: "#[test]\nfn it_works() {\n    $END$\n}\n",
  },
  {
    name: "Vitest Test",
    description: "TypeScript File › Test",
    body: 'it("works", () => {\n  $END$\n});\n',
  },
  {
    name: "PHPUnit Test Method",
    description: "PHP Class › PHPUnit Test",
    body: "public function testSomething(): void\n{\n    $END$\n}\n",
  },
  {
    name: "pytest Test Function",
    description: "Python File › Test (pytest)",
    body: "def test_$NAME$():\n    $END$\n",
  },
];

/** Unity assembly definition: standard fields, named after the file. */
const ASMDEF_BODY = `{
  "name": "$NAME$",
  "rootNamespace": "",
  "references": [$END$],
  "includePlatforms": [],
  "excludePlatforms": [],
  "allowUnsafeCode": false,
  "overrideReferences": false,
  "precompiledReferences": [],
  "autoReferenced": true,
  "defineConstraints": [],
  "versionDefines": [],
  "noEngineReferences": false
}
`;

/** Unity assembly reference: references an assembly by name (`$NAME$` by default). */
const ASMREF_BODY = `{
  "reference": "$NAME$"$END$
}
`;

export const BUILTIN_FILE_TEMPLATES: readonly FileTemplate[] = [
  {
    id: "file",
    name: "File",
    icon: "file",
    extension: "",
    nameStyle: "asis",
    kinds: [{ id: "file", label: "File", body: "$END$" }],
  },
  {
    id: "rust",
    name: "Rust File",
    icon: "file-rust",
    extension: "rs",
    nameStyle: "snake",
    kinds: [
      { id: "module", label: "Module", body: "$END$\n" },
      { id: "struct", label: "Struct", body: "pub struct $NAME$ {\n    $END$\n}\n" },
      {
        id: "test",
        label: "Test module",
        body: '#[cfg(test)]\nmod tests {\n    use super::*;\n\n    #parse("Rust Test Function")\n}\n',
      },
    ],
  },
  {
    id: "typescript",
    name: "TypeScript File",
    icon: "file-ts",
    extension: "ts",
    nameStyle: "asis",
    kinds: [
      { id: "file", label: "File", body: "$END$\n" },
      { id: "class", label: "Class", body: "export class $NAME$ {\n  $END$\n}\n" },
      {
        id: "test",
        label: "Test",
        body: 'import { describe, expect, it } from "vitest";\n\ndescribe("$NAME$", () => {\n  #parse("Vitest Test")\n});\n',
      },
    ],
  },
  {
    id: "tsx",
    name: "React Component",
    icon: "file-tsx",
    extension: "tsx",
    nameStyle: "pascal",
    kinds: [
      {
        id: "component",
        label: "Function component",
        body: "export interface $NAME$Props {}\n\nexport function $NAME$(props: $NAME$Props) {\n  return <div>$END$</div>;\n}\n",
      },
      {
        id: "styled",
        label: "Component with CSS module",
        body: 'import styles from "./$NAME$.module.css";\n\nexport function $NAME$() {\n  return <div className={styles.root}>$END$</div>;\n}\n',
      },
    ],
  },
  {
    id: "vue",
    name: "Vue Component",
    icon: "file-vue",
    extension: "vue",
    nameStyle: "pascal",
    kinds: [
      {
        id: "composition",
        label: "Composition API",
        body: '<script setup lang="ts">\n$END$\n</script>\n\n<template>\n  <div></div>\n</template>\n\n<style scoped>\n\n</style>\n',
      },
      {
        id: "options",
        label: "Options API",
        body: '<script lang="ts">\nimport { defineComponent } from "vue";\n\nexport default defineComponent({\n  name: "$NAME$",\n});\n</script>\n\n<template>\n  <div>$END$</div>\n</template>\n\n<style scoped>\n\n</style>\n',
      },
    ],
  },
  {
    id: "svelte",
    name: "Svelte Component",
    icon: "file-svelte",
    extension: "svelte",
    nameStyle: "asis",
    kinds: [{ id: "component", label: "Svelte Component", body: "<script>\n  $END$\n</script>\n" }],
  },
  {
    id: "javascript",
    name: "JavaScript File",
    icon: "file-js",
    extension: "js",
    nameStyle: "asis",
    kinds: [{ id: "file", label: "File", body: "$END$\n" }],
  },
  {
    id: "python",
    name: "Python File",
    icon: "file-python",
    extension: "py",
    nameStyle: "snake",
    kinds: [
      { id: "module", label: "Module", body: '"""$NAME$ module."""\n\n$END$\n' },
      {
        id: "class",
        label: "Class",
        body: "class $NAME$:\n    def __init__(self):\n        $END$\n",
      },
      { id: "test", label: "Test (pytest)", body: '#parse("pytest Test Function")\n' },
      { id: "script", label: "Script", body: 'def main():\n    $END$\n\n\nif __name__ == "__main__":\n    main()\n' },
    ],
  },
  {
    id: "jupyter",
    name: "Jupyter Notebook",
    icon: "file-jupyter",
    extension: "ipynb",
    nameStyle: "asis",
    kinds: [
      { id: "notebook", label: "Notebook", body: JUPYTER_NOTEBOOK_BODY },
      { id: "titled", label: "Notebook with a title", body: JUPYTER_TITLED_NOTEBOOK_BODY },
    ],
  },
  {
    id: "go",
    name: "Go File",
    icon: "file-go",
    extension: "go",
    nameStyle: "snake",
    packageStyle: "go",
    kinds: [
      { id: "file", label: "Empty file", body: "package $PACKAGE$\n\n$END$\n" },
      {
        id: "test",
        label: "Test file",
        body: 'package $PACKAGE$\n\nimport "testing"\n\n#parse("Go Test Function")\n',
      },
      { id: "main", label: "Main", body: "package main\n\nfunc main() {\n\t$END$\n}\n" },
    ],
  },
  {
    id: "go-mod",
    name: "Go Module",
    icon: "file-gomod",
    extension: "mod",
    nameStyle: "asis",
    defaultName: "go",
    kinds: [{ id: "module", label: "Module", body: "module $PROJECT_NAME$\n\ngo 1.20\n" }],
  },
  {
    id: "cpp-source",
    name: "C/C++ Source File",
    icon: "file-cpp",
    extension: "cpp",
    nameStyle: "asis",
    kinds: [
      { id: "cpp", label: "C++ source", body: "$END$\n" },
      { id: "c", label: "C source", body: "$END$\n", extension: "c", icon: "file-c" },
    ],
  },
  {
    id: "cpp-header",
    name: "C/C++ Header File",
    icon: "file-h",
    extension: "h",
    nameStyle: "asis",
    kinds: [
      { id: "h", label: "Header", body: "#pragma once\n\n$END$\n" },
      { id: "hpp", label: "C++ header", body: "#pragma once\n\n$END$\n", extension: "hpp" },
    ],
  },
  {
    id: "zig",
    name: "Zig File",
    icon: "file-zig",
    extension: "zig",
    nameStyle: "snake",
    kinds: [
      { id: "file", label: "Empty file", body: "$END$\n" },
      { id: "main", label: "Main", body: "pub fn main() !void {\n    $END$\n}\n" },
      { id: "test", label: "Test file", body: '#parse("Zig Test Function")\n' },
      { id: "struct", label: "Struct", body: "pub const $NAME$ = struct {\n    $END$\n};\n" },
    ],
  },
  {
    id: "php",
    name: "PHP File",
    icon: "file-php",
    extension: "php",
    nameStyle: "asis",
    kinds: [{ id: "file", label: "File", body: "<?php\n\n$END$\n" }],
  },
  {
    id: "php-class",
    name: "PHP Class",
    icon: "class",
    extension: "php",
    nameStyle: "pascal",
    packageStyle: "php",
    kinds: [
      {
        id: "class",
        label: "Class",
        body: '<?php\n\nnamespace $PACKAGE$;\n\n#parse("File Header")\nclass $NAME$\n{\n    $END$\n}\n',
      },
      {
        id: "interface",
        label: "Interface",
        body: '<?php\n\nnamespace $PACKAGE$;\n\n#parse("File Header")\ninterface $NAME$\n{\n    $END$\n}\n',
      },
      {
        id: "trait",
        label: "Trait",
        body: '<?php\n\nnamespace $PACKAGE$;\n\n#parse("File Header")\ntrait $NAME$\n{\n    $END$\n}\n',
      },
      {
        id: "enum",
        label: "Enum",
        body: '<?php\n\nnamespace $PACKAGE$;\n\n#parse("File Header")\nenum $NAME$\n{\n    $END$\n}\n',
      },
      {
        id: "test",
        label: "PHPUnit Test",
        body: '<?php\n\nnamespace $PACKAGE$;\n\nuse PHPUnit\\Framework\\TestCase;\n\n#parse("File Header")\nfinal class $NAME$ extends TestCase\n{\n    #parse("PHPUnit Test Method")\n}\n',
      },
    ],
  },
  {
    id: "java",
    name: "Java Class",
    icon: "class",
    extension: "java",
    nameStyle: "pascal",
    packageStyle: "jvm",
    dottedPackages: true,
    kinds: [
      {
        id: "class",
        label: "Class",
        icon: "class",
        body: 'package $PACKAGE$;\n\n#parse("File Header")\npublic class $NAME$ {\n    $END$\n}\n',
      },
      {
        id: "interface",
        label: "Interface",
        icon: "interface",
        body: 'package $PACKAGE$;\n\n#parse("File Header")\npublic interface $NAME$ {\n    $END$\n}\n',
      },
      {
        id: "enum",
        label: "Enum",
        icon: "enum",
        body: 'package $PACKAGE$;\n\n#parse("File Header")\npublic enum $NAME$ {\n    $END$\n}\n',
      },
      {
        id: "record",
        label: "Record",
        icon: "record",
        body: 'package $PACKAGE$;\n\n#parse("File Header")\npublic record $NAME$($END$) {\n}\n',
      },
      {
        id: "annotation",
        label: "Annotation",
        icon: "annotation",
        body: 'package $PACKAGE$;\n\n#parse("File Header")\npublic @interface $NAME$ {\n    $END$\n}\n',
      },
      {
        id: "exception",
        label: "Exception",
        icon: "exception",
        body: 'package $PACKAGE$;\n\n#parse("File Header")\npublic class $NAME$ extends java.lang.Exception {\n    $END$\n}\n',
      },
      {
        id: "test",
        label: "JUnit 5 Test",
        icon: "jvm-test",
        body: 'package $PACKAGE$;\n\nimport org.junit.jupiter.api.Test;\n\nimport static org.junit.jupiter.api.Assertions.*;\n\n#parse("File Header")\nclass $NAME$ {\n\n    #parse("JUnit5 Test Method")\n}\n',
      },
    ],
  },
  {
    id: "csharp",
    name: "C# Class",
    icon: "class",
    extension: "cs",
    nameStyle: "pascal",
    packageStyle: "csharp",
    kinds: (
      [
        ["class", "Class", "class"],
        ["interface", "Interface", "interface"],
        ["struct", "Struct", "struct"],
        ["enum", "Enum", "enum"],
        ["record", "Record", "record"],
      ] as const
    ).map(([id, label, keyword]) => ({
      id,
      label,
      body: `namespace $PACKAGE$;\n\n#parse("File Header")\npublic ${keyword} $NAME$\n{\n    $END$\n}\n`,
    })),
  },
  {
    id: "kotlin",
    name: "Kotlin Class/File",
    icon: "class",
    extension: "kt",
    nameStyle: "pascal",
    packageStyle: "jvm",
    dottedPackages: true,
    kinds: [
      {
        id: "class",
        label: "Class",
        body: 'package $PACKAGE$\n\n#parse("File Header")\nclass $NAME$ {\n    $END$\n}\n',
      },
      { id: "file", label: "File", body: "package $PACKAGE$\n\n$END$\n" },
      {
        id: "interface",
        label: "Interface",
        body: 'package $PACKAGE$\n\n#parse("File Header")\ninterface $NAME$ {\n    $END$\n}\n',
      },
      {
        id: "data",
        label: "Data class",
        body: 'package $PACKAGE$\n\n#parse("File Header")\ndata class $NAME$($END$)\n',
      },
      {
        id: "enum",
        label: "Enum class",
        body: 'package $PACKAGE$\n\n#parse("File Header")\nenum class $NAME$ {\n    $END$\n}\n',
      },
      {
        id: "object",
        label: "Object",
        body: 'package $PACKAGE$\n\n#parse("File Header")\nobject $NAME$ {\n    $END$\n}\n',
      },
      {
        id: "test",
        label: "JUnit 5 Test",
        body: 'package $PACKAGE$\n\nimport org.junit.jupiter.api.Test\nimport org.junit.jupiter.api.Assertions.*\n\n#parse("File Header")\nclass $NAME$ {\n\n    #parse("Kotlin JUnit5 Test Method")\n}\n',
      },
    ],
  },
  {
    id: "html",
    name: "HTML File",
    icon: "file-html",
    extension: "html",
    nameStyle: "asis",
    kinds: [
      {
        id: "html5",
        label: "HTML 5 file",
        body: '<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="UTF-8">\n  <meta name="viewport" content="width=device-width, initial-scale=1">\n  <title>$NAME$</title>\n</head>\n<body>\n$END$\n</body>\n</html>\n',
      },
      { id: "fragment", label: "Fragment", body: "$END$\n" },
    ],
  },
  {
    // ASP.NET Core: MVC views and layouts, Razor Pages, Razor components (`.razor`).
    id: "razor",
    name: "Razor File",
    icon: "file-razor",
    extension: "cshtml",
    nameStyle: "asis",
    kinds: [
      {
        id: "view",
        label: "View",
        body: '@{\n    ViewData["Title"] = "$NAME$";\n}\n\n<h1>@ViewData["Title"]</h1>\n$END$\n',
      },
      { id: "partial", label: "Partial View", body: "$END$\n" },
      {
        id: "layout",
        label: "Layout",
        body:
          '<!DOCTYPE html>\n<html lang="en">\n<head>\n    <meta charset="utf-8" />\n' +
          '    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n' +
          '    <title>@ViewData["Title"]</title>\n</head>\n<body>\n    @RenderBody()\n    $END$\n' +
          '    @await RenderSectionAsync("Scripts", required: false)\n</body>\n</html>\n',
      },
      {
        id: "page",
        label: "Razor Page",
        body: '@page\n@{\n    ViewData["Title"] = "$NAME$";\n}\n\n<h1>@ViewData["Title"]</h1>\n$END$\n',
      },
      {
        id: "component",
        label: "Razor Component",
        extension: "razor",
        body: "<h3>$NAME$</h3>\n\n@code {\n    $END$\n}\n",
      },
    ],
  },
  {
    id: "markdown",
    name: "Markdown File",
    icon: "file-md",
    extension: "md",
    nameStyle: "asis",
    kinds: [{ id: "md", label: "Markdown file", body: "# $NAME$\n\n$END$\n" }],
  },
  {
    // IDEA's "Stylesheet": one dialog, the kind picks the language.
    id: "stylesheet",
    name: "Stylesheet",
    icon: "file-css",
    extension: "css",
    nameStyle: "asis",
    kinds: [
      { id: "css", label: "CSS File", body: "$END$\n" },
      { id: "scss", label: "SCSS File", body: "$END$\n", extension: "scss" },
      { id: "sass", label: "Sass File", body: "$END$\n", extension: "sass" },
      { id: "less", label: "Less File", body: "$END$\n", extension: "less" },
    ],
  },
  {
    id: "json",
    name: "JSON File",
    icon: "file-json",
    extension: "json",
    nameStyle: "asis",
    kinds: [{ id: "json", label: "JSON file", body: "{\n  $END$\n}\n" }],
  },
  {
    id: "asmdef",
    name: "Unity Assembly Definition",
    icon: "file-json",
    extension: "asmdef",
    nameStyle: "asis",
    kinds: [{ id: "assembly-definition", label: "Assembly Definition", body: ASMDEF_BODY }],
  },
  {
    id: "asmref",
    name: "Unity Assembly Reference",
    icon: "file-json",
    extension: "asmref",
    nameStyle: "asis",
    kinds: [{ id: "assembly-reference", label: "Assembly Reference", body: ASMREF_BODY }],
  },
  {
    id: "yaml",
    name: "YAML File",
    icon: "file-yaml",
    extension: "yaml",
    nameStyle: "asis",
    kinds: [{ id: "yaml", label: "YAML file", body: "$END$\n" }],
  },
  {
    id: "toml",
    name: "TOML File",
    icon: "file-toml",
    extension: "toml",
    nameStyle: "asis",
    kinds: [{ id: "toml", label: "TOML file", body: "$END$\n" }],
  },
  {
    id: "shell",
    name: "Shell Script",
    icon: "file-shell",
    extension: "sh",
    nameStyle: "asis",
    kinds: [
      { id: "bash", label: "Bash script", body: "#!/usr/bin/env bash\nset -euo pipefail\n\n$END$\n" },
      { id: "sh", label: "POSIX sh script", body: "#!/bin/sh\n\n$END$\n" },
      { id: "zsh", label: "Zsh script", body: "#!/usr/bin/env zsh\n\n$END$\n", extension: "zsh" },
    ],
  },
  {
    id: "dockerfile",
    name: "Dockerfile",
    icon: "file-docker",
    extension: "",
    nameStyle: "asis",
    defaultName: "Dockerfile",
    kinds: [{ id: "dockerfile", label: "Dockerfile", body: "FROM $END$\n" }],
  },
  {
    id: "editorconfig",
    name: "EditorConfig File",
    icon: "file-config",
    extension: "",
    nameStyle: "asis",
    defaultName: ".editorconfig",
    kinds: [
      {
        id: "default",
        label: "Default properties",
        body: "root = true\n\n[*]\ncharset = utf-8\nend_of_line = lf\nindent_style = space\nindent_size = 4\ninsert_final_newline = true\ntrim_trailing_whitespace = true\n$END$",
      },
      { id: "root", label: "Root only", body: "root = true\n\n[*]\n$END$\n" },
    ],
  },
  {
    id: "gitignore",
    name: ".gitignore File",
    icon: "file-git",
    extension: "",
    nameStyle: "asis",
    defaultName: ".gitignore",
    kinds: [{ id: "gitignore", label: ".gitignore file", body: "$END$\n" }],
  },
  {
    id: "tomcat-context",
    name: "Tomcat Context Descriptor",
    icon: "file-config",
    extension: "xml",
    nameStyle: "asis",
    defaultName: "context",
    kinds: [
      {
        id: "context",
        label: "Tomcat Context Descriptor (context.xml)",
        body: '<?xml version="1.0" encoding="UTF-8"?>\n<Context antiJARLocking="true" path="$END$">\n</Context>\n',
      },
    ],
  },
];
