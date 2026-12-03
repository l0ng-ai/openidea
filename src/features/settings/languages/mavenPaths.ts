import { call, commands, isTauri } from "@/platform/ipc";

const TRAILING_SEP = /[\\/]+$/;
const BIN_MVN = /[\\/](?:bin[\\/])?mvn(?:\.cmd|\.bat)?$/i;
const BIN = /[\\/]bin$/i;

/**
 * The user settings file a Maven home implies: IDEA fills `<home>/conf/settings.xml` when a
 * home is chosen. A path to `bin`, `bin/mvn` or `mvn` itself is reduced to the home first.
 * `null` for the empty (Auto) home.
 */
export function deriveDefaultMavenSettings(home: string): string | null {
  let base = home.trim().replace(TRAILING_SEP, "");
  if (!base) return null;
  base = base.replace(BIN_MVN, "").replace(BIN, "");
  if (!base) return null;
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base}${sep}conf${sep}settings.xml`;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_all, name: string) => ENTITIES[name] ?? _all);
}

/**
 * `localRepository` of a `settings.xml` text, or `null` when it does not set one. Comments are
 * ignored and a namespace prefix is tolerated; the value is returned as written.
 */
export function parseLocalRepository(settingsXml: string): string | null {
  const xml = settingsXml.replace(/<!--[\s\S]*?-->/g, "");
  const match = /<(?:[\w.-]+:)?localRepository(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?localRepository\s*>/i.exec(xml);
  const value = match?.[1]?.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
  return value ? decodeXml(value) : null;
}

/** `localRepository` of a settings file on the host this window's commands run on. */
export async function readSettingsLocalRepository(path: string): Promise<string | null> {
  let full = path.trim();
  if (!full || !isTauri()) return null;
  if (/^~[\\/]/.test(full)) {
    const { homeDir } = await import("@tauri-apps/api/path");
    full = `${await homeDir()}${full.slice(1)}`;
  }
  const text = await call(commands.fsReadText(full)).catch(() => null);
  return text ? parseLocalRepository(text) : null;
}

/**
 * The user settings path to fill when the Maven home changes from `previousHome` to `nextHome`.
 * An empty field, or one still holding the previous home's derived path, follows the new home;
 * a path the user set is kept. `null` when nothing should change.
 */
export function settingsAfterHomeChange(
  currentSettings: string,
  previousHome: string,
  nextHome: string,
): string | null {
  const derived = deriveDefaultMavenSettings(nextHome);
  if (!derived) return null;
  const current = currentSettings.trim();
  if (!current) return derived;
  const previousDerived = deriveDefaultMavenSettings(previousHome);
  return previousDerived && current === previousDerived ? derived : null;
}

/** The local repository to apply after reading a settings file, keeping one the user set themselves. */
export function repositoryAfterSettingsRead(
  currentRepository: string,
  autoFilled: string | null,
  found: string | null,
): string | null {
  if (!found) return null;
  const current = currentRepository.trim();
  if (!current) return found;
  return autoFilled && current === autoFilled ? found : null;
}
