// @vitest-environment node
// The tsserver plugin `crates/ide-sdk/src/vue-module-resolution.js` with the TypeScript the repo
// builds with: extension-less imports of `.vue` files resolve to the SFC.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";

type Plugin = (modules: { typescript: typeof ts }) => {
  create(info: { languageServiceHost: ts.LanguageServiceHost; languageService: object }): object;
};
// A CommonJS file tsserver `require`s; the repo's package is ESM, so evaluate it as tsserver would.
const pluginModule = { exports: null as unknown };
new Function(
  "module",
  readFileSync(new URL("../../../crates/ide-sdk/src/vue-module-resolution.js", import.meta.url), "utf8"),
)(pluginModule);
const plugin = pluginModule.exports as Plugin;

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function project(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "vue-resolution-"));
  dirs.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

/** Resolves `names` from `from` the way tsserver does once the plugin decorated its host. */
function resolve(root: string, from: string, names: string[]) {
  const options: ts.CompilerOptions = {
    allowJs: true,
    baseUrl: root,
    paths: { "@/*": ["src/*"] },
    moduleResolution: ts.ModuleResolutionKind.Node10,
  };
  const host = {
    getCurrentDirectory: () => root,
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    directoryExists: ts.sys.directoryExists,
    // tsserver's own answer: it never resolves an extension-less `.vue` import.
    resolveModuleNames: (moduleNames: string[]) => moduleNames.map(() => undefined),
  } as unknown as ts.LanguageServiceHost;
  plugin({ typescript: ts }).create({ languageServiceHost: host, languageService: {} });
  const results = host.resolveModuleNames!(names, join(root, from), undefined, undefined, options);
  return (results as (ts.ResolvedModuleFull | undefined)[]).map((r) =>
    r ? [r.resolvedFileName.slice(root.length + 1), r.extension] : null,
  );
}

describe("vue module resolution plugin", () => {
  it("resolves extension-less relative and `paths`-mapped imports of SFCs (#8593)", () => {
    const root = project({
      "src/App.vue": "<template><div /></template>\n<script>\nexport default {}\n</script>\n",
      "src/views/sts/ai-qa/ai-qa-entry.vue": '<script lang="ts">\nexport default {}\n</script>\n',
      "src/views/Button.vue": "<script>\nexport default {}\n</script>\n",
      "src/main.js": "",
    });
    expect(
      resolve(root, "src/main.js", ["@/views/sts/ai-qa/ai-qa-entry", "./views/Button", "@/views/Missing"]),
    ).toEqual([["src/views/sts/ai-qa/ai-qa-entry.vue", ".ts"], ["src/views/Button.vue", ".js"], null]);
  });
});
