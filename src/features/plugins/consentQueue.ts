/** Install and permission questions waiting for an answer; the dialog that asks loads with the first. */
import { create } from "zustand";
import type { Consent, InstallProblem } from "@/bindings";
import {
  setConsentPrompt,
  setInstallSetPrompt,
  type ConsentRequest,
  type InstallSetAnswer,
  type InstallSetPrompt,
  type InstallSetRequest,
} from "./store";

export interface PendingConsent {
  kind: "consent";
  id: number;
  req: ConsentRequest;
  resolve: (c: Consent | null) => void;
}

export interface PendingSet {
  kind: "set";
  id: number;
  req: InstallSetRequest;
  resolve: (answer: InstallSetAnswer | null) => void;
}

export interface PendingProblem {
  kind: "problem";
  id: number;
  name: string;
  problem: InstallProblem;
  resolve: () => void;
}

type Pending = PendingConsent | PendingSet | PendingProblem;

let nextPendingId = 1;

export const usePending = create<{ queue: Pending[] }>(() => ({ queue: [] }));

const enqueue = (pending: Pending) => usePending.setState((s) => ({ queue: [...s.queue, pending] }));

function ask(req: ConsentRequest): Promise<Consent | null> {
  return new Promise((resolve) => enqueue({ kind: "consent", id: nextPendingId++, req, resolve }));
}

const installSetPrompt: InstallSetPrompt = {
  ask: (req) => new Promise((resolve) => enqueue({ kind: "set", id: nextPendingId++, req, resolve })),
  explain: (name, problem) =>
    new Promise((resolve) => enqueue({ kind: "problem", id: nextPendingId++, name, problem, resolve })),
};

/** Routes the store's consent requests to the dialog. */
export function provideConsentDialog(): () => void {
  setConsentPrompt(ask);
  setInstallSetPrompt(installSetPrompt);
  return () => {
    setConsentPrompt(null);
    setInstallSetPrompt(null);
    for (const p of usePending.getState().queue) p.resolve(null);
    usePending.setState({ queue: [] });
  };
}
