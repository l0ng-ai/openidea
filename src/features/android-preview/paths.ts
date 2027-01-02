/**
 * Pure path matchers and lightweight Kotlin `@Preview` detector (zero disk I/O, WebKit-compatible regex).
 */

const ANDROID_LAYOUT_XML = /(?:^|[\\/])res[\\/]layout(?:-[^\\/]+)?[\\/][^\\/]+\.xml$/i;
const ANDROID_DRAWABLE_XML = /(?:^|[\\/])res[\\/](?:drawable|mipmap)(?:-[^\\/]+)?[\\/][^\\/]+\.xml$/i;
const ANDROID_MENU_XML = /(?:^|[\\/])res[\\/]menu(?:-[^\\/]+)?[\\/][^\\/]+\.xml$/i;
const ANDROID_RES_FILE = /(?:^|[\\/])res[\\/][^\\/]+[\\/][^\\/]+$/i;
const ANDROID_MANIFEST_FILE = /(?:^|[\\/])AndroidManifest\.xml$/i;
const KOTLIN_SOURCE = /\.kt$/i;

/** Matches Android layout XML files (`res/layout/*.xml` and qualified variants like `res/layout-land/*.xml`). */
export function isAndroidLayoutXmlPath(path: string): boolean {
  return ANDROID_LAYOUT_XML.test(path);
}

/** Matches Android drawable/mipmap XML files (`res/drawable/*.xml`, `res/mipmap/*.xml`, and qualified variants). */
export function isAndroidDrawableXmlPath(path: string): boolean {
  return ANDROID_DRAWABLE_XML.test(path);
}

/** Matches Android menu XML files (`res/menu/*.xml` and qualified variants). */
export function isAndroidMenuXmlPath(path: string): boolean {
  return ANDROID_MENU_XML.test(path);
}

/** Matches any XML resource file that OpenIDEA can render in Android Preview (layout, drawable, mipmap, menu). */
export function isAndroidPreviewXmlPath(path: string): boolean {
  return isAndroidLayoutXmlPath(path) || isAndroidDrawableXmlPath(path) || isAndroidMenuXmlPath(path);
}

/** Matches Kotlin source files (`*.kt`) that may contain Jetpack Compose `@Preview` functions. */
export function isKotlinSourcePath(path: string): boolean {
  return KOTLIN_SOURCE.test(path);
}

/** Candidate files handled by the Android preview editor wrapper (zero disk I/O). */
export function isAndroidPreviewCandidatePath(path: string): boolean {
  return isAndroidPreviewXmlPath(path) || isKotlinSourcePath(path);
}

/** Matches Android resource files (`res/<qualifier>/*`) or `AndroidManifest.xml` whose save should refresh previews. */
export function isAndroidResourceRelatedPath(path: string): boolean {
  return ANDROID_RES_FILE.test(path) || ANDROID_MANIFEST_FILE.test(path);
}

function stripKotlinCommentsAndStrings(source: string): string {
  let out = "";
  let i = 0;
  let blockDepth = 0;
  let inString = false;

  while (i < source.length) {
    const ch = source[i]!;
    const next = i + 1 < source.length ? source[i + 1] : "";

    if (blockDepth > 0) {
      if (ch === "/" && next === "*") {
        blockDepth += 1;
        i += 2;
      } else if (ch === "*" && next === "/") {
        blockDepth -= 1;
        i += 2;
      } else {
        if (ch === "\n") out += "\n";
        i += 1;
      }
      continue;
    }

    if (inString) {
      if (ch === "\\" && i + 1 < source.length) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      } else if (ch === "\n") {
        out += "\n";
      }
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (ch === '"') {
      inString = true;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Lightweight in-memory check whether Kotlin source likely contains a Compose `@Preview`
 * or Multipreview annotation/import. Authoritative preview discovery runs via ASM in the JVM worker.
 */
export function hasComposePreviewInKotlin(source: string): boolean {
  if (!source) return false;
  const stripped = stripKotlinCommentsAndStrings(source);
  if (
    stripped.includes("androidx.compose.ui.tooling.preview") ||
    stripped.includes("org.jetbrains.compose.ui.tooling.preview")
  ) {
    return true;
  }

  let i = 0;
  while (i < stripped.length) {
    if (stripped[i] === "@") {
      const start = i + 1;
      let end = start;
      while (end < stripped.length && /[A-Za-z0-9_]/.test(stripped[end]!)) {
        end += 1;
      }
      if (end > start) {
        const ident = stripped.slice(start, end);
        if (
          ident === "Preview" ||
          (ident.startsWith("Preview") && ident !== "PreviewParameter" && ident !== "PreviewWrapper")
        ) {
          return true;
        }
      }
      i = end;
    } else {
      i += 1;
    }
  }
  return false;
}

/**
 * Lightweight in-memory check whether Kotlin source defines a Compose `ImageVector.Builder(...)`.
 * Authoritative SVG extraction runs in pure Rust via `android_preview_image_vectors`.
 */
export function hasImageVectorInKotlin(source: string): boolean {
  if (!source) return false;
  const stripped = stripKotlinCommentsAndStrings(source);
  return stripped.includes("ImageVector.Builder(") || /ImageVector\.Builder\s*\(/.test(stripped);
}
