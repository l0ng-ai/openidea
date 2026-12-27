/**
 * Action abbreviations (Settings › Keymap › Add Abbreviation): short codes that
 * open an action from Search Everywhere and Find Action, shared by all keymaps.
 */
import { create } from "zustand";

/** Action id → abbreviations; several abbreviations per action, one abbreviation may name several actions. */
export type ActionAbbreviations = Record<string, string[]>;

/** Validates persisted `actionAbbreviations`: trims, drops empties, dedupes per action and drops empty actions. */
export function validateActionAbbreviations(raw: unknown): ActionAbbreviations {
  const out: ActionAbbreviations = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [rawId, rawList] of Object.entries(raw as Record<string, unknown>)) {
    const actionId = rawId.trim();
    if (!actionId || !Array.isArray(rawList)) continue;
    const list = out[actionId] ?? (out[actionId] = []);
    for (const rawAbbreviation of rawList) {
      if (typeof rawAbbreviation !== "string") continue;
      const abbreviation = rawAbbreviation.trim();
      if (abbreviation && !list.includes(abbreviation)) list.push(abbreviation);
    }
    if (!list.length) delete out[actionId];
  }
  return out;
}

/** Whether any of `abbreviations` contains `query` as a case-insensitive substring (Keymap filter). */
export function abbreviationMatches(abbreviations: readonly string[] | undefined, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return !!needle && !!abbreviations?.some((abbreviation) => abbreviation.toLowerCase().includes(needle));
}

interface ActionAbbreviationsState {
  byAction: ActionAbbreviations;
  /** Exact, case-sensitive abbreviation → action ids. */
  byAbbreviation: ReadonlyMap<string, readonly string[]>;
}

export const useActionAbbreviations = create<ActionAbbreviationsState>(() => ({
  byAction: {},
  byAbbreviation: new Map(),
}));

function indexAbbreviations(byAction: ActionAbbreviations): ReadonlyMap<string, readonly string[]> {
  const index = new Map<string, string[]>();
  for (const [actionId, abbreviations] of Object.entries(byAction)) {
    for (const abbreviation of abbreviations) {
      const ids = index.get(abbreviation);
      if (ids) {
        if (!ids.includes(actionId)) ids.push(actionId);
      } else {
        index.set(abbreviation, [actionId]);
      }
    }
  }
  return index;
}

/** Applies setting `actionAbbreviations` to `useActionAbbreviations`. */
export function applyActionAbbreviations(raw: unknown): void {
  const byAction = validateActionAbbreviations(raw);
  if (JSON.stringify(useActionAbbreviations.getState().byAction) === JSON.stringify(byAction)) return;
  useActionAbbreviations.setState({ byAction, byAbbreviation: indexAbbreviations(byAction) });
}

const NO_ABBREVIATIONS: readonly string[] = [];

/** The abbreviations of `actionId`; empty when it has none. */
export function abbreviationsFor(actionId: string): readonly string[] {
  return useActionAbbreviations.getState().byAction[actionId] ?? NO_ABBREVIATIONS;
}

/** Actions registered for exactly `abbreviation` (case-sensitive); undefined when none. */
export function actionsForAbbreviation(abbreviation: string): readonly string[] | undefined {
  return useActionAbbreviations.getState().byAbbreviation.get(abbreviation);
}
