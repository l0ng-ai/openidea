/**
 * Git › GitHub › Create Gist… (IntelliJ's `GithubCreateGistAction`): what goes into the
 * gist and the dialog's remembered choices (`GithubSettings` `PRIVATE_GIST`,
 * `OPEN_IN_BROWSER_GIST`, `COPY_URL_GIST`).
 */

export interface GistFile {
  name: string;
  content: string;
}

export interface GistOptions {
  secret: boolean;
  openInBrowser: boolean;
  copyUrl: boolean;
}

const KEY = "openidea.github.gist.v1";

/** IntelliJ's defaults. */
const DEFAULTS: GistOptions = { secret: true, openInBrowser: true, copyUrl: false };

export function parseGistOptions(raw: unknown): GistOptions {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const bool = (k: keyof GistOptions) => (typeof o[k] === "boolean" ? (o[k] as boolean) : DEFAULTS[k]);
  return { secret: bool("secret"), openInBrowser: bool("openInBrowser"), copyUrl: bool("copyUrl") };
}

export function loadGistOptions(): GistOptions {
  try {
    return parseGistOptions(JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "null"));
  } catch {
    return DEFAULTS;
  }
}

export function saveGistOptions(o: GistOptions) {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(o));
  } catch {
    // Storage full or unavailable: the choices are just not remembered.
  }
}

/**
 * The `POST /gists` body. GitHub rejects blank files and needs unique names, so blank
 * files are dropped and repeated names get a ` (2)`-style suffix before the extension.
 */
export function gistBody(files: GistFile[], description: string, secret: boolean) {
  const out: Record<string, { content: string }> = {};
  for (const f of files) {
    if (!f.content.trim()) continue;
    const name = f.name.trim() || "snippet.txt";
    let unique = name;
    for (let n = 2; unique in out; n++) {
      const dot = name.lastIndexOf(".");
      unique = dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
    }
    out[unique] = { content: f.content };
  }
  return { description: description.trim(), public: !secret, files: out };
}
