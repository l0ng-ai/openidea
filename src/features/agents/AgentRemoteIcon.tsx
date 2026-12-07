/**
 * Theme-aware 32×32 remote/inlined icon tile for MCP Registry servers and Agent Plugin
 * marketplace entries, falling back cleanly to a monochrome plugin glyph on load errors.
 */
import clsx from "clsx";
import { useState } from "react";
import { Icon } from "@/ui";
import styles from "./AgentRemoteIcon.module.css";

export function AgentRemoteIcon({
  iconUrl,
  iconDarkUrl,
  className,
}: {
  iconUrl?: string | null;
  iconDarkUrl?: string | null;
  className?: string;
}) {
  const [failedLightUrl, setFailedLightUrl] = useState<string | null>(null);
  const [failedDarkUrl, setFailedDarkUrl] = useState<string | null>(null);

  const light = iconUrl && failedLightUrl !== iconUrl ? iconUrl : null;
  const dark = iconDarkUrl && failedDarkUrl !== iconDarkUrl ? iconDarkUrl : null;
  const effLight = light ?? dark;
  const effDark = dark ?? light;

  if (!effLight) {
    return (
      <span className={clsx(styles.iconBox, className)} aria-hidden="true">
        <Icon name="plugin" size={16} className={styles.fallback} />
      </span>
    );
  }

  if (effDark && effDark !== effLight) {
    return (
      <span className={clsx(styles.iconBox, className)} aria-hidden="true">
        <img
          src={effLight}
          alt=""
          width={28}
          height={28}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className={clsx(styles.img, styles.light)}
          onError={() => setFailedLightUrl(effLight)}
        />
        <img
          src={effDark}
          alt=""
          width={28}
          height={28}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className={clsx(styles.img, styles.dark)}
          onError={() => setFailedDarkUrl(effDark)}
        />
      </span>
    );
  }

  return (
    <span className={clsx(styles.iconBox, className)} aria-hidden="true">
      <img
        src={effLight}
        alt=""
        width={28}
        height={28}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        className={styles.img}
        onError={() => {
          if (effLight === iconUrl) setFailedLightUrl(effLight);
          else setFailedDarkUrl(effLight);
        }}
      />
    </span>
  );
}
