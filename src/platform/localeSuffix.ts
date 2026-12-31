/** Locales in the file names of Java resource bundles (`messages_pt_BR.properties`). */

// What `ResourceBundle.Control.toBundleName` appends: language, script, country, then variants
// (`de__POSIX` without a country).
const LOCALE = /^([a-z]{2,3})(?:[_-]([a-z]{4}))?(?:[_-]([a-z]{2}|\d{3})((?:[_-][a-z\d]+)*)|_(_[a-z\d]{5,}))?$/i;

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

const languageNames = new Intl.DisplayNames("en", { type: "language", fallback: "none" });

/** Whether the language of `suffix` has a name, which `dev` in `application_dev.properties` does not. */
const knownLanguage = (suffix: string) => languageNames.of(suffix.split("_")[0]!) !== undefined;

/** Whether `suffix` is a locale as Java spells it in a file name. */
export const isLocaleSuffix = (suffix: string): boolean => localeSuffix(suffix) === suffix && knownLanguage(suffix);
