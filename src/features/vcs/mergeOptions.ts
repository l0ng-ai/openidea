import { parseDiffOptions, type DiffViewOptions, type IgnorePolicy } from "./diffOptions";

export type MergeIgnore = Exclude<IgnorePolicy, "whitespaceAndLines">;

export interface MergeOptions extends Pick<
  DiffViewOptions,
  "showLineNumbers" | "showWhitespaces" | "showIndentGuides" | "breadcrumbs"
> {
  ignore: MergeIgnore;
  highlight: "words" | "lines";
  collapse: boolean;
  syncScroll: boolean;
}

// Merge has a smaller set of policies than a two-way diff. Keep their preferences independent.
const KEY = "openidea.merge.view";
export function loadMergeOptions(): MergeOptions {
  let settings: Partial<MergeOptions> | null = null;
  try {
    settings = JSON.parse(localStorage.getItem(KEY) ?? "null");
  } catch {
    // Use the defaults if local storage is unavailable.
  }
  const { showLineNumbers, showWhitespaces, showIndentGuides, breadcrumbs } = parseDiffOptions(settings);
  return {
    showLineNumbers,
    showWhitespaces,
    showIndentGuides,
    breadcrumbs,
    ignore: settings?.ignore === "trim" || settings?.ignore === "whitespace" ? settings.ignore : "none",
    highlight: settings?.highlight === "lines" ? "lines" : "words",
    collapse: settings?.collapse === true,
    syncScroll: settings?.syncScroll !== false,
  };
}

export function saveMergeOptions(options: MergeOptions) {
  try {
    localStorage.setItem(KEY, JSON.stringify(options));
  } catch {
    // Keep the settings for the current merge.
  }
}
