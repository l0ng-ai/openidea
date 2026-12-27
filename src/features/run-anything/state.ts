import { create } from "zustand";

export const useRunAnything = create<{ open: boolean; initial: string }>(() => ({ open: false, initial: "" }));

/** `initial`: the command line to start with (`manage.py `). */
export const showRunAnything = (initial?: unknown) =>
  useRunAnything.setState({ open: true, initial: typeof initial === "string" ? initial : "" });
