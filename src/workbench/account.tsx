/** The optional OpenIDEA account, for the features that need somebody signed in. */
import { useEffect, useRef, useState } from "react";
import type { RequestId } from "@/bindings";
import { useFormFactor } from "@/platform/formFactor";
import { tx, useI18n } from "@/platform/i18n";
import { call, commands, isCancelled, isTauri, nextRequestId } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import { isWebMode } from "@/platform/webBridge";
import { Button, Spinner, T } from "@/ui";
import styles from "./account.module.css";

/** Whether this build offers an account. It belongs to the desktop app: a browser or a phone has none. */
export async function accountAvailable(): Promise<boolean> {
  if (!isTauri() || isWebMode() || useFormFactor.getState().formFactor === "phone") return false;
  return commands.accountAvailable().catch(() => false);
}

export function useAccountAvailable(): boolean {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let live = true;
    void accountAvailable().then((v) => live && setAvailable(v));
    return () => {
      live = false;
    };
  }, []);
  return available;
}

/**
 * Signing in through the web browser. `signIn` resolves to false when it was cancelled; leaving
 * the component cancels it too, as nothing would show how it ended.
 */
export function useAccountSignIn(): { waiting: boolean; signIn: () => Promise<boolean>; cancel: () => void } {
  const [waiting, setWaiting] = useState(false);
  const request = useRef<RequestId | null>(null);
  const cancel = () => {
    if (request.current !== null) void commands.cancelRequest(request.current);
  };
  useEffect(() => cancel, []);
  const signIn = async () => {
    const id = nextRequestId();
    request.current = id;
    setWaiting(true);
    try {
      await call(commands.accountSignIn(id));
      return true;
    } catch (e) {
      if (isCancelled(e)) return false;
      throw e;
    } finally {
      request.current = null;
      setWaiting(false);
    }
  };
  return { waiting, signIn, cancel };
}

/** Shown instead of the sign-in button while the browser has the page open. */
export function SignInProgress({ onCancel }: { onCancel: () => void }) {
  return (
    <div className={styles.progress}>
      <Spinner size={14} label={tx("Finish signing in in your web browser.")} />
      <span aria-hidden>
        <T>Finish signing in in your web browser.</T>
      </span>
      <Button autoFocus onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

/** Somebody's picture, or the first letter of their name. The name stands next to it. */
export function AccountPicture({ name, url, size }: { name: string; url: string | null; size: number }) {
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <span className={styles.picture} style={{ width: size, height: size, fontSize: size / 2 }} aria-hidden>
      {url && failed !== url ? (
        <img src={url} alt="" draggable={false} onError={() => setFailed(url)} />
      ) : (
        (name.trim()[0] ?? "?").toUpperCase()
      )}
    </span>
  );
}

/** Opens a policy of the account on the website. */
export function PolicyLink({ page }: { page: "privacy" | "reviews" }) {
  const open = () => {
    const language = useI18n.getState().locale.startsWith("zh") ? "zh" : "en";
    void openExternalUrl(`https://openidea.sh/${language}/policies/${page}`).catch(() => {});
  };
  return (
    <button type="button" className={styles.link} onClick={open}>
      {page === "privacy" ? tx("Privacy Policy") : tx("Review Rules")}
    </button>
  );
}
