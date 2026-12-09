/**
 * Subversion repository locations of Get from VCS and Browse Subversion Repository, kept in
 * the global settings (`vcs.svn.checkoutUrls`, `vcs.svn.typedUrls`) as IntelliJ keeps them
 * application-wide (`SvnApplicationSettings`).
 */
import { create } from "zustand";
import { call, commands } from "@/platform/ipc";
import { normalizeSvnUrl } from "./svnUrls";

/** Where the Browse Subversion Repository dialog of earlier versions kept its locations. */
export const LEGACY_LOCATIONS_KEY = "openidea.svn.repoUrls";
/** IntelliJ's `LimitedStringsList` of typed URLs. */
const MAX_TYPED_URLS = 20;

interface SvnLocations {
  /** Repository locations, newest first. */
  urls: string[];
  /** URLs typed into New Repository Location / Edit Location URL, newest first. */
  typed: string[];
  loaded: boolean;
}

export const useSvnLocations = create<SvnLocations>(() => ({ urls: [], typed: [], loaded: false }));

function unique(urls: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const url of urls) {
    const clean = typeof url === "string" ? normalizeSvnUrl(url) : "";
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

function readLegacy(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(LEGACY_LOCATIONS_KEY) ?? "[]");
    return Array.isArray(raw) ? unique(raw) : [];
  } catch {
    return [];
  }
}

async function save(key: "checkoutUrls" | "typedUrls", urls: readonly string[]) {
  await call(commands.settingsSet("global", `vcs.svn.${key}`, JSON.stringify(urls)));
}

let loading: Promise<void> | null = null;

/**
 * Reads the locations once per window. The first read after an update moves the locations
 * earlier versions kept in this window's localStorage into the settings.
 */
export function loadSvnLocations(): Promise<void> {
  loading ??= (async () => {
    let urls: string[] = [];
    let typed: string[] = [];
    try {
      const settings = (await commands.settingsGetGlobal()) as { vcs?: { svn?: Record<string, unknown> } };
      const svn = settings.vcs?.svn ?? {};
      urls = unique(Array.isArray(svn.checkoutUrls) ? svn.checkoutUrls : []);
      typed = unique(Array.isArray(svn.typedUrls) ? svn.typedUrls : []);
    } catch {
      // No settings (a plain browser): the legacy list still shows.
    }
    const legacy = readLegacy();
    if (legacy.length) {
      const merged = unique([...urls, ...legacy]);
      try {
        if (merged.length !== urls.length) await save("checkoutUrls", merged);
        localStorage.removeItem(LEGACY_LOCATIONS_KEY);
      } catch {
        // Kept in localStorage: the next window tries again.
      }
      urls = merged;
    }
    useSvnLocations.setState({ urls, typed, loaded: true });
  })();
  return loading;
}

/** Tests: forget what was read. */
export function resetSvnLocationsForTests() {
  loading = null;
  useSvnLocations.setState({ urls: [], typed: [], loaded: false });
}

async function update(urls: string[], typedUrl?: string) {
  const typed = typedUrl ? unique([typedUrl, ...useSvnLocations.getState().typed]).slice(0, MAX_TYPED_URLS) : null;
  useSvnLocations.setState((s) => ({ urls, typed: typed ?? s.typed }));
  await save("checkoutUrls", urls);
  if (typed) await save("typedUrls", typed);
}

/** New Repository Location: first in the list, unless it is there already. */
export function addSvnLocation(url: string): Promise<void> {
  const clean = normalizeSvnUrl(url);
  const { urls } = useSvnLocations.getState();
  return update(urls.includes(clean) ? urls : [clean, ...urls], clean);
}

/** Edit Location URL: `from` leaves the list, `to` joins it as a new location. */
export function editSvnLocation(from: string, to: string): Promise<void> {
  const clean = normalizeSvnUrl(to);
  const rest = useSvnLocations.getState().urls.filter((u) => u !== normalizeSvnUrl(from));
  return update(rest.includes(clean) ? rest : [clean, ...rest], clean);
}

/** Discard Location. */
export function discardSvnLocation(url: string): Promise<void> {
  const clean = normalizeSvnUrl(url);
  return update(useSvnLocations.getState().urls.filter((u) => u !== clean));
}
