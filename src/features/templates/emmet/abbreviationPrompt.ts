/** The abbreviation prompt waiting for an answer; its dialog loads with the first. */
import { create } from "zustand";

interface Prompt {
  title: string;
  label: string;
  example: string;
  /** Marks the field and disables OK while the abbreviation cannot be applied. */
  valid?: (abbreviation: string) => boolean;
}

export interface Pending extends Prompt {
  resolve: (abbreviation: string | null) => void;
}

export const usePrompt = create<{ pending: Pending | null }>(() => ({ pending: null }));

/** Asks for an abbreviation; null when cancelled. */
export function promptAbbreviation(prompt: Prompt): Promise<string | null> {
  usePrompt.getState().pending?.resolve(null);
  return new Promise((resolve) => usePrompt.setState({ pending: { ...prompt, resolve } }));
}
