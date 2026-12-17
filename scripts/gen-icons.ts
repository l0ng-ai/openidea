import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const icons = join(root, "src-tauri/icons");
const source = join(icons, "source");
const cli = createRequire(import.meta.url).resolve("@tauri-apps/cli/tauri.js");

function exportIcons(input: string, files: string[]) {
  const output = mkdtempSync(join(tmpdir(), "openidea-icons-"));
  try {
    execFileSync(process.execPath, [cli, "icon", join(source, input), "--output", output], { stdio: "inherit" });
    for (const name of files) copyFileSync(join(output, name), join(icons, name));
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}

function writeBrandAssets() {
  const artwork = readFileSync(join(root, "src/assets/openidea-logo.svg"), "utf8").trim();
  // Place the same drawing in each self-contained SVG. README images also render on GitHub.
  function mark(x: number, size: number) {
    return `<g transform="translate(${x} ${x}) scale(${size / 512})">${artwork}</g>`;
  }
  function svg(width: number, height: number, viewBox: string, body: string, label = "OpenIDEA") {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${viewBox}" role="img" aria-label="${label}">\n${body}\n</svg>\n`;
  }
  // macOS Dock icons share one rounded-square shape, so draw the mark on a dark continuous-corner
  // plate (matching its core) that fills the centered 824 × 824 macOS icon grid.
  const macPlate =
    '<defs><linearGradient id="mac-plate" x2="0" y2="1"><stop stop-color="#2D2A45"/><stop offset="1" stop-color="#0D0C15"/></linearGradient></defs>' +
    `<g transform="translate(50 50) scale(${412 / 444}) translate(-34 -34)">` +
    '<path fill="url(#mac-plate)" d="M174 34h164c108 0 140 32 140 140v164c0 108-32 140-140 140H174c-108 0-140-32-140-140V174c0-108 32-140 140-140Z"/></g>';
  const macIcon = `${macPlate}\n${mark(68, 376)}`;
  for (const [suffix, icon] of [
    ["", mark(24, 464)],
    ["-windows", mark(-20, 552)],
    // Linux desktops expect no built-in margin: the plate fills about 90% of the canvas, as
    // other apps' icons in hicolor do (the padded default left it at 79%).
    ["-linux", mark(-10, 532)],
    ["-macos", macIcon],
  ] as const) {
    writeFileSync(join(source, `openidea${suffix}.svg`), svg(1024, 1024, "0 0 512 512", icon));
    const grey = `<defs><filter id="grey"><feColorMatrix type="saturate" values="0"/></filter></defs>\n<g filter="url(#grey)">${icon}</g>`;
    writeFileSync(
      join(source, `openidea-dogfood${suffix}.svg`),
      svg(1024, 1024, "0 0 512 512", grey, "OpenIDEA Dogfood"),
    );
  }
  copyFileSync(join(source, "openidea.svg"), join(source, "openidea-small.svg"));
  const favicon = svg(64, 64, "0 0 128 128", mark(-3, 134));
  writeFileSync(join(source, "openidea-mark.svg"), favicon);
  writeFileSync(join(root, "docs/favicon.svg"), favicon);

  const letters = readFileSync(join(source, "lettering.svg"), "utf8").trim();
  for (const [theme, suffix, fill, secondary] of [
    ["light", "", "#0E0E10", "#5F6470"],
    ["dark", "-dark", "#FFFFFF", "#A3A7B0"],
  ] as const) {
    const wordmark = svg(
      435,
      128,
      "0 0 435 128",
      `${mark(12, 104)}\n<g fill="${fill}" color="${secondary}">${letters}</g>`,
    );
    writeFileSync(join(source, `openidea-wordmark${suffix}.svg`), wordmark);
    writeFileSync(join(root, `docs/logo/${theme}.svg`), wordmark);
  }
}

if (!process.argv.includes("--windows")) {
  writeBrandAssets();
  exportIcons("openidea-linux.svg", ["icon.png", "32x32.png", "128x128.png", "128x128@2x.png"]);
  exportIcons("openidea-macos.svg", ["icon.icns"]);
}
exportIcons("openidea-windows.svg", [
  "icon.ico",
  "StoreLogo.png",
  ...[30, 44, 71, 89, 107, 142, 150, 284, 310].map((size) => `Square${size}x${size}Logo.png`),
]);
