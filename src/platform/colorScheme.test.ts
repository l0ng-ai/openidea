import { readFileSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ATTRIBUTES,
  CLEAR_COLOR,
  customSchemes,
  SCHEMES,
  effectiveScheme,
  inheritChain,
  isEditorPalette,
  listSchemes,
  _setSchemeSource,
  overrideDeclarations,
  resolvedAttribute,
  resolvedSchemeTokens,
  schemeAfterThemeChange,
  schemeCss,
  fileLanguageAttributes,
  schemeKind,
  schemeLanguageAttributes,
  schemeTokens,
} from "./colorScheme";
import { addContributedScheme, contributedScheme, pluginSchemeRef, useContributedSchemes } from "./themes";
import { exportIcls } from "./icls";
import { fontWeightVars, validateEditorExtras } from "./editorSettings";
import type { Settings } from "./ipc";
import { useProject } from "./project";
import { installColorScheme } from "@/editor/core/colorSchemeRuntime";
import { languageDefaultsCss } from "@/test/colorScheme";

describe("color schemes", () => {
  beforeAll(() => _setSchemeSource(readFileSync("src/styles/tokens.css", "utf8")));
  it("sets and clears SQL statement preview colours independently", () => {
    for (const [effectColor, background] of [
      ["#123456", CLEAR_COLOR],
      [CLEAR_COLOR, "#abcdef"],
      [CLEAR_COLOR, CLEAR_COLOR],
    ] as const) {
      const css = schemeCss("dark", { dark: { sqlStatementToExecute: { effectColor, background } } });
      expect(css).toContain(`--border-sql-statement: ${effectColor} !important;`);
      expect(css).toContain(`--bg-sql-statement: ${background} !important;`);
    }
  });

  it("reads resolved scheme tokens from tokens.css", () => {
    expect(schemeTokens("light").get("--syn-keyword")).toBe("#0033b3");
    expect(schemeTokens("dark").get("--syn-keyword")).toBe("#cf8e6d");
    expect(schemeTokens("light").get("--bg-editor")).not.toMatch(/var\(/);
    const dark = schemeTokens("dark");
    expect(dark.get("--syn-python-builtin")).toBe("#8888c6");
    expect(dark.get("--syn-python-predefined-definition")).toBe("#b200b2");
    expect(dark.get("--syn-python-predefined-usage")).toBe("#b200b2");
    expect(dark.get("--syn-python-instance-attribute")).toBe("#bcbec4");
    expect(dark.get("--syn-python-fstring")).toBe("#a5c261");
    expect(dark.get("--syn-python-bytes")).toBe("#a5c261");
  });

  it.each(["light", "dark"] as const)("inherits new doc tokens for older %s custom schemes", (parent) => {
    const customs = { "custom-old": { name: "Old", parent, attributes: {} } };
    for (const id of ["docCommentTag", "docCommentTagValue", "docCommentMarkup"])
      expect(resolvedAttribute("custom-old", id, customs)).toEqual(resolvedAttribute(parent, id));
  });

  it("gives a scheme saved without data grid colours the defaults (#11741)", () => {
    const customs = {
      "custom-old": { name: "Old", parent: "light" as const, attributes: { caretRow: { background: "#eeeeee" } } },
    };
    expect(resolvedAttribute("custom-old", "dbNull", customs)).toEqual({
      foreground: "#6c707e",
      bold: false,
      italic: true,
    });
    // The stripes follow the scheme's caret row, as they did before the scheme could set them.
    expect(resolvedAttribute("custom-old", "dbRowStripe", customs)).toEqual({ background: "#eeeeee" });
    // So they do after the user's own change of the caret row.
    const mine = { caretRow: { background: "#ffe0e0" } };
    expect(resolvedAttribute("custom-old", "dbRowStripe", customs, false, undefined, mine)).toEqual({
      background: "#ffe0e0",
    });
  });

  it("gives PHP variables and function calls their own colours, as PhpStorm (#1532)", () => {
    expect(schemeTokens("dark").get("--syn-php-variable")).toBe("#c77dbb");
    expect(schemeTokens("dark").get("--syn-php-function-call")).toBe("#56a8f5");
    expect(schemeTokens("light").get("--syn-php-variable")).toBe("#871094");
    expect(schemeTokens("light").get("--syn-php-function-call")).toBe("#00627a");
    expect(resolvedAttribute("dark", "php.identifier").foreground).toBe("#c77dbb");
    expect(resolvedAttribute("light", "php.functionCall").foreground).toBe("#00627a");
    const css = readFileSync("src/styles/tokens.css", "utf8");
    expect(css).toMatch(
      /\.cm-editor\[data-language="PHP"\],\s*\.cm-editor \[data-language="PHP"\] \{\s*--syn-variable: var\(--syn-php-variable\);/,
    );
    // An imported PHP_VAR still wins: language overrides are emitted for the same element, !important.
    const imported = schemeCss(
      "theme-default",
      { dark: { "php.identifier": { foreground: "#48d8ee" } } },
      document.documentElement,
    );
    expect(imported).toMatch(
      /\.cm-editor\[data-language="PHP"\], \.cm-editor \[data-language="PHP"\] \{\n {2}--syn-variable: #48d8ee !important;/,
    );
  });

  it("inherits PHP parameter styles until the argument or promoted property has its own override", () => {
    const attributes = {
      "php.parameter": { foreground: "#123456", bold: true },
      "php.namedArgument": { foreground: "#654321" },
    };
    for (const parent of ["dark", "light"] as const) {
      const schemes = { "custom-php": { name: "PHP", parent, attributes } };
      expect(resolvedAttribute("custom-php", "php.namedArgument", schemes)).toMatchObject({
        foreground: "#654321",
        bold: true,
      });
      expect(resolvedAttribute("custom-php", "php.promotedProperty", schemes)).toMatchObject(
        attributes["php.parameter"],
      );
      expect(resolvedAttribute(parent, "php.this", {}, false, undefined, attributes)).toMatchObject(
        attributes["php.parameter"],
      );
      expect(resolvedAttribute("custom-php", "java.parameter", schemes).foreground).not.toBe("#123456");
    }
  });

  it("reports the italic static symbols and PHP static fields the editor draws by default (#4493)", () => {
    for (const scheme of ["dark", "light"]) {
      expect(resolvedAttribute(scheme, "staticSymbol").italic).toBe(true);
      expect(resolvedAttribute(scheme, "php.staticField").italic).toBe(true);
    }
  });

  it("resolves Java's Class Fields through the static and instance field defaults (#7643)", () => {
    const attr = (id: string) => ATTRIBUTES.find((a) => a.id === id)!;
    expect(inheritChain(attr("java.staticFinalField"))).toEqual(["java-constant", "static-property", "property"]);
    expect(inheritChain(attr("java.instanceFinalField"))).toEqual(["java-instance-final-field", "property"]);
    for (const scheme of ["dark", "light"]) {
      const field = resolvedAttribute(scheme, "field").foreground;
      expect(field).toBeTruthy();
      for (const id of ["java.staticFinalField", "java.staticField", "staticField"]) {
        expect(resolvedAttribute(scheme, id)).toMatchObject({ foreground: field, italic: true });
      }
      expect(resolvedAttribute(scheme, "java.instanceFinalField")).toMatchObject({ foreground: field });
      expect(resolvedAttribute(scheme, "java.instanceFinalField").italic).not.toBe(true);
    }
  });

  it("keeps an imported scheme's gutter on its editor background unless it sets its own", () => {
    const customs = (gutter?: string) => ({
      "custom-a": {
        name: "A",
        parent: "dark" as const,
        attributes: { text: { background: "#2b2b2b" }, ...(gutter ? { gutter: { background: gutter } } : {}) },
      },
    });
    expect(schemeCss("custom-a", undefined, document.documentElement, customs())).toContain(
      "--bg-editor-gutter: #2b2b2b !important;",
    );
    expect(schemeCss("custom-a", undefined, document.documentElement, customs("#313335"))).toContain(
      "--bg-editor-gutter: #313335 !important;",
    );
  });

  it("offers a Go scheme page and scopes its overrides to Go editors", () => {
    expect(ATTRIBUTES.find((a) => a.id === "go.constant")?.path).toEqual(["Go"]);
    const css = schemeCss("dark", { dark: { "go.constant": { foreground: "#224466" } } });
    expect(css).toContain('.cm-editor[data-language="Go"]');
    // A Go code block in a Markdown editor (#3808).
    expect(css).toContain('.cm-editor [data-language="Go"]');
    expect(css).toContain("--syn-constant: #224466 !important");
  });

  it("offers a JavaScript and TypeScript page whose Decorator leaves other languages' Metadata alone (#4059)", () => {
    const page = ATTRIBUTES.filter((a) => a.path[0] === "JavaScript and TypeScript").map((a) => a.id);
    expect(page).toEqual(
      expect.arrayContaining(["javascript.decorator", "javascript.globalVariable", "javascript.globalFunction"]),
    );
    expect(page).not.toContain("javascript.metadata");
    const css = schemeCss("dark", {
      dark: { "javascript.decorator": { foreground: "#224466" }, "javascript.globalFunction": { italic: true } },
    });
    for (const editor of ["JavaScript", "JSX", "TypeScript", "TSX", "Angular TypeScript", "Svelte"])
      expect(css).toContain(`.cm-editor[data-language="${editor}"]`);
    expect(css).not.toContain('data-language="Kotlin"');
    expect(css).toContain("--syn-decorator: #224466 !important");
    expect(css).toContain("--syn-global-function-italic: italic !important");
    expect(css).not.toMatch(/:root \{[^}]*--syn-decorator/);
  });

  it("splits Predefined symbol into types and functions and keeps literals apart from Constant (#4059)", () => {
    for (const [child, parent] of [
      ["predefinedType", "predefined"],
      ["predefinedFunction", "predefined"],
      ["literalKeyword", "keyword"],
      ["kotlin.predefinedType", "kotlin.predefined"],
      ["kotlin.literalKeyword", "kotlin.keyword"],
    ] as const)
      expect(resolvedAttribute("dark", child)).toEqual(resolvedAttribute("dark", parent));
    expect(resolvedAttribute("dark", "kotlin.literalKeyword")).not.toEqual(
      resolvedAttribute("dark", "kotlin.constant"),
    );
    // A language's Predefined symbol still reaches unset types and functions: they are not set on :root.
    const css = schemeCss("dark", { dark: { "kotlin.predefined": { foreground: "#224466" } } });
    const kotlin = css.slice(css.indexOf('.cm-editor[data-language="Kotlin"]')).split("}")[0];
    expect(kotlin).not.toContain("--syn-builtin-type");
    expect(css).not.toMatch(/:root \{[^}]*--syn-builtin-type/);
    const split = schemeCss("dark", {
      dark: {
        "kotlin.predefinedType": { foreground: "#bcbec4" },
        "kotlin.predefinedFunction": { foreground: "#56a8f5" },
      },
    });
    expect(split).toContain("--syn-builtin-type: #bcbec4 !important");
    expect(split).toContain("--syn-builtin-function: #56a8f5 !important");
  });

  it("offers TypeScript's interface, type alias and type parameter, in the class name's style until set (#5619)", () => {
    const page = ATTRIBUTES.filter((a) => a.path[0] === "JavaScript and TypeScript").map((a) => a.id);
    expect(page).toEqual(
      expect.arrayContaining(["javascript.interface", "javascript.typeAlias", "javascript.typeParameter"]),
    );
    const customs = {
      "custom-t": {
        name: "T",
        parent: "dark" as const,
        attributes: { "javascript.className": { foreground: "#123456" } },
      },
    };
    for (const id of ["javascript.interface", "javascript.typeAlias", "javascript.typeParameter"])
      expect(resolvedAttribute("custom-t", id, customs)?.foreground).toBe("#123456");
    const css = schemeCss("dark", { dark: { "javascript.interface": { foreground: "#4ec9b0" } } });
    expect(css).toContain("--syn-javascript-interface: #4ec9b0 !important");
    expect(css).not.toMatch(/:root \{[^}]*--syn-javascript-interface/);
  });

  it("offers Java's interface, abstract class, enum and type parameter, in the class name's style until set (#6415)", () => {
    const ids = ["java.interface", "java.abstractClass", "java.enum", "java.typeParameter"];
    const page = ATTRIBUTES.filter((a) => a.path[0] === "Java").map((a) => a.id);
    expect(page).toEqual(expect.arrayContaining(ids));
    const customs = {
      "custom-j": { name: "J", parent: "dark" as const, attributes: { "java.className": { foreground: "#123456" } } },
    };
    for (const id of ids.slice(0, 3)) expect(resolvedAttribute("custom-j", id, customs)?.foreground).toBe("#123456");
    // Type parameters have their own colour in the built-in themes (#11378), Kotlin's falling back to Java's.
    expect(resolvedAttribute("custom-j", "java.typeParameter", customs)?.foreground).toBe("#16baac");
    expect(resolvedAttribute("light", "java.typeParameter")?.foreground).toBe("#007e8a");
    expect(resolvedAttribute("dark", "kotlin.typeParameter")?.foreground).toBe("#16baac");
    const css = schemeCss("dark", { dark: { "java.enum": { foreground: "#4ec9b0" } } });
    expect(css).toContain("--syn-java-enum: #4ec9b0 !important");
    expect(css).not.toMatch(/:root \{[^}]*--syn-java-enum/);
  });

  it("shows an unset Global function in the function declaration style, then its own (#4059)", () => {
    const fn = resolvedAttribute("dark", "functionDeclaration");
    expect(resolvedAttribute("dark", "javascript.globalFunction")).toEqual(fn);
    const customs = {
      "custom-g": {
        name: "G",
        parent: "dark" as const,
        attributes: { functionDeclaration: { foreground: "#123456" }, "javascript.globalFunction": { italic: true } },
      },
    };
    expect(resolvedAttribute("custom-g", "javascript.globalFunction", customs)).toMatchObject({
      foreground: "#123456",
      italic: true,
    });
  });

  it("offers a C# scheme page and scopes its overrides to C# editors", () => {
    expect(ATTRIBUTES.find((a) => a.id === "csharp.className")?.path).toEqual(["C#"]);
    const css = schemeCss("dark", { dark: { "csharp.keyword": { foreground: "#224466" } } });
    expect(css).toContain('.cm-editor[data-language="C#"]');
    expect(css).toContain("--syn-keyword: #224466 !important");
  });

  it("offers a C/C++ scheme page and scopes its overrides to C and C++ editors only", () => {
    expect(ATTRIBUTES.find((a) => a.id === "cpp.packageReference")?.path).toEqual(["C/C++"]);
    expect(ATTRIBUTES.find((a) => a.id === "cpp.predefined")?.language).toBe("C/C++");
    const css = schemeCss("dark", {
      dark: { "cpp.packageReference": { foreground: "#224466" }, "cpp.predefined": { italic: true } },
    });
    const block = css.slice(css.indexOf('.cm-editor[data-language="C"]'));
    expect(block).toContain('.cm-editor [data-language="C"]');
    expect(block).toContain('.cm-editor[data-language="C++"]');
    expect(block).toContain('.cm-editor [data-language="C++"]');
    expect(block).toContain("--syn-namespace: #224466 !important");
    expect(block).toContain("--syn-builtin-italic: italic !important");
    expect(css).not.toContain('data-language="Java"]');
    expect(css.indexOf('.cm-editor[data-language="C"]')).toBeGreaterThan(css.indexOf(":root"));
  });

  it("offers a Julia scheme page and scopes Julia overrides to Julia editors", () => {
    expect(ATTRIBUTES.find((a) => a.id === "julia.functionCall")?.path).toEqual(["Julia"]);
    expect(ATTRIBUTES.find((a) => a.id === "julia.className")?.path).toEqual(["Julia"]);
    const css = schemeCss("dark", {
      dark: { "julia.functionCall": { foreground: "#224466" }, "julia.className": { italic: true } },
    });
    expect(css).toContain('.cm-editor[data-language="Julia"]');
    expect(css).toContain('.cm-editor [data-language="Julia"]');
    expect(css).toContain("--syn-function-call: #224466 !important");
    expect(css).toContain("--syn-type-italic: italic !important");
    expect(css.indexOf('.cm-editor[data-language="Julia"]')).toBeGreaterThan(css.indexOf(":root"));
  });

  it("offers a Rust page whose colours leave C# editors alone", () => {
    expect(ATTRIBUTES.find((a) => a.id === "rust.className")?.path).toEqual(["Rust"]);
    const css = schemeCss("dark", {
      dark: { "rust.keyword": { foreground: "#224466" }, "csharp.keyword": { foreground: "#664422" } },
    });
    const block = (language: string) => css.slice(css.indexOf(`.cm-editor[data-language="${language}"]`)).split("}")[0];
    expect(block("Rust")).toContain("--syn-keyword: #224466 !important");
    expect(block("Rust")).not.toContain("#664422");
    expect(block("C#")).toContain("--syn-keyword: #664422 !important");
    expect(block("C#")).not.toContain("#224466");
  });

  it("colours C# as Rider and Rust as RustRover by default, in their own editors only", () => {
    const css = schemeCss("light", undefined);
    const block = (language: string) => css.slice(css.indexOf(`.cm-editor[data-language="${language}"]`)).split("}")[0];
    expect(block("C#")).toContain("--syn-keyword: #0f54d6 !important");
    expect(block("C#")).toContain("--syn-function-call: #00855f !important");
    expect(block("Rust")).toContain("--syn-type: #a04908 !important");
    expect(css.split(".cm-editor")[0]).not.toContain("#0f54d6");
    expect(resolvedAttribute("dark", "csharp.keyword").foreground).toBe("#6c95eb");
    expect(resolvedAttribute("dark", "csharp.constant")).toMatchObject({
      foreground: "#66c3cc",
      bold: true,
      italic: false,
    });
    expect(resolvedAttribute("dark", "rust.className").foreground).toBe("#86985d");
    expect(resolvedAttribute("dark", "rust.macro").foreground).toBe("#4eade5");
    expect(resolvedAttribute("light", "rust.self").foreground).toBe("#1c5dfe");
    expect(block("Rust")).toContain("--syn-rust-self: #1c5dfe !important");
    // Without RustRover's colours, macros keep the metadata colour and `self` the keyword's.
    expect(resolvedAttribute("solarized-dark", "rust.self").foreground).toBe(
      resolvedAttribute("solarized-dark", "keyword").foreground,
    );
    // The user's choice replaces Rider's.
    const mine = schemeCss("dark", { dark: { "csharp.keyword": { foreground: "#123456" } } });
    const csharp = mine.slice(mine.indexOf('.cm-editor[data-language="C#"]')).split("}")[0];
    expect(csharp).toContain("--syn-keyword: #123456 !important");
    expect(csharp).not.toContain("--syn-keyword: #6c95eb");
    // An imported scheme keeps its own C# colours and takes Rider's for the rest, by its parent.
    const customs = {
      "custom-rider": {
        name: "Rider Islands Dark",
        parent: "dark" as const,
        attributes: { keyword: { foreground: "#6c95eb" }, "csharp.number": { foreground: "#aabbcc" } },
      },
    };
    const imported = schemeCss("custom-rider", undefined, undefined, customs);
    const importedCsharp = imported.slice(imported.indexOf('.cm-editor[data-language="C#"]')).split("}")[0];
    expect(importedCsharp).toContain("--syn-number: #aabbcc !important");
    expect(importedCsharp).toContain("--syn-csharp-struct: #e1bfff !important");
    expect(resolvedAttribute("custom-rider", "rust.macro", customs).foreground).toBe("#4eade5");
    // Rust keeps RustRover's colours over the Rider base: keyword, string, comment and all.
    const importedRust = imported.slice(imported.indexOf('.cm-editor[data-language="Rust"]')).split("}")[0];
    expect(importedRust).toContain("--syn-keyword: #cf8e6d !important");
    expect(importedRust).toContain("--syn-string: #6aab73 !important");
    expect(resolvedAttribute("custom-rider", "rust.lineComment", customs)).toMatchObject({
      foreground: "#7a7e85",
      italic: false,
    });
    // Schemes Rider has no counterpart of keep the Language Defaults.
    expect(schemeCss("solarized-dark", undefined)).not.toContain('data-language="C#"');
  });

  it("colours SQL as Rider shows it injected into C#, on the injected fragment only", () => {
    const fragment = '.cm-editor .cm-embedded-sql[data-language="SQL"] {';
    const rule = (css: string, head: string) => (css.includes(head) ? css.slice(css.indexOf(head)).split("}")[0] : "");
    const sqlEditor = '.cm-editor[data-language="SQL"], .cm-editor [data-language="SQL"] {';
    // SQL files and database consoles keep the scheme's own SQL colours; only the fragment takes Rider's.
    const builtIn = schemeCss("dark", undefined, null);
    expect(builtIn).not.toContain('.cm-editor[data-language="SQL"]');
    expect(rule(builtIn, fragment)).toContain("--syn-keyword: #6c95eb !important");
    expect(builtIn.endsWith(languageDefaultsCss("dark"))).toBe(true);
    // The user's SQL colour applies to SQL editors and, over Rider's, to the fragment.
    const user = schemeCss("dark", { dark: { "sql.keyword": { foreground: "#123456" } } }, null);
    expect(rule(user, sqlEditor)).toBe(`${sqlEditor}\n  --syn-keyword: #123456 !important;\n`);
    expect(rule(user, fragment)).toContain("--syn-keyword: #123456 !important");
    expect(rule(user, fragment)).not.toContain("--syn-keyword: #6c95eb");
    expect(rule(user, fragment)).toContain("--syn-sql-table: #c191ff !important");
    // An imported scheme's own SQL colours apply to SQL editors too, and win on the fragment.
    const customs = {
      "custom-rider": {
        name: "Rider Islands Dark",
        parent: "dark" as const,
        attributes: { "sql.table": { foreground: "#aabbcc" } },
      },
    };
    const css = schemeCss("custom-rider", undefined, undefined, customs);
    expect(rule(css, sqlEditor)).toBe(`${sqlEditor}\n  --syn-sql-table: #aabbcc !important;\n`);
    const sql = rule(css, fragment);
    expect(sql).toContain("--syn-keyword: #6c95eb !important");
    expect(sql).toContain("--syn-sql-table: #aabbcc !important");
    expect(sql).not.toContain("#c191ff");
    expect(sql).toContain("--syn-sql-alias-italic: italic !important");
    // The fragment's background is a general key, as in JetBrains: the scheme's own wins over Rider's.
    expect(css.split(".cm-editor")[0]).toContain("--bg-injected-fragment: #332c29 !important");
    const own = { ...customs["custom-rider"], attributes: { injectedFragment: { background: "#101010" } } };
    const mine = schemeCss("custom-rider", undefined, undefined, { "custom-rider": own });
    expect(mine.split(".cm-editor")[0]).toContain("--bg-injected-fragment: #101010 !important");
  });

  it("resolves and previews SQL as a .sql file shows it, not as Rider's injected fragment", () => {
    // The SQL settings page shows the Language Defaults that SQL files get, not Rider's #6c95eb.
    const keyword = resolvedAttribute("dark", "sql.keyword").foreground;
    expect(keyword).toBe(resolvedAttribute("dark", "keyword").foreground);
    expect(keyword).toBe("#cf8e6d");
    expect(resolvedAttribute("light", "sql.table").foreground).not.toBe("#6b2fba");
    // The preview's SQL colours (previewVars) carry none of Rider's built-in SQL defaults.
    for (const id of ["dark", "light"]) {
      expect(overrideDeclarations(fileLanguageAttributes(id), "SQL")).toEqual([]);
      expect(overrideDeclarations(fileLanguageAttributes(id), "C#")).not.toEqual([]);
    }
    // An imported scheme's own SQL colours still apply (the user's are added on top by the page itself).
    const customs = {
      "custom-rider": {
        name: "Rider Islands Dark",
        parent: "dark" as const,
        attributes: { "sql.table": { foreground: "#aabbcc" } },
      },
    };
    expect(resolvedAttribute("custom-rider", "sql.table", customs).foreground).toBe("#aabbcc");
    expect(overrideDeclarations(fileLanguageAttributes("custom-rider", customs), "SQL")).toEqual([
      ["--syn-sql-table", "#aabbcc"],
    ]);
    expect(resolvedAttribute("custom-rider", "sql.keyword", customs).foreground).toBe("#cf8e6d");
    // The scheme's CSS still has them, for the fragment of a C# string.
    expect(overrideDeclarations(schemeLanguageAttributes("dark"), "SQL")).toContainEqual(["--syn-keyword", "#6c95eb"]);
  });

  it("groups Python attributes as PyCharm's color settings page does", () => {
    const python = (name: string) => ATTRIBUTES.find((a) => a.id === `py${name}`)!;
    expect(python("Number").name).toBe("Number");
    expect(python("Keyword").name).toBe("Keyword");
    expect(python("LineComment").name).toBe("Line comment");
    expect(python("String").name).toBe("String › Text (unicode)");
    expect(python("ValidEscape").name).toBe("String › Escape sequence › Valid");
    expect(python("InvalidEscape").name).toBe("String › Escape sequence › Invalid");
    expect(python("FString").name).toBe("String › f-string › Expression braces");
    expect(python("Bytes").name).toBe("String › Binary (bytes)");
    expect(python("Docstring").name).toBe("Docstring › Text");
    expect(python("OperationSign").name).toBe("Braces and Operators › Operation sign");
    expect(python("Parentheses").name).toBe("Braces and Operators › Parentheses");
    expect(python("FunctionDeclaration").name).toBe("Functions › Function definition");
    expect(python("FunctionCall").name).toBe("Functions › Function call");
    expect(python("MethodCall").name).toBe("Functions › Method call");
    expect(python("NestedFunction").name).toBe("Functions › Nested function definition");
    expect(python("Parameter").name).toBe("Parameters › Parameter");
    expect(python("Self").name).toBe("Parameters › 'self' parameter");
    expect(python("KeywordArg").name).toBe("Keyword argument");
    expect(python("PredefinedDefinition").name).toBe("Special names › Definition");
    expect(python("PredefinedUsage").name).toBe("Special names › Usage");
    expect(python("Builtin").name).toBe("Special names › Built-in name");
    expect(python("Decorator").name).toBe("Special names › Decorator");
    expect(python("ClassDefinition").name).toBe("Classes › Class definition");
    expect(python("LocalVariable").name).toBe("Identifiers › Local variables");
    expect(python("GlobalVariable").name).toBe("Identifiers › Global variable");
    // Attribute ids (the override and .icls keys) keep their old, stable names.
    for (const a of ATTRIBUTES.filter((a) => a.path[0] === "Python")) {
      expect(a.id).toMatch(/^py[A-Z]/);
      expect(a.language).toBe("Python");
    }
  });

  it("scopes Python overrides to Python editors and falls back to the shared token like JetBrains", () => {
    // Shared token: a Python override lands in the language block, not on :root.
    expect(ATTRIBUTES.find((a) => a.id === "pyKeyword")?.token).toBe("keyword");
    const css = schemeCss("dark", { dark: { pyKeyword: { foreground: "#224466" } } });
    expect(css).toContain('.cm-editor[data-language="Python"]');
    expect(css).toContain("--syn-keyword: #224466 !important");
    expect(css.indexOf('.cm-editor[data-language="Python"]')).toBeGreaterThan(css.indexOf(":root"));
    // Unset values resolve through the shared scheme token, as JetBrains' fallback keys do.
    expect(resolvedAttribute("dark", "pyKeyword")).toMatchObject({ foreground: "#cf8e6d" });
  });

  it("offers IntelliJ's JSON page and scopes its overrides to JSON editors", () => {
    expect(
      ATTRIBUTES.filter((a) => a.path[0] === "JSON")
        .map((a) => a.name)
        .sort(),
    ).toEqual([
      "Braces",
      "Brackets",
      "Colon",
      "Comma",
      "Invalid escape sequence",
      "Keyword",
      "Number",
      "Property key",
      "String",
      "Valid escape sequence",
    ]);
    // A shared token stays on the Language Defaults colour until overridden, and only in JSON editors.
    const keyword = schemeCss("dark", { dark: { jsonKeyword: { foreground: "#224466" } } });
    expect(keyword).toContain('.cm-editor[data-language="JSON"]');
    expect(keyword.slice(keyword.indexOf('.cm-editor[data-language="JSON"]'))).toContain(
      "--syn-keyword: #224466 !important",
    );
    expect(keyword.slice(0, keyword.indexOf('.cm-editor[data-language="JSON"]'))).not.toContain("#224466");
    // The punctuation and the property key have tokens of their own, so they recolour apart from the generic ones.
    const colon = schemeCss("dark", { dark: { jsonColon: { foreground: "#aa0000" } } });
    expect(colon).toContain("--syn-json-colon: #aa0000 !important");
    expect(ATTRIBUTES.find((a) => a.id === "jsonPropertyKey")).toMatchObject({
      token: "json-property-key",
      inherit: "property",
    });
  });

  it("re-resolves Python fallback tokens inside the Python block, as PY.METHOD_CALL falls back to PY.FUNCTION_CALL", () => {
    const block = (css: string) => css.slice(css.indexOf('.cm-editor[data-language="Python"]'));
    // `--syn-python-method-call: var(--syn-function-call)` is computed on :root; the Python block re-declares it.
    const call = block(schemeCss("dark", { dark: { pyFunctionCall: { foreground: "#d56075" } } }));
    expect(call).toContain("--syn-function-call: #d56075 !important");
    expect(call).toContain("--syn-python-method-call: var(--syn-function-call) !important");
    expect(call).not.toContain("--syn-python-nested-function");
    // PY.NESTED_FUNC_DEFINITION falls back to PY.FUNC_DEFINITION.
    const definition = block(schemeCss("dark", { dark: { pyFunctionDeclaration: { foreground: "#123456" } } }));
    expect(definition).toContain("--syn-python-nested-function: var(--syn-function) !important");
    // A Method call colour of its own wins.
    const own = block(
      schemeCss("dark", {
        dark: { pyFunctionCall: { foreground: "#d56075" }, pyMethodCall: { foreground: "#abcdef" } },
      }),
    );
    expect(own).toContain("--syn-python-method-call: #abcdef !important");
    expect(own).not.toContain("--syn-python-method-call: var(");
    // Font style alone leaves the colour following Function call.
    const bold = block(
      schemeCss("dark", { dark: { pyFunctionCall: { foreground: "#d56075" }, pyMethodCall: { bold: true } } }),
    );
    expect(bold).toContain("--syn-python-method-call: var(--syn-function-call) !important");
    // The other shared-token fallbacks follow too.
    const shared = block(
      schemeCss("dark", {
        dark: { pyOperationSign: { foreground: "#111111" }, pyClassDefinition: { foreground: "#222222" } },
      }),
    );
    for (const token of ["parentheses", "brackets", "braces"])
      expect(shared).toContain(`--syn-python-${token}: var(--syn-punct) !important`);
    for (const token of ["type-parameter", "annotation"])
      expect(shared).toContain(`--syn-python-${token}: var(--syn-type) !important`);
    // Only fallbacks the scheme declares: dark's f-string braces have a colour of their own, light's follow strings.
    const string = { pyString: { foreground: "#333333" } };
    expect(block(schemeCss("dark", { dark: string }))).not.toContain("--syn-python-fstring");
    expect(block(schemeCss("light", { light: string }))).toContain(
      "--syn-python-fstring: var(--syn-string) !important",
    );
    // Language Defaults overrides stay on :root, where the fallbacks already see them.
    expect(schemeCss("dark", { dark: { functionCall: { foreground: "#d56075" } } })).not.toContain(
      'data-language="Python"',
    );
  });

  it("applies an imported scheme's Python Function call to method calls", () => {
    const customs = {
      "custom-pycharm": {
        name: "PyCharm",
        parent: "dark" as const,
        attributes: { pyFunctionCall: { foreground: "#d56075" } },
      },
    };
    const css = schemeCss("custom-pycharm", undefined, undefined, customs);
    expect(css.slice(css.indexOf('.cm-editor[data-language="Python"]'))).toContain(
      "--syn-python-method-call: var(--syn-function-call) !important",
    );
    expect(resolvedAttribute("custom-pycharm", "pyMethodCall", customs).foreground).toBe("#d56075");
    expect(resolvedAttribute("dark", "pyMethodCall").foreground).toBe(
      resolvedAttribute("dark", "pyFunctionCall").foreground,
    );
  });

  it("lets derived tokens follow the overrides of a scheme that isn't the theme's own", () => {
    const root = (css: string) => css.slice(0, css.indexOf("}"));
    const customs = {
      "custom-pycharm": {
        name: "PyCharm",
        parent: "dark" as const,
        attributes: { functionCall: { foreground: "#6dacff" }, identifier: { foreground: "#112233" } },
      },
    };
    const imported = root(schemeCss("custom-pycharm", undefined, undefined, customs));
    expect(imported).toContain("--syn-function-call: #6dacff !important");
    expect(imported).toContain("--syn-python-method-call: #6dacff !important");
    expect(imported).toContain(`--syn-php-function-call: ${schemeTokens("dark").get("--syn-function")} !important`);
    // Through a chain of fallbacks: Python globals follow globals, which follow local variables.
    expect(imported).toContain("--syn-global: #112233 !important");
    expect(imported).toContain("--syn-python-global-variable: #112233 !important");
    expect(resolvedAttribute("custom-pycharm", "pyMethodCall", customs).foreground).toBe("#6dacff");
    expect(resolvedAttribute("custom-pycharm", "functionCall", customs).foreground).toBe("#6dacff");

    // A derived token with a colour of its own keeps it, whether the scheme or the user sets it,
    // and the tokens derived from it follow that colour.
    const own = { ...customs["custom-pycharm"].attributes, globalVariable: { foreground: "#abcdef" } };
    const withOwn = { "custom-pycharm": { ...customs["custom-pycharm"], attributes: own } };
    const scheme = root(schemeCss("custom-pycharm", undefined, undefined, withOwn));
    expect(scheme).toContain("--syn-global: #abcdef !important");
    expect(scheme).toContain("--syn-python-global-variable: #abcdef !important");
    expect(resolvedAttribute("custom-pycharm", "globalVariable", withOwn).foreground).toBe("#abcdef");
    expect(resolvedAttribute("custom-pycharm", "pyGlobalVariable", withOwn).foreground).toBe("#abcdef");
    const user = { "custom-pycharm": { globalVariable: { foreground: "#fedcba" } } };
    const userOwn = root(schemeCss("custom-pycharm", user, undefined, customs));
    expect(userOwn).toContain("--syn-global: #fedcba !important");
    expect(userOwn).toContain("--syn-python-global-variable: #fedcba !important");

    // The user's Language Defaults overrides under an explicitly chosen built-in scheme.
    const light = root(schemeCss("light", { light: { functionCall: { foreground: "#d56075" } } }));
    expect(light).toContain("--syn-python-method-call: #d56075 !important");
    expect(light.match(/--syn-function-call:/g)).toHaveLength(1);

    // The theme's own scheme writes no tokens: tokens.css derives them on :root itself.
    expect(schemeCss("dark", { dark: { functionCall: { foreground: "#d56075" } } })).not.toContain(
      "--syn-python-method-call",
    );
  });

  it("resolves scheme attribute state and editor defaults", () => {
    expect(resolvedAttribute("light", "lineComment")).toMatchObject({
      foreground: "#8c8c8c",
      italic: true,
    });
    expect(resolvedAttribute("dark", "lineComment")).toMatchObject({
      foreground: "#7a7e85",
      italic: false,
    });
    expect(resolvedAttribute("dark", "mdHeading")).toMatchObject({ bold: true });

    const customs = {
      "custom-test": {
        name: "Test",
        parent: "dark" as const,
        attributes: {
          todo: { foreground: "#139839", background: "#101010", bold: true, italic: false, effect: "wave" as const },
        },
      },
    };
    expect(resolvedAttribute("custom-test", "todo", customs)).toMatchObject({
      foreground: "#139839",
      background: "#101010",
      bold: true,
      italic: false,
      effect: "wave",
    });
  });

  it.each(["csharp", "rust"])("respects the accessible palette and followed theme in %s", (language) => {
    const keyword = `${language}.keyword`;
    const theme = { "--syn-keyword": "#111abc" };
    expect(resolvedAttribute("dark", keyword, {}, false, theme).foreground).toBe("#111abc");
    for (const id of ["light", "dark", "dark-hc", "solarized-light", "solarized-dark"] as const) {
      expect(resolvedAttribute(id, keyword, {}, true).foreground).toBe(
        schemeTokens(id, undefined, true).get("--syn-keyword"),
      );
    }
    const root = document.createElement("div");
    root.dataset.theme = "light";
    root.dataset.redGreen = "";
    expect(schemeCss("dark", undefined, root)).not.toContain("data-language=");
    const edits = { dark: { [keyword]: { foreground: "#223344" } } };
    expect(schemeCss("dark", edits, root)).toContain("--syn-keyword: #223344 !important");
  });

  it("resolves a followed plugin theme's tokens under the user's overrides", () => {
    // A plugin theme with italic comments: the attribute shows italic, so clearing it saves an override.
    const theme = { "--syn-comment": "#5c6370", "--syn-comment-style": "italic", "--syn-doc-comment": "#98c379" };
    expect(resolvedAttribute("dark", "lineComment", {}, false, theme)).toMatchObject({
      foreground: "#5c6370",
      italic: true,
    });
    expect(resolvedAttribute("dark", "go.lineComment", {}, false, theme)).toMatchObject({ italic: true });
    expect(resolvedAttribute("dark", "docComment", {}, false, theme).foreground).toBe("#98c379");
    const tokens = resolvedSchemeTokens("dark", {}, false, { lineComment: { italic: false } }, theme);
    expect(tokens.get("--syn-comment")).toBe("#5c6370");
    expect(tokens.get("--syn-comment-style")).toBe("normal");
    expect(tokens.get("--syn-comment-italic")).toBe("normal");
  });

  it("resolves package references from the editor foreground and emits their overrides", () => {
    for (const theme of ["light", "dark", "dark-hc"] as const) {
      expect(resolvedAttribute(theme, "packageReference").foreground).toBe(schemeTokens(theme).get("--fg-editor"));
    }
    const css = schemeCss("dark", { dark: { packageReference: { foreground: "#446688", italic: true } } });
    expect(css).toContain("--syn-namespace: #446688 !important");
    expect(css).toContain("--syn-namespace-italic: italic !important");
  });

  it("emits scheme and override declarations", () => {
    const root = document.documentElement;
    root.dataset.theme = "light";
    expect(schemeCss("theme-default", undefined, root)).toBe(languageDefaultsCss("light"));
    const dark = schemeCss("dark", undefined, root);
    expect(dark).toContain("--syn-keyword: #cf8e6d !important");
    const over = schemeCss("theme-default", { light: { keyword: { foreground: "#ff0000", bold: true } } }, root);
    expect(over).toContain("--syn-keyword: #ff0000 !important");
    // Explicit Bold / regular follow Typography Settings' bold / main weight.
    expect(over).toContain("--syn-keyword-bold: var(--fw-code-bold, 700) !important");
    const regular = schemeCss("theme-default", { light: { keyword: { bold: false } } }, root);
    expect(regular).toContain("--syn-keyword-bold: var(--fw-code, 400) !important");
    const cleared = schemeCss("theme-default", { light: { keyword: { background: CLEAR_COLOR } } }, root);
    expect(cleared).toContain("--syn-keyword-bg: transparent !important");
    // An unticked Foreground falls back to the default text colour instead of hiding the text.
    const noForeground = schemeCss("theme-default", { light: { predefined: { foreground: CLEAR_COLOR } } }, root);
    expect(noForeground).toContain("--syn-builtin: var(--fg-editor) !important");
    const upright = schemeCss("theme-default", { light: { staticSymbol: { italic: false } } }, root);
    expect(upright).toContain("--syn-static-italic: normal !important");
    const pythonItalic = schemeCss("theme-default", { light: { pyStaticSymbol: { italic: true } } }, root);
    expect(pythonItalic).toContain("--syn-python-static-italic: italic !important");
  });

  it("mirrors Console Colors ANSI overrides to the terminal palette (#2698)", () => {
    expect(ATTRIBUTES.filter((a) => a.path[0] === "Console Colors")).toHaveLength(17);
    const root = document.documentElement;
    root.dataset.theme = "light";
    const css = schemeCss(
      "theme-default",
      {
        light: {
          ansiRed: { foreground: "#aa0000" },
          consoleBackground: { background: "#101010" },
        },
      },
      root,
    );
    expect(css).toContain("--ansi-red: #aa0000 !important");
    expect(css).toContain("--terminal-ansi-red: #aa0000 !important");
    expect(css).toContain("--bg-console: #101010 !important");
  });

  it("leaves selected text in syntax colours until a selection foreground is set (#2446)", () => {
    expect(ATTRIBUTES.find((a) => a.id === "selectionForeground")).toMatchObject({
      name: "Selection foreground",
      path: ["General", "Editor"],
      fg: "--fg-editor-selection",
    });
    // The `inherit` default is not a colour: the settings page shows no foreground.
    expect(resolvedAttribute("light", "selectionForeground")).toEqual({});
    expect(resolvedAttribute("dark", "selectionForeground")).toEqual({});
    const customs = {
      "custom-sel": {
        name: "Sel",
        parent: "dark" as const,
        attributes: { selectionForeground: { foreground: "#112233" } },
      },
    };
    expect(resolvedAttribute("custom-sel", "selectionForeground", customs)).toMatchObject({
      foreground: "#112233",
    });
    expect(schemeCss("dark", { dark: { selectionForeground: { foreground: "#112233" } } })).toContain(
      "--fg-editor-selection: #112233 !important",
    );
  });

  it.each([
    ["identifierUnderCaret", "--fg-identifier-under-caret"],
    ["identifierUnderCaretWrite", "--fg-identifier-under-caret-write"],
  ])("lets %s set a foreground over the syntax colours (#4109)", (id, token) => {
    expect(ATTRIBUTES.find((a) => a.id === id)?.fg).toBe(token);
    // The `inherit` default is no colour: every built-in scheme keeps the syntax colours.
    for (const scheme of SCHEMES) expect(resolvedAttribute(scheme.id, id).foreground).toBeUndefined();
    expect(schemeCss("dark", { dark: { [id]: { foreground: "#112233" } } })).toContain(`${token}: #112233 !important`);
    // Unticked, the syntax colours show again rather than one flat default text colour.
    expect(schemeCss("dark", { dark: { [id]: { foreground: CLEAR_COLOR } } })).toContain(
      `${token}: inherit !important`,
    );
  });

  // #3851: the editor showed the red-green colours while Color Scheme showed the plain ones.
  it("resolves the red-green variant of the bundled schemes only", () => {
    const rg = (id: Parameters<typeof schemeTokens>[0], name: string) => schemeTokens(id, undefined, true).get(name);
    // The reporter's screenshot: keyword, string, function, number, constant.
    expect(
      ["--syn-keyword", "--syn-string", "--syn-function", "--syn-number", "--syn-constant"].map((n) => rg("dark", n)),
    ).toEqual(["#597cc2", "#94907f", "#d9af6c", "#66a6ff", "#828eba"]);
    expect(rg("light", "--syn-keyword")).toBe("#00428c");
    for (const id of ["dark-hc", "solarized-dark"] as const)
      expect(rg(id, "--syn-keyword")).toBe(schemeTokens(id).get("--syn-keyword"));
    // VCS colours follow the setting in every scheme.
    expect(rg("dark-hc", "--gutter-added")).not.toBe(schemeTokens("dark-hc").get("--gutter-added"));
    expect(schemeTokens("dark").get("--syn-keyword")).toBe("#cf8e6d");
    expect(resolvedAttribute("dark", "keyword", {}, true).foreground).toBe("#597cc2");
    const customs = { "custom-rg": { name: "Mine", parent: "dark" as const, attributes: {} } };
    expect(resolvedAttribute("custom-rg", "keyword", customs, true).foreground).toBe("#cf8e6d");
  });

  it("matches red-green selectors on one reused document", () => {
    const create = vi.spyOn(document.implementation, "createHTMLDocument");
    const fixed = new Map([["--probe", "#000000"]]);
    try {
      for (const id of ["dark", "light", "dark"] as const) {
        expect(schemeTokens(id, undefined, true, fixed).get("--syn-keyword")).toBe(
          id === "light" ? "#00428c" : "#597cc2",
        );
      }
      expect(create.mock.calls.length).toBeLessThanOrEqual(1);
      const calls = create.mock.calls.length;
      expect(schemeTokens("dark", undefined, true, fixed).get("--syn-keyword")).toBe("#597cc2");
      expect(schemeTokens("light", undefined, true, fixed).get("--syn-keyword")).toBe("#00428c");
      expect(create).toHaveBeenCalledTimes(calls);
    } finally {
      create.mockRestore();
    }
  });

  it("gives an explicit bundled scheme its red-green variant", () => {
    const root = document.documentElement;
    root.dataset.theme = "light";
    root.dataset.redGreen = "";
    try {
      expect(schemeCss("dark", undefined, root)).toContain("--syn-keyword: #597cc2 !important");
      delete root.dataset.redGreen;
      expect(schemeCss("dark", undefined, root)).toContain("--syn-keyword: #cf8e6d !important");
    } finally {
      delete root.dataset.redGreen;
    }
  });

  it("applies an explicit scheme over a plugin theme of the same base", () => {
    const root = document.documentElement;
    root.dataset.theme = "dark";
    root.dataset.pluginTheme = "theme-one/one-dark";
    try {
      // "Theme default" keeps the plugin theme's own editor colours.
      expect(schemeCss("theme-default", undefined, root)).toBe("");
      expect(schemeCss("dark", undefined, root)).toContain("--syn-keyword: #cf8e6d !important");
      delete root.dataset.pluginTheme;
      expect(schemeCss("dark", undefined, root)).toBe(languageDefaultsCss("dark"));
    } finally {
      delete root.dataset.pluginTheme;
    }
  });

  it("keeps an imported scheme's own language colours over a plugin theme, without the built-in defaults", () => {
    const root = document.createElement("div");
    root.dataset.theme = "dark";
    root.dataset.pluginTheme = "theme-one/one-dark";
    const customs = {
      "custom-rider": {
        name: "Rider Islands Dark",
        parent: "dark" as const,
        attributes: { "csharp.number": { foreground: "#aabbcc" } },
      },
    };
    // The plugin theme's own colours: neither the built-in defaults nor anything else.
    expect(schemeCss("theme-default", undefined, root, customs)).toBe("");
    // The user's language overrides still apply over the plugin theme.
    expect(schemeCss("theme-default", { dark: { "rust.keyword": { foreground: "#123456" } } }, root, customs)).toBe(
      '.cm-editor[data-language="Rust"], .cm-editor [data-language="Rust"] {\n  --syn-keyword: #123456 !important;\n}\n',
    );
    // A chosen imported scheme replaces the plugin theme: its own C# colours over Rider's, by its parent.
    const css = schemeCss("custom-rider", undefined, root, customs);
    const csharp = css.slice(css.indexOf('.cm-editor[data-language="C#"]')).split("}")[0];
    expect(csharp).toContain("--syn-number: #aabbcc !important");
    expect(csharp).toContain("--syn-csharp-struct: #e1bfff !important");
  });

  it("re-applies the scheme when a plugin theme of the same base is selected", async () => {
    const root = document.documentElement;
    root.dataset.theme = "dark";
    const previous = useProject.getState().settings;
    useProject.setState({ settings: { editor: { colorScheme: "dark" } } as unknown as Settings });
    const dispose = installColorScheme();
    const sheet = () => document.getElementById("openidea-editor-color-scheme")?.textContent ?? "";
    try {
      expect(sheet()).toBe(languageDefaultsCss("dark"));
      root.dataset.pluginTheme = "theme-one/one-dark";
      await Promise.resolve();
      expect(sheet()).toContain("--syn-keyword: #cf8e6d !important");
    } finally {
      dispose();
      delete root.dataset.pluginTheme;
      useProject.setState({ settings: previous });
    }
  });

  it("switches a chosen scheme of the other kind back to the theme's own when the theme turns light or dark", async () => {
    expect(schemeAfterThemeChange("solarized-dark", "light")).toBe("theme-default");
    expect(schemeAfterThemeChange("solarized-light", "light")).toBeNull();
    expect(schemeAfterThemeChange("theme-default", "light")).toBeNull();
    const customs = { "custom-night": { name: "Night", parent: "dark" as const, attributes: {} } };
    expect(schemeAfterThemeChange("custom-night", "light", customs)).toBe("theme-default");
    expect(schemeAfterThemeChange("custom-night", "dark", customs)).toBeNull();

    const root = document.documentElement;
    root.dataset.theme = "dark";
    const previous = useProject.getState().settings;
    const scheme = () => useProject.getState().settings?.editor?.colorScheme;
    useProject.setState({ settings: { editor: { colorScheme: "solarized-dark" } } as unknown as Settings });
    const dispose = installColorScheme();
    try {
      root.dataset.theme = "light";
      await Promise.resolve();
      expect(scheme()).toBe("theme-default");
      // A dark scheme chosen under the light theme stays until the theme changes again.
      useProject.setState({ settings: { editor: { colorScheme: "dark" } } as unknown as Settings });
      root.dataset.colorTheme = "solarized-light";
      await Promise.resolve();
      expect(scheme()).toBe("dark");
      root.dataset.theme = "dark";
      await Promise.resolve();
      expect(scheme()).toBe("dark");
      // A scheme chosen in the same change as the theme (one Apply) goes with it.
      await new Promise((r) => setTimeout(r));
      useProject.setState({ settings: { editor: { colorScheme: "solarized-dark" } } as unknown as Settings });
      root.dataset.theme = "light";
      await Promise.resolve();
      expect(scheme()).toBe("solarized-dark");
      // A later theme change on its own still switches it back.
      await new Promise((r) => setTimeout(r));
      root.dataset.theme = "dark";
      await Promise.resolve();
      root.dataset.theme = "light";
      await Promise.resolve();
      expect(scheme()).toBe("theme-default");
    } finally {
      dispose();
      delete root.dataset.colorTheme;
      useProject.setState({ settings: previous });
    }
  });

  it("keeps editor weights out of the schemes", () => {
    for (const id of ["light", "dark", "dark-hc"] as const) {
      expect(schemeTokens(id).has("--fw-code")).toBe(false);
      expect(schemeTokens(id).has("--syn-keyword-bold")).toBe(false);
    }
    // Dark schemes bold matched braces with the configured bold weight, even under the light theme.
    expect(schemeTokens("dark").get("--matched-brace-weight")).toBe("var(--fw-code-bold)");
    expect(schemeTokens("light").get("--matched-brace-weight")).toBe("inherit");
    const root = document.documentElement;
    root.dataset.theme = "light";
    expect(schemeCss("dark", undefined, root)).toContain("--matched-brace-weight: var(--fw-code-bold) !important");
  });

  it("sets the configured weights on the root and follows settings changes", () => {
    const root = document.documentElement;
    useProject.setState({ settings: { editor: { fontWeight: 300, boldFontWeight: 800 } } as unknown as Settings });
    const dispose = installColorScheme();
    expect([root.style.getPropertyValue("--fw-code"), root.style.getPropertyValue("--fw-code-bold")]).toEqual([
      "300",
      "800",
    ]);
    useProject.setState({ settings: { editor: {} } as unknown as Settings });
    expect([root.style.getPropertyValue("--fw-code"), root.style.getPropertyValue("--fw-code-bold")]).toEqual([
      "400",
      "700",
    ]);
    dispose();
    expect(root.style.getPropertyValue("--fw-code")).toBe("");
  });

  it("sets whole-pixel letter spacing on the root when enabled and removes it when disabled", () => {
    const root = document.documentElement;
    const previous = useProject.getState().settings;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () =>
        ({
          font: "",
          measureText: (text: string) => ({ width: text.length * 7.6171875 }),
        }) as unknown as CanvasRenderingContext2D,
    );
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1.25 });
    let dispose: (() => void) | null = null;
    try {
      useProject.setState({
        settings: { editor: { fontSize: 13, wholePixelWidth: true } } as unknown as Settings,
      });
      dispose = installColorScheme();
      expect(root.style.getPropertyValue("--openidea-editor-letter-spacing")).toBe(
        "calc(round(down, 1ch + 0.01px, 1px / 1.25) - 1ch)",
      );

      useProject.setState({
        settings: { editor: { fontSize: 13, wholePixelWidth: false } } as unknown as Settings,
      });
      expect(root.style.getPropertyValue("--openidea-editor-letter-spacing")).toBe("0px");
      expect(validateEditorExtras({ wholePixelWidth: "yes" }).wholePixelWidth).toBe(false);
    } finally {
      dispose?.();
      vi.restoreAllMocks();
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1 });
      useProject.setState({ settings: previous });
    }
  });

  it("validates Typography Settings weights", () => {
    const d = validateEditorExtras({});
    expect([d.fontWeight, d.boldFontWeight]).toEqual([400, 700]);
    const v = validateEditorExtras({ fontWeight: 349, boldFontWeight: 1200 });
    expect([v.fontWeight, v.boldFontWeight]).toEqual([350, 900]);
    expect(validateEditorExtras({ fontWeight: "bold" }).fontWeight).toBe(400);
    expect(fontWeightVars(500, undefined)).toEqual({ "--fw-code": "500", "--fw-code-bold": "700" });
    expect(fontWeightVars(450, 650)).toEqual({ "--fw-code": "450", "--fw-code-bold": "650" });
  });

  it("coerces editor settings to their defaults' shape", () => {
    const v = validateEditorExtras({
      tabs: { tabLimit: "x", placement: "none" },
      codeStyle: { languages: { go: { useTab: true } } },
    });
    expect(v.tabs.tabLimit).toBe(30);
    expect(v.tabs.placement).toBe("none");
    expect(v.codeStyle.languages.go).toEqual({ useTab: true });
    expect(v.general.softWrapFiles).toContain("*.md");
  });

  it("styles Errors and Warnings attributes beyond colour", () => {
    const decls = overrideDeclarations({
      error: { bold: true, italic: true, effect: "strikeout", effectColor: "#ff0000" },
      unused: { italic: true },
    });
    const map = new Map(decls);
    expect(map.get("--wave-error-bold")).toBe("var(--fw-code-bold, 700)");
    expect(map.get("--wave-error-italic")).toBe("italic");
    expect(map.get("--wave-error-effect")).toBe("line-through #ff0000");
    expect(map.get("--editor-error-decoration")).toBe("line-through #ff0000");
    expect(map.get("--wave-error")).toBe("#ff0000");
    expect(map.get("--fg-unused-italic")).toBe("italic");
    const none = new Map(overrideDeclarations({ warning: { effect: "none" }, deprecated: { effect: "underline" } }));
    expect(none.get("--editor-warning-decoration")).toBe("none");
    expect(none.get("--fg-deprecated-effect")).toBe("underline var(--fg-deprecated)");
  });

  it("gives bold effects their weight in a separate thickness variable", () => {
    const map = new Map(
      overrideDeclarations({
        keyword: { effect: "boldUnderline", effectColor: "#aa1122" },
        error: { effect: "boldDotted" },
        deprecated: { effect: "boldUnderline" },
        number: { effect: "underline" },
      }),
    );
    expect(map.get("--syn-keyword-effect")).toBe("underline #aa1122");
    expect(map.get("--syn-keyword-effect-thickness")).toBe("2px");
    expect(map.get("--editor-error-decoration")).toBe("underline dotted var(--wave-error)");
    expect(map.get("--editor-error-decoration-thickness")).toBe("2px");
    expect(map.get("--fg-deprecated-effect")).toBe("underline var(--fg-deprecated)");
    expect(map.get("--fg-deprecated-effect-thickness")).toBe("2px");
    expect(map.get("--syn-number-effect-thickness")).toBe("auto");
  });

  it("reads a bold effect back from the attribute an inheriting token shows it from", () => {
    for (const effect of ["boldUnderline", "boldDotted", "underline"] as const) {
      const customs = {
        "custom-bold": {
          name: "Bold",
          parent: "light" as const,
          attributes: { functionCall: { effect, effectColor: "#aa1122" } },
        },
      };
      expect(resolvedAttribute("custom-bold", "kotlin.extensionCall", customs).effect).toBe(effect);
    }
  });

  it("resets a custom scheme's bold effect when an override picks a plain one", () => {
    const customs = {
      "custom-bold": {
        name: "Bold",
        parent: "light" as const,
        attributes: { keyword: { effect: "boldUnderline" as const, effectColor: "#aa1122" } },
      },
    };
    expect(customSchemes(customs)["custom-bold"]?.attributes.keyword?.effect).toBe("boldUnderline");
    const css = schemeCss("custom-bold", { "custom-bold": { keyword: { effect: "underline" } } }, null, customs);
    expect(css).toContain("--syn-keyword-effect-thickness: auto !important;");
    expect(css).not.toContain("--syn-keyword-effect-thickness: 2px");
  });

  it("turns off or restyles Java's reassigned local / parameter underline in Java editors only", () => {
    const overrides = {
      "java.reassignedLocal": { effect: "none" as const },
      "java.reassignedParameter": { effect: "wave" as const, effectColor: "#aa1122", bold: true },
    };
    const java = new Map(overrideDeclarations(overrides, "Java"));
    expect(java.get("--syn-java-reassigned-local-effect")).toBe("none");
    expect(java.get("--syn-java-reassigned-parameter-effect")).toBe("underline wavy #aa1122");
    expect(java.get("--syn-java-reassigned-parameter-bold")).toBe("var(--fw-code-bold, 700)");
    expect(overrideDeclarations(overrides)).toEqual([]);
  });

  it("keeps the font style of Errors and Warnings in custom schemes", () => {
    const customs = {
      "custom-x": {
        name: "X",
        parent: "dark" as const,
        attributes: { error: { bold: true }, deprecated: { effect: "underline" as const } },
      },
    };
    const css = schemeCss("custom-x", undefined, null, customs);
    expect(css).toContain("--wave-error-bold: var(--fw-code-bold, 700)");
    expect(css).toContain("--fg-deprecated-effect: underline var(--fg-deprecated)");
  });

  it("lists typo and deprecated symbol under Errors and Warnings", () => {
    const ids = ATTRIBUTES.filter((a) => a.path.join("/") === "General/Errors and Warnings").map((a) => a.id);
    expect(ids).toEqual(["error", "warning", "weakWarning", "typo", "unused", "deprecated", "invalid"]);
    expect(resolvedAttribute("dark", "typo")).toMatchObject({ effect: "wave" });
    expect(resolvedAttribute("dark", "deprecated")).toMatchObject({ effect: "strikeout", effectColor: "#8c8f95" });
    expect(resolvedAttribute("dark", "deprecated").foreground).toBeUndefined();
    expect(resolvedAttribute("dark", "error")).toMatchObject({ effect: "wave", bold: false, italic: false });
  });
});

describe("theme plugin schemes", () => {
  beforeAll(() => _setSchemeSource(readFileSync("src/styles/tokens.css", "utf8")));
  const ref = pluginSchemeRef("mi.ayu", "ayu-dark");
  const scheme = {
    id: ref,
    label: "Ayu Dark",
    kind: "dark" as const,
    origin: "Ayu",
    tokens: { "--syn-keyword": "#ff8f40", "--bg-island": "#10141c", "--bg-app": "#0d1017" },
  };
  afterEach(() => useContributedSchemes.setState({ schemes: [] }));

  it("offers a theme's editor colours, not its interface colours", () => {
    expect(isEditorPalette({ "--syn-keyword": "#fff" })).toBe(true);
    expect(isEditorPalette({ "--bg-app": "#fff" })).toBe(false);
    addContributedScheme(scheme);
    expect(contributedScheme(ref)?.kind).toBe("dark");
    expect(listSchemes({})).toContainEqual(expect.objectContaining({ id: ref, name: "Ayu Dark", pluginId: "mi.ayu" }));
    useContributedSchemes.setState({ schemes: [] });
    expect(contributedScheme(ref)).toBeUndefined();
    expect(listSchemes({}).some((s) => s.id === ref)).toBe(false);
  });

  it("paints the editor under another theme, keeping the interface theme", () => {
    const root = document.documentElement;
    root.dataset.theme = "light";
    addContributedScheme(scheme);
    try {
      expect(effectiveScheme(ref, root)).toBe(ref);
      expect(schemeKind(ref)).toBe("dark");
      const css = schemeCss(ref, undefined, root);
      expect(css).toContain("--syn-keyword: #ff8f40 !important");
      // The theme's island gives the editor background, as when the theme itself is selected.
      expect(css).toContain("--bg-editor: #10141c !important");
      expect(css).not.toContain("--bg-app");
      // Overrides still layer over the scheme's own colours.
      expect(schemeCss(ref, { [ref]: { keyword: { foreground: "#112233" } } }, root)).toContain(
        "--syn-keyword: #112233 !important",
      );
      expect(resolvedAttribute(ref, "keyword").foreground).toBe("#ff8f40");
      expect(exportIcls(ref, {})).toContain("ff8f40");
    } finally {
      delete root.dataset.theme;
    }
  });

  it("falls back to the theme's scheme while the plugin is off", () => {
    const root = document.documentElement;
    root.dataset.theme = "light";
    try {
      expect(effectiveScheme(ref, root)).toBe("light");
      expect(schemeKind(ref)).toBeNull();
      expect(schemeCss(ref, undefined, root)).toBe(languageDefaultsCss("light"));
      addContributedScheme(scheme);
      // Like any explicit scheme: kept under the same kind, given up when the theme's kind changes.
      expect(schemeAfterThemeChange(ref, "dark")).toBeNull();
      expect(schemeAfterThemeChange(ref, "light")).toBe("theme-default");
    } finally {
      delete root.dataset.theme;
    }
  });
});
