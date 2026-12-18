/**
 * Pure path matchers for Android XML layout preview (zero disk I/O, WebKit-compatible regex).
 */

const ANDROID_LAYOUT_XML = /(?:^|[\\/])res[\\/]layout(?:-[^\\/]+)?[\\/][^\\/]+\.xml$/i;
const ANDROID_RES_FILE = /(?:^|[\\/])res[\\/][^\\/]+[\\/][^\\/]+$/i;
const ANDROID_MANIFEST_FILE = /(?:^|[\\/])AndroidManifest\.xml$/i;

/** Matches Android layout XML files (`res/layout/*.xml` and qualified variants like `res/layout-land/*.xml`). */
export function isAndroidLayoutXmlPath(path: string): boolean {
  return ANDROID_LAYOUT_XML.test(path);
}

/** Matches Android resource files (`res/<qualifier>/*`) or `AndroidManifest.xml` whose save should refresh open layout previews. */
export function isAndroidResourceRelatedPath(path: string): boolean {
  return ANDROID_RES_FILE.test(path) || ANDROID_MANIFEST_FILE.test(path);
}
