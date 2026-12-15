"use strict";
// Real tsserver regression for Vue 2.6 Options API navigation (#10116).
// npm i --prefix "$OPENIDEA_TEST_NPM_TOOLS" vue@2.6.10 @vue/language-server@3.0.11 typescript@5.9.3
// node crates/ide-sdk/src/vue26_navigation.test.cjs
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

if (!process.env.OPENIDEA_TEST_NPM_TOOLS) {
  console.log("SKIP: set OPENIDEA_TEST_NPM_TOOLS to a Vue 2.6 tools directory");
  process.exit(0);
}
const tools = path.resolve(process.env.OPENIDEA_TEST_NPM_TOOLS, "node_modules");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openidea-vue26-")));
const companion = "openidea-vue-module-resolution";

function check(kind, checkJs) {
  const dir = path.join(root, kind + (checkJs ? "-checked" : ""));
  const file = path.join(dir, "App.vue");
  const ts = kind === "ts";
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dir, ts ? "tsconfig.json" : "jsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "es2018",
        module: "esnext",
        moduleResolution: "node",
        allowJs: !ts,
        checkJs,
        strict: ts,
      },
      include: ["*.vue"],
    }),
  );
  const script = ts ? '<script lang="ts">' : "<script>";
  fs.writeFileSync(path.join(dir, "Child.vue"), script + '\nexport default { name: "Child" }\n</script>');
  const fileContent = `<template><Child :label="greet()" /></template>
${script}
import Child from './Child.vue'
export default {
  components: { Child },
  methods: {
    greet() { return 'hello' },
    show() { return this.greet() }
  }
}
</script>`;
  fs.writeFileSync(file, fileContent);
  const position = (line, name = "greet") => ({
    file,
    line,
    offset: fileContent.split("\n")[line - 1].indexOf(name) + 1,
  });
  const requests = [
    ["configure", { extraFileExtensions: [{ extension: ".vue", isMixedContent: true, scriptKind: 7 }] }],
    ["open", { file, projectRootPath: dir, scriptKindName: "Deferred", fileContent }],
    ["definition", position(1, "Child")],
    ["definition", position(1)],
    ["definition", position(8)],
    ["references", position(7)],
    ["rename", position(7)],
    ["semanticDiagnosticsSync", { file }],
  ];
  const input =
    requests
      .map(([command, args], i) => JSON.stringify({ seq: i + 1, type: "request", command, arguments: args }))
      .join("\n") + "\n";
  const output = execFileSync(
    process.execPath,
    [
      path.join(tools, "typescript/lib/tsserver.js"),
      "--disableAutomaticTypingAcquisition",
      "--globalPlugins",
      "@vue/typescript-plugin," + companion,
      "--pluginProbeLocations",
      path.join(tools, "@vue/language-server") + "," + root,
    ],
    { cwd: dir, input, encoding: "utf8", timeout: 30000 },
  );
  const replies = output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line))
    .filter((r) => r.type === "response");
  assert.deepEqual(
    replies.map((r) => r.command),
    requests.map(([command]) => command),
  );
  const [tag, expression, call, references, rename, diagnostics] = replies.slice(2).map((r) => r.body);
  const lines = (locations) => locations.map((location) => location.start.line).sort((a, b) => a - b);
  assert.deepEqual(lines(tag), [5], "component registration");
  assert.deepEqual(lines(expression), [7], "template call");
  assert.deepEqual(lines(call), [7], "this.greet()");
  assert.deepEqual(lines(references.refs), [1, 7, 8], "method references");
  assert.deepEqual(lines(rename.locs.flatMap((group) => group.locs)), [1, 7, 8], "method rename");
  assert.deepEqual(diagnostics, []);
  console.log("PASS", path.basename(dir), "3 definitions, 3 references, 3 rename locations, no diagnostics");
}

try {
  const modules = path.join(root, "node_modules");
  fs.mkdirSync(path.join(modules, companion), { recursive: true });
  fs.copyFileSync(path.join(__dirname, "vue-module-resolution.js"), path.join(modules, companion, "index.js"));
  for (const file of ["types", "package.json"]) {
    fs.cpSync(path.join(tools, "vue", file), path.join(modules, "vue", file), { recursive: true });
  }
  check("js", false);
  check("js", true);
  check("ts", false);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
