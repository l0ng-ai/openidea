// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import macos from "../src-tauri/tauri.macos.conf.json" with { type: "json" };

const script = readFileSync("src-tauri/windows/file-types.nsh", "utf8");
const types = Array.from(script.matchAll(/\$\{Do\} "([^"]+)" "([^"]+)" "([^"]+)"/g), ([, ext, icon]) => ({
  ext: ext!,
  icon: icon!,
}));

it("bundles exactly the icons the file types use", () => {
  const bundled = readdirSync("src-tauri/windows/file-icons").sort();
  expect(bundled).toEqual([...new Set(types.map(({ icon }) => `${icon}.ico`))].sort());
});

it("offers each extension once, and every one macOS does", () => {
  const extensions = types.map(({ ext }) => ext);
  expect(new Set(extensions).size).toBe(extensions.length);
  expect(extensions).toEqual(
    expect.arrayContaining(macos.bundle.fileAssociations.flatMap((association) => association.ext ?? [])),
  );
});

it("never writes an extension's default app", () => {
  const writes = script
    .split("\n")
    .filter((line) => /(WriteRegStr|DeleteReg\w+) SHCTX "Software\\Classes\\\./.test(line));
  expect(writes).toHaveLength(2);
  for (const line of writes) expect(line).toContain('\\OpenWithProgids" "OpenIDEA.');
});

it("leaves an extension that has a default app alone", () => {
  expect(script).toMatch(
    /ReadRegStr \$0 HKCR "\.\$\{Ext\}" ""\s+\$\{If\} \$0 == ""\s+WriteRegStr SHCTX "Software\\Classes\\\.\$\{Ext\}/,
  );
});
