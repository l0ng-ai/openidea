import { createContext, useContext, type ComponentType } from "react";
import { create } from "zustand";

// ---------------------------------------------------------------------------
// Settings pages, shown in the Settings dialog (⌘,) tree. Features contribute
// their own pages (e.g. Languages & Servers, Plugins); the settings feature
// renders the tree, search and the page host.

export interface SettingsPageContribution {
  /** Dotted path defines nesting, e.g. `languages.servers`. */
  id: string;
  title: string;
  /** Parent group title for top-level grouping, e.g. "Editor", "Tools". */
  group?: string;
  order?: number;
  /** Extra words matched by the settings search. */
  keywords?: string[];
  /** Omitted: the page lists links to its sub-pages. */
  component?: ComponentType;
  /** The page edits settings that a project can override (Global / This project switch). */
  projectScope?: boolean;
  /** The page fills the area under the header edge to edge, without the usual padding. */
  bleed?: boolean;
  /** The scope the switch starts on (default: global). */
  defaultScope?: "global" | "project";
  /** Hidden while it returns true (e.g. AI settings while AI features are off). */
  hidden?: () => boolean;
}

/**
 * What a settings page edits through: values of the page's scope with the
 * edits not applied yet. Edits are written on Apply / OK and dropped on Cancel.
 */
export interface SettingsForm {
  /** Applies pending edits; false prevents an action from running after a failed save. */
  apply(): Promise<boolean>;
  scope: "global" | "project";
  /** Value of a dotted key (map entries too, e.g. `languageServers.ruff.args`). */
  useValue(key: string): unknown;
  /** Stages a value; `null` removes the key on Apply. */
  set(key: string, value: unknown): void;
  /** Stages a literal map entry with independent page/Reset ownership. */
  setMapEntry(key: string, path: string[], value: unknown): void;
  /** Values stored outside settings JSON; the writer runs on Apply / OK and returns the saved value. */
  useExternal<T>(
    key: string,
    base: T,
    apply: (value: T) => Promise<T>,
    /** Shared drafts use one page for Apply and Reset across all editors. */
    ownerPage?: string,
  ): {
    value: T;
    current: T;
    set(value: T): void;
    saving: boolean;
  };
}

/** What the settings page being shown was opened to select (`page#focus`), and how it takes it. */
export interface SettingsPageFocus {
  focus: string | null;
  /** Clears `focus`, so showing the page again does not select it again. */
  consume(): void;
}

export const SettingsPageFocusContext = createContext<SettingsPageFocus>({ focus: null, consume: () => {} });

/** The `page#focus` target of the settings page being shown (provided by the Settings dialog). */
export function useSettingsPageFocus(): SettingsPageFocus {
  return useContext(SettingsPageFocusContext);
}

/** Where a settings page may portal controls into the page header, beside its title. */
export const SettingsHeaderSlotContext = createContext<HTMLElement | null>(null);

/** The header slot of the settings page being shown; null outside the Settings dialog. */
export function useSettingsHeaderSlot(): HTMLElement | null {
  return useContext(SettingsHeaderSlotContext);
}

export const SettingsFormContext = createContext<SettingsForm | null>(null);

/** The form of the settings page being shown (provided by the Settings dialog). */
export function useSettingsForm(): SettingsForm {
  const form = useContext(SettingsFormContext);
  if (!form) throw new Error("useSettingsForm outside a settings page");
  return form;
}

export const useSettingsPages = create<{ pages: Map<string, SettingsPageContribution> }>(() => ({ pages: new Map() }));

export function registerSettingsPage(page: SettingsPageContribution): () => void {
  useSettingsPages.setState((s) => ({ pages: new Map(s.pages).set(page.id, page) }));
  return () =>
    useSettingsPages.setState((s) => {
      if (s.pages.get(page.id) !== page) return s;
      const pages = new Map(s.pages);
      pages.delete(page.id);
      return { pages };
    });
}

/** Registers a batch of settings pages in one store update; returns a batched disposer. */
export function registerSettingsPages(list: SettingsPageContribution[]): () => void {
  if (!list.length) return () => {};
  const owned = new Map<string, SettingsPageContribution>();
  for (const page of list) owned.set(page.id, page);
  useSettingsPages.setState((s) => {
    const pages = new Map(s.pages);
    for (const [id, page] of owned) pages.set(id, page);
    return { pages };
  });
  return () =>
    useSettingsPages.setState((s) => {
      let next: Map<string, SettingsPageContribution> | null = null;
      for (const [id, page] of owned) {
        if (s.pages.get(id) !== page) continue;
        next ??= new Map(s.pages);
        next.delete(id);
      }
      return next ? { pages: next } : s;
    });
}

/** A searchable settings entry: a page, or an option label on it (Search Everywhere's "Settings: …" items). */
export interface SettingsSearchEntry {
  pageId: string;
  /** Page title or option label. */
  title: string;
  /** Breadcrumb of the page ("Editor", "General"). */
  path: string[];
  /** Extra words that match this entry (page keywords). */
  keywords?: string[];
}

let settingsSearchIndex: (() => Promise<SettingsSearchEntry[]>) | null = null;

/** The settings feature provides its search index (pages load lazily, so it is async). */
export function provideSettingsSearchIndex(index: () => Promise<SettingsSearchEntry[]>): () => void {
  settingsSearchIndex = index;
  return () => {
    if (settingsSearchIndex === index) settingsSearchIndex = null;
  };
}

export function searchableSettings(): Promise<SettingsSearchEntry[]> {
  return settingsSearchIndex ? settingsSearchIndex() : Promise.resolve([]);
}
