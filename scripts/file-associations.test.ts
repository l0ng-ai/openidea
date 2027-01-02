// @vitest-environment node
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const tauri = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri");
const read = (path: string) => readFileSync(resolve(tauri, path), "utf8");

const nsisExtensions = () =>
  [...read("windows/installer.nsi").matchAll(/!insertmacro \$\{_MACRO\} "([^"]+)"/g)].map((m) => m[1]);

describe("OS file associations", () => {
  it("offer OpenIDEA for every text file on Linux without becoming the default", () => {
    const desktop = read("linux/openidea.desktop.hbs");
    expect(desktop).toMatch(/^Exec=\{\{exec\}\} %F$/m);
    expect(desktop).toMatch(/^MimeType=text\/plain;application\/x-zerosize;$/m);
  });

  it("register the same Windows extensions in the NSIS and MSI installers", () => {
    const wxs = read("windows/open-with.wxs");
    const supported = [...wxs.matchAll(/<RegistryValue Name="\.([^"]+)"/g)].map((m) => m[1]);
    const progIds = [...wxs.matchAll(/Classes\\\.([^\\"]+)\\OpenWithProgids/g)].map((m) => m[1]);
    const nsis = nsisExtensions();
    expect(nsis.length).toBeGreaterThan(0);
    expect(new Set(nsis).size).toBe(nsis.length);
    expect(supported).toEqual(nsis);
    expect(progIds).toEqual(nsis);
  });

  it("cover the source extensions macOS declares", () => {
    const mac = JSON.parse(read("tauri.macos.conf.json")) as {
      bundle: { fileAssociations: { ext: string[] }[] };
    };
    const declared = mac.bundle.fileAssociations.flatMap((a) => a.ext);
    expect(declared.filter((ext) => !nsisExtensions().includes(ext))).toEqual([]);
  });

  it("include the MSI fragment in the Windows bundle", () => {
    const wix = (
      JSON.parse(read("tauri.windows.conf.json")) as {
        bundle: { windows: { wix: { fragmentPaths: string[]; componentGroupRefs: string[] } } };
      }
    ).bundle.windows.wix;
    expect(wix.fragmentPaths).toContain("windows/open-with.wxs");
    expect(wix.componentGroupRefs).toContain("OpenIdeaOpenWith");
    expect(read("windows/open-with.wxs")).toContain('<ComponentGroup Id="OpenIdeaOpenWith">');
  });
});
