import { useEffect, useState } from "react";
import { isTauri } from "@/platform/ipc";
import { useSshMachine } from "../model/sshMachine";
import { usePageContext, useSettingsFormFor } from "./context";

interface SavedPassword {
  password: string;
  save: boolean;
}

/**
 * The password kept under `secretKey`, staged like a setting as `name` and written to the saved
 * passwords on Apply, unless `wanted` says its owner is gone by then.
 */
export function useSavedPassword(name: string, secretKey: string, active: boolean, wanted: () => boolean = () => true) {
  const machine = useSshMachine();
  const page = usePageContext();
  const form = useSettingsFormFor(page.pageId, page.scope);
  const [known, setKnown] = useState<{ key: string; saved: boolean } | null>(null);
  const saved = known?.key === secretKey && known.saved;
  useEffect(() => {
    let live = true;
    if (active && isTauri())
      void machine.passwordSaved(secretKey).then(
        (stored) => live && setKnown({ key: secretKey, saved: stored }),
        () => {},
      );
    return () => {
      live = false;
    };
  }, [machine, secretKey, active]);
  const base: SavedPassword = { password: "", save: saved };
  const value = form.useExternal<SavedPassword>(`${name}.${secretKey}`, base, async ({ password, save }) => {
    if (!wanted()) return { password: "", save: false };
    if (password) await machine.setSecret(secretKey, password, save);
    else if (!save) await machine.setSecret(secretKey, null, false);
    const stored = password ? save : save && saved;
    setKnown({ key: secretKey, saved: stored });
    return { password: "", save: stored };
  });
  return { ...value, saved };
}
