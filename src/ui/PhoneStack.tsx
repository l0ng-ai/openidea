import type { ReactElement, ReactNode } from "react";
import styles from "./PhoneStack.module.css";

/** Keep the list, including its scroll position and filter, behind a phone detail page. */
export function PhoneStack({ children, detail }: { children: ReactNode; detail: ReactElement | null }) {
  return (
    <div className={styles.stack}>
      <div className={styles.list} inert={!!detail} aria-hidden={!!detail}>
        {children}
      </div>
      {detail && (
        <div className={styles.detail} data-phone-detail="">
          {detail}
        </div>
      )}
    </div>
  );
}
