import type { KnipConfig } from "knip";

const config: KnipConfig = {
  // Entries come from the Vite (index.html), Vitest, Playwright and package.json script plugins;
  // standalone browser fixtures are loaded by their own HTML pages.
  entry: ["e2e/*.fixture.{ts,tsx}", "perf/**/*.fixture.{ts,tsx}"],
  project: [
    "src/**/*.{ts,tsx,css}",
    "!src/editor/core/cm/angular/parser.terms.ts",
    "!src/editor/core/cm/jsp/parser.terms.ts",
    "!src/editor/core/cm/astro/parser.terms.ts",
    "!src/editor/core/cm/django/parser.terms.ts",
    "!src/editor/core/cm/freemarker/parser.terms.ts",
    "scripts/**/*.ts",
    "perf/**/*.ts",
    "evals/**/*.ts",
    "e2e/**/*.ts",
    "smoke/**/*.ts",
  ],
  // Plugins' web pages are projects of their own (own package.json, checked by plugins/build.sh and CI).
  ignore: ["plugins/**/web-src/**"],
  ignoreExportsUsedInFile: true,
  // System tools used by formatting and language smoke fixtures.
  ignoreBinaries: ["rustfmt", "rustup", "composer", "make", "svn", "svnadmin", "p4"],
  // Referenced from src/styles/fonts.css by @font-face url(), which the CSS compiler below
  // does not see.
  ignoreDependencies: ["@fontsource-variable/inter", "@fontsource-variable/jetbrains-mono"],
  compilers: {
    // Fonts come in through `@import` in global.css.
    css: (text: string) => [...text.matchAll(/(?<=@)import[^;]+/g)].join("\n"),
  },
};

export default config;
