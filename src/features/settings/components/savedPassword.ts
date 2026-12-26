import { useEffect, useState } from "react";
import { commands, isTauri } from "@/platform/ipc";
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
  const page = usePageContext();
  const form = useSettingsFormFor(page.pageId, page.scope);
  const [known, setKnown] = useState<{ key: string; saved: boolean } | null>(null);
  const saved = known?.key === secretKey && known.saved;
  useEffect(() => {
    let live = true;
    if (active && isTauri())
      void commands.sshPasswordSaved(secretKey).then(
        (stored) => live && setKnown({ key: secretKey, saved: stored }),
        () => {},
      );
    return () => {
      live = false;
    };
  }, [secretKey, active]);
  const base: SavedPassword = { password: "", save: saved };
  const value = form.useExternal<SavedPassword>(`${name}.${secretKey}`, base, async ({ password, save }) => {
    if (!wanted()) return { password: "", save: false };
    if (password) await commands.sshSetSecret(secretKey, password, save);
    else if (!save) await commands.sshSetSecret(secretKey, null, false);
    const stored = password ? save : save && saved;
    setKnown({ key: secretKey, saved: stored });
    return { password: "", save: stored };
  });
  return { ...value, saved };
}
