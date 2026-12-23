/** Resource bundles: `<base name>.properties` and one `<base name>_<locale>.properties` per locale. */
import { toBase64 } from "@/platform/base64";
import { tx } from "@/platform/i18n";
import { notifyFileOperation } from "@/platform/fileOps";
import { call, commands, isErrorKind } from "@/platform/ipc";
import { basename } from "@/platform/project";
import { editorService } from "@/workbench/contributions";
import { planFile } from "./model";

// What `ResourceBundle.Control.toBundleName` appends: language, script, country, then variants
// (`de__POSIX` without a country).
const LOCALE = /^([a-z]{2,3})(?:[_-]([a-z]{4}))?(?:[_-]([a-z]{2}|\d{3})((?:[_-][a-z\d]+)*)|_(_[a-z\d]{5,}))?$/i;

const XML_BODY = new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE properties SYSTEM "http://java.sun.com/dtd/properties.dtd">
<properties>
</properties>
`);

/** `locale` as Java spells it in a file name (`pt-br` → `pt_BR`), null when it is not a locale. */
export function localeSuffix(locale: string): string | null {
  const m = LOCALE.exec(locale);
  if (!m) return null;
  const [, language, script, country, variant, bareVariant] = m;
  let suffix = language!.toLowerCase();
  if (script) suffix += `_${script[0]!.toUpperCase()}${script.slice(1).toLowerCase()}`;
  if (country) suffix += `_${country.toUpperCase()}${variant!.replaceAll("-", "_")}`;
  if (bareVariant) suffix += `_${bareVariant}`;
  return suffix;
}

export const splitLocales = (input: string): string[] => input.split(/[,\s]+/).filter(Boolean);

/** The locales in `input`, each once, and the entries that are not locales. */
export function parseLocales(input: string): { locales: string[]; invalid: string[] } {
  const locales = new Set<string>();
  const invalid: string[] = [];
  for (const entry of splitLocales(input)) {
    const suffix = localeSuffix(entry);
    if (suffix) locales.add(suffix);
    else invalid.push(entry);
  }
  return { locales: [...locales], invalid };
}

const languageNames = new Intl.DisplayNames("en", { type: "language", fallback: "none" });

/** Whether the language of `suffix` has a name, which `dev` in `application_dev.properties` does not. */
const knownLanguage = (suffix: string) => languageNames.of(suffix.split("_")[0]!) !== undefined;

export interface BundlePlan {
  directory: string;
  /** The default file, then one per locale. */
  paths: string[];
}

/** The files of the bundle `input` (a base name, possibly with sub-directories) names, null when it is not a name. */
export function planBundle(
  directory: string,
  input: string,
  locales: readonly string[],
  xml: boolean,
): BundlePlan | null {
  const extension = xml ? "xml" : "properties";
  const base = planFile({ id: "resource-bundle", extension, nameStyle: "asis" }, directory, input);
  if (!base) return null;
  const names = [base.name, ...locales.map((locale) => `${base.name}_${locale}`)];
  return { directory: base.directory, paths: names.map((name) => `${base.directory}/${name}.${extension}`) };
}

/** The locales of the bundles among `paths`: a suffix counts when the file without it, or without its last parts, exists. */
export function bundleLocales(paths: readonly string[]): string[] {
  const stems = new Set(paths.filter((p) => p.endsWith(".properties")).map((p) => p.slice(0, -".properties".length)));
  const found = new Set<string>();
  for (const stem of stems) {
    const start = stem.lastIndexOf("/") + 1;
    for (let at = stem.indexOf("_", start + 1); at !== -1; at = stem.indexOf("_", at + 1)) {
      const suffix = stem.slice(at + 1);
      if (!stems.has(stem.slice(0, at)) || localeSuffix(suffix) !== suffix || !knownLanguage(suffix)) continue;
      found.add(suffix);
      break;
    }
  }
  return [...found].sort();
}

/** The names in `directory`; none when it does not exist yet. */
export async function namesIn(directory: string): Promise<Set<string>> {
  try {
    return new Set((await call(commands.fsReadDir(directory))).map((e) => e.name));
  } catch (e) {
    if (isErrorKind(e, "notFound")) return new Set();
    throw e;
  }
}

/**
 * Creates the files of `plan` that do not exist and opens the first one. Throws with a user-facing
 * message; the files created before a failure stay, so a second attempt creates the rest.
 */
export async function createBundle(plan: BundlePlan, xml: boolean, onCreated: () => void): Promise<void> {
  const existing = await namesIn(plan.directory);
  const paths = plan.paths.filter((path) => !existing.has(basename(path)));
  if (!paths.length) throw new Error(tx("All files of this resource bundle already exist"));
  const created: string[] = [];
  try {
    for (const path of paths) {
      // oxlint-disable-next-line no-await-in-loop -- a failure stops before the remaining files
      await call(xml ? commands.fsCreateFileBytes(path, toBase64(XML_BODY)) : commands.fsCreateFile(path));
      created.push(path);
    }
  } finally {
    if (created.length) notifyFileOperation({ kind: "created", paths: created });
  }
  onCreated();
  await editorService().openFile(paths[0]!, { focus: true });
}
