import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  // Fit the continuous-corner plate in the centered 824 × 824 macOS icon grid.
  const macPlate =
    '<path id="plate" d="M174 34h164c108 0 140 32 140 140v164c0 108-32 140-140 140H174c-108 0-140-32-140-140V174c0-108 32-140 140-140Z"/>';
  const macArtwork = artwork.replace(/<rect id="plate"[^>]*\/>/, macPlate);
  if (macArtwork === artwork) throw new Error("The logo is missing its plate rectangle");
  const macIcon = `<g transform="translate(50 50) scale(${412 / 444}) translate(-34 -34)">${macArtwork}</g>`;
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

/**
 * The numbers on the Windows taskbar button: 1 to 9 and 9+, left to right in a grid of 4 columns
 * (`src-tauri/src/app_badge.rs`). Strokes instead of text, so no font is needed.
 */
function writeBadges() {
  const digits = [
    "M1.6 2.4L4.6 0V12",
    "M.6 3.2A3.5 3.2 0 0 1 7.5 3.3C7.5 6.2.5 8.6.5 12H7.6",
    "M.9 0H7.2L3.9 4.8A3.6 3.6 0 1 1 .5 10.1",
    "M5.8 12V0L.2 8.7H8",
    "M7 0H1.7L1.1 5.6A3.7 3.7 0 1 1 .6 10.1",
    "M6.6.2C2.9 1.2.4 4.5.4 8.3M.4 8.3a3.6 3.6 0 1 0 7.2 0a3.6 3.6 0 1 0-7.2 0",
    "M.5 0H7.5L3.1 12",
    "M1 3a3 3 0 1 0 6 0a3 3 0 1 0-6 0M.6 9a3.4 3 0 1 0 6.8 0a3.4 3 0 1 0-6.8 0",
    "M1.4 11.8C5.1 10.8 7.6 7.5 7.6 3.7M.4 3.7a3.6 3.6 0 1 0 7.2 0a3.6 3.6 0 1 0-7.2 0",
  ];
  const digit = (d: string, x: number, y: number, scale: number, width: number) =>
    `<path transform="translate(${x} ${y}) scale(${scale})" d="${d}" stroke-width="${width}"/>`;
  const marks = [
    ...digits.map((d) => digit(d, 11.2, 8.8, 1.2, 2.3)),
    `${digit(digits[8]!, 5.8, 9.6, 1.07, 2.4)}<path d="M18 16h9M22.5 11.5v9" stroke-width="2.6"/>`,
  ];
  const cells = marks.map(
    (mark, i) =>
      `<g transform="translate(${(i % 4) * 32} ${Math.floor(i / 4) * 32})"><circle cx="16" cy="16" r="15.5" fill="#fff"/><circle cx="16" cy="16" r="14.5" fill="#3871e1"/><g fill="none" stroke="#fff" stroke-linecap="round" stroke-linejoin="round">${mark}</g></g>`,
  );
  const input = join(source, "taskbar-badges.svg");
  writeFileSync(
    input,
    `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">\n${cells.join("\n")}\n</svg>\n`,
  );
  // The size of the small icon at 100, 125, 150 and 200 %.
  const sizes = [16, 20, 24, 32];
  const output = mkdtempSync(join(tmpdir(), "openidea-badges-"));
  try {
    const png = sizes.flatMap((size) => ["--png", String(size * 4)]);
    execFileSync(process.execPath, [cli, "icon", input, "--output", output, ...png], { stdio: "inherit" });
    for (const size of sizes) {
      copyFileSync(join(output, `${size * 4}x${size * 4}.png`), join(icons, `taskbar-badges-${size}.png`));
    }
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}

/** The icon Explorer shows for each file type in `file-types.nsh`: the app's own, or the generic document. */
function writeFileTypeIcons() {
  const windows = join(root, "src-tauri/windows");
  const output = join(windows, "file-icons");
  const types = readFileSync(join(windows, "file-types.nsh"), "utf8").matchAll(/\$\{Do\} "[^"]+" "([^"]+)"/g);
  rmSync(output, { recursive: true, force: true });
  mkdirSync(output);
  for (const name of new Set(Array.from(types, ([, icon]) => icon!))) {
    const input = [
      join(source, `${name}.svg`),
      ...["openidea", "expui"].map((set) => join(root, `src/ui/${set}/fileTypes/${name}.svg`)),
    ].find((file) => existsSync(file));
    if (!input) throw new Error(`No file type icon is named ${name}`);
    const files = mkdtempSync(join(tmpdir(), "openidea-file-icons-"));
    try {
      execFileSync(process.execPath, [cli, "icon", input, "--output", files], { stdio: "inherit" });
      copyFileSync(join(files, "icon.ico"), join(output, `${name}.ico`));
    } finally {
      rmSync(files, { recursive: true, force: true });
    }
  }
}

if (process.argv.includes("--file-types")) {
  writeFileTypeIcons();
  process.exit();
}
writeBadges();
if (process.argv.includes("--badges")) process.exit();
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
