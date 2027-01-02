"use strict";
// Regression harness for `vue-module-resolution.js` (issue #9021): an extension-less
// import that names a directory (`import X from "@/components/DetailLayout"`, backed by
// `src/components/DetailLayout/index.vue`) must resolve to that directory's `index.vue`,
// like Vite/webpack resolve it. Run it from a checkout that has TypeScript installed:
//
//   node crates/ide-sdk/src/vue_module_resolution.test.cjs
//
// TypeScript is looked up in the nearest `node_modules/typescript/lib` upwards from this
// file, or in `OPENIDEA_TYPESCRIPT_LIB`. Prints PASS and exits 0 when every fixture
// resolves; SKIP (exit 0) without TypeScript; anything else fails.

const fs = require("node:fs");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");

function typescriptLib() {
  if (process.env.OPENIDEA_TYPESCRIPT_LIB) {
    return process.env.OPENIDEA_TYPESCRIPT_LIB;
  }
  let dir = __dirname;
  for (let up = 0; up < 8 && dir !== path.dirname(dir); up++) {
    const lib = path.join(dir, "node_modules", "typescript", "lib");
    if (fs.existsSync(path.join(lib, "typescript.js"))) {
      return lib;
    }
    dir = path.dirname(dir);
  }
  return undefined;
}

const lib = typescriptLib();
if (!lib) {
  console.log("SKIP: no node_modules/typescript above the plugin");
  process.exit(0);
}
const ts = require(path.join(lib, "typescript.js"));
// The repo's `package.json` is `"type": "module"`, but tsserver loads the plugin as
// CommonJS (it ships under the data dir, outside any package). Compile it as CJS.
const { Module } = require("node:module");
const pluginFile = path.join(__dirname, "vue-module-resolution.js");
const pluginModule = new Module(pluginFile);
pluginModule.filename = pluginFile;
pluginModule.paths = Module._nodeModulePaths(path.dirname(pluginFile));
pluginModule._compile(fs.readFileSync(pluginFile, "utf8"), pluginFile);
const plugin = pluginModule.exports;

// A Vue project like the reporter's: `paths` maps `@/*` to `<root>/src/*` (what
// `path_aliases.rs` writes for a Vite `@` alias), a directory component behind the
// alias, a plain `.vue` file component, and a directory that has both.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "openidea-issue-9021-"));
const writeVue = (name, body) => {
  const file = path.join(root, "src", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
};
const indexVue = writeVue(
  "components/DetailLayout/index.vue",
  '<script setup lang="ts">defineExpose({ layout: true });</script>\n',
);
const buttonVue = writeVue("components/Button.vue", "<script setup>defineExpose({ button: true });</script>\n");
const mixedFileVue = writeVue("components/Mixed.vue", "<script setup>defineExpose({ file: true });</script>\n");
const mixedIndexVue = writeVue(
  "components/Mixed/index.vue",
  '<script setup lang="ts">defineExpose({ index: true });</script>\n',
);
const importer = writeVue(
  "App.vue",
  '<script setup lang="ts">import DetailLayout from "@/components/DetailLayout";</script>\n',
);
// A parsed SourceFile for the importer, like tsserver passes as `containingSourceFile`.
const importerSourceFile = ts.createSourceFile(
  importer,
  fs.readFileSync(importer, "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS,
);

// The host tsserver would provide: its native resolution (no `.vue` probing) plus the
// `resolveModuleNameLiterals` hook the plugin decorates.
const sysHost = {
  fileExists: (fileName) => ts.sys.fileExists(fileName),
  readFile: (fileName) => ts.sys.readFile(fileName),
  directoryExists: (fileName) => ts.sys.directoryExists(fileName),
  realpath: (fileName) => ts.sys.realpath?.(fileName),
  getDirectories: (fileName) => ts.sys.getDirectories(fileName),
  getCurrentDirectory: () => root,
  useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
};
const host = {
  ...sysHost,
  resolveModuleNameLiterals(moduleLiterals, containingFile, redirectedReference, options) {
    return moduleLiterals.map((literal) => {
      const result = ts.resolveModuleName(
        literal.text,
        containingFile,
        options,
        sysHost,
        undefined,
        redirectedReference,
        undefined,
      );
      return { resolvedModule: result.resolvedModule };
    });
  },
};

// Load the plugin the way tsserver does: require the factory, call `create`.
plugin({ typescript: ts }).create({
  languageService: {},
  languageServiceHost: host,
});

const options = {
  paths: { "@/*": [`${root.split(path.sep).join("/")}/src/*`] },
};
// Module literals are real StringLiteral AST nodes in tsserver (`getModeForUsageLocation`
// walks their parents); build one per specifier.
const literal = (specifier) => {
  const sf = ts.createSourceFile(
    "m.ts",
    `import x from "${specifier}";`,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  return sf.statements[0].moduleSpecifier;
};
const resolve = (specifier) => {
  const [result] = host.resolveModuleNameLiterals(
    [literal(specifier)],
    importer,
    undefined,
    options,
    importerSourceFile,
  );
  return result.resolvedModule;
};

let failures = 0;
const expect = (name, specifier, expected) => {
  const resolved = resolve(specifier);
  const got = resolved?.resolvedFileName;
  if (got !== expected) {
    failures++;
    console.error(`FAIL ${name}: resolved ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
  } else {
    console.log(`ok   ${name}`);
  }
  return resolved;
};

const slash = (file) => file.split(path.sep).join("/");
// Bundler order: the file wins over the directory index.
const mixed = expect("file wins over directory index", "@/components/Mixed", slash(mixedFileVue));
expect("plain .vue file", "@/components/Button", slash(buttonVue));
expect("alias to a directory index (issue repro)", "@/components/DetailLayout", slash(indexVue));
expect("relative path to a directory index", "./components/DetailLayout", slash(indexVue));
expect("trailing slash to a directory index", "@/components/DetailLayout/", slash(indexVue));
const detail = resolve("@/components/DetailLayout");
if (detail && detail.extension !== ".ts") {
  failures++;
  console.error(`FAIL script extension: got ${JSON.stringify(detail.extension)}, expected ".ts" (lang="ts")`);
}

// Non-Vue assets, Vite queries, and virtual schemes must not trigger `.vue` probing, and
// per-projectVersion caching must serve repeated lookups and invalidate when the version bumps.
{
  let projectVersion = "1";
  let vueProbes = 0;
  let readCalls = 0;
  const trackedHost = {
    ...sysHost,
    getProjectVersion: () => projectVersion,
    fileExists(fileName) {
      if (fileName.endsWith(".vue")) {
        vueProbes++;
      }
      return sysHost.fileExists(fileName);
    },
    readFile(fileName) {
      if (fileName.endsWith(".vue")) {
        readCalls++;
      }
      return sysHost.readFile(fileName);
    },
    resolveModuleNameLiterals(moduleLiterals) {
      return moduleLiterals.map(() => ({ resolvedModule: undefined }));
    },
  };
  plugin({ typescript: ts }).create({
    languageService: {},
    languageServiceHost: trackedHost,
  });
  const resolveTracked = (specifier) =>
    trackedHost.resolveModuleNameLiterals([literal(specifier)], importer, undefined, options, importerSourceFile)[0]
      .resolvedModule;

  for (const skipped of ["./styles.scss", "./logo.svg", "./bg.png", "@/components/Button?raw", "virtual:uno.css"]) {
    assert.equal(resolveTracked(skipped), undefined, `skipped ${skipped}`);
  }
  assert.equal(vueProbes, 0, "non-Vue assets/queries/schemes should not probe .vue files");

  const first = resolveTracked("@/components/DetailLayout");
  assert.equal(first?.resolvedFileName, slash(indexVue));
  assert.equal(first?.extension, ".ts");
  assert.equal(readCalls, 1);

  // Repeated lookup in the same project version hits both module-resolution and script-ext caches.
  const probesAfterFirst = vueProbes;
  const second = resolveTracked("@/components/DetailLayout");
  assert.equal(second?.resolvedFileName, slash(indexVue));
  assert.equal(second?.extension, ".ts");
  assert.equal(vueProbes, probesAfterFirst, "cached resolution should not re-probe disk");
  assert.equal(readCalls, 1, "cached scriptExtension should not re-read .vue file");

  // Negative lookup turns positive once a new .vue file is created and projectVersion increments.
  assert.equal(resolveTracked("@/components/Late"), undefined);
  const lateVue = writeVue("components/Late.vue", "<script setup>defineExpose({ late: true });</script>\n");
  projectVersion = "2";
  const late = resolveTracked("@/components/Late");
  assert.equal(late?.resolvedFileName, slash(lateVue));
  assert.equal(late?.extension, ".js");
}

// The resolved package owns the declaration, including in a workspace with multiple Vue versions.
const declaration = [
  "  extend<Data, Methods, Computed, PropNames extends string = never>(options?: A): X;",
  "  extend<Data, Methods, Computed, Props>(options?: B): Y;",
  "  extend<Props>(definition: C): Z;",
].join("\n");
const original = ts.ScriptSnapshot.fromString(declaration);
const snapshots = { ...sysHost, getScriptSnapshot: () => original };
plugin({ typescript: ts }).create({
  languageService: {},
  languageServiceHost: snapshots,
});
for (const [name, version] of [
  ["vue", "2.6.10"],
  ["vue", "2.7.16"],
  ["vue", "3.5.0"],
  ["other", "2.6.10"],
]) {
  const dir = path.join(root, version, "node_modules", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version }));
  const snapshot = snapshots.getScriptSnapshot(path.join(dir, "types/vue.d.ts"));
  if (name === "vue" && version === "2.6.10") {
    assert.equal(
      snapshot.getText(0, snapshot.getLength()),
      [
        "  extend<Data = unknown, Methods = unknown, Computed = unknown, PropNames extends string = never>(options?: A): X;",
        "  extend<Data = unknown, Methods = unknown, Computed = unknown, Props = unknown>(options?: B): Y;",
        "  extend<Props>(definition: C): Z;",
      ].join("\n"),
    );
  } else {
    assert.equal(snapshot, original);
  }
  assert.equal(snapshots.getScriptSnapshot(path.join(dir, "types/options.d.ts")), original);
}

// TS 5 defaults to ES5 in a jsconfig. Vue's toRefs() then spreads `any` into
// setup()'s return value, so even unrelated handlers lose their definitions (#14658).
{
  const es5 = ts.getDefaultLibFilePath({ target: ts.ScriptTarget.ES5 });
  const latest = ts.getDefaultLibFilePath({ target: ts.ScriptTarget.Latest });
  const js = Object.freeze({ configFilePath: path.join(root, "jsconfig.json") });
  let defaultLib = es5;
  let files = [importer];
  const project = {
    getDefaultLibFileName: () => defaultLib,
    getScriptFileNames: () => files,
  };
  plugin({ typescript: ts }).create({ languageService: {}, languageServiceHost: project });
  assert.equal(project.getDefaultLibFileName(js), latest);
  assert.equal(project.getDefaultLibFileName({ ...js, target: ts.ScriptTarget.ES5 }), es5);
  assert.equal(project.getDefaultLibFileName({ ...js, lib: [] }), es5);
  assert.equal(project.getDefaultLibFileName({ configFilePath: path.join(root, "tsconfig.json") }), es5);
  assert.equal(project.getDefaultLibFileName({}), es5);
  defaultLib = ts.getDefaultLibFilePath({ target: ts.ScriptTarget.ES2020 });
  assert.equal(project.getDefaultLibFileName(js), defaultLib);
  defaultLib = es5;
  files = [path.join(root, "index.js")];
  assert.equal(project.getDefaultLibFileName(js), es5);
}
fs.rmSync(root, { recursive: true, force: true });
if (failures > 0 || mixed === undefined) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("PASS");
