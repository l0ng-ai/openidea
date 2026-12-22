import { useEffect, useState } from "react";
import { useTx } from "@/platform/i18n";
import { phoneLink, type PhoneLink } from "./route";
import styles from "./PhoneLinkStatus.module.css";

export function PhoneLinkStatus() {
  const t = useTx();
  const [link, setLink] = useState<PhoneLink | null>(null);
  useEffect(() => {
    let live = true;
    let pending = false;
    const refresh = async () => {
      if (document.hidden || pending || !navigator.onLine) return;
      pending = true;
      const value = await phoneLink().catch(() => null);
      if (live) setLink(value);
      pending = false;
    };
    void refresh();
    const timer = window.setInterval(refresh, 2000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, []);
  if (!link) return null;
  const value = link.rttMs === 0 ? "<1" : String(link.rttMs);
  const name = link.peer;
  const peer = link.relayed ? t`Via relay to ${name}` : t`Direct to ${name}`;
  const quality = link.rttMs >= 1000 ? "poor" : link.rttMs >= 300 || link.relayed ? "slow" : "good";
  return (
    <div className={styles.footer}>
      <span className={styles.peer} title={peer}>
        <span className={styles.dot} data-quality={quality} aria-hidden="true" />
        <span className={styles.peerText}>{peer}</span>
      </span>
      <span className={styles.latency} data-quality={quality} title={t("Connection latency")}>
        {t`RTT ${value} ms`}
      </span>
    </div>
  );
}
