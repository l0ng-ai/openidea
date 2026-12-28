import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import clsx from "clsx";
import { useTx } from "@/platform/i18n";
import { Icon, pointerRests, Popup } from "@/ui";
import type { CompletionPopupState } from "./commandCompletion";
import type { TerminalSession } from "./session";
import styles from "./CompletionPopup.module.css";

const ICONS = {
  command: "terminal",
  directory: "folder",
  file: "file",
  argument: "terminal",
  history: "clock",
} as const;

/** The command completion popup of a terminal pane. Focus stays in the terminal, which gets the keys (keys.ts). */
export function CompletionPopup({ session }: { session: TerminalSession | undefined }) {
  return session ? <SessionCompletionPopup session={session} /> : null;
}

function SessionCompletionPopup({ session }: { session: TerminalSession }) {
  const { completion } = session;
  const state = useSyncExternalStore(completion.subscribe, completion.getState);
  // Its place on screen is gone with the focus or the scroll position.
  useEffect(() => {
    const close = () => completion.close();
    session.host.addEventListener("focusout", close);
    session.host.addEventListener("wheel", close, { passive: true });
    return () => {
      session.host.removeEventListener("focusout", close);
      session.host.removeEventListener("wheel", close);
      close();
    };
  }, [session, completion]);
  return state && <List session={session} state={state} />;
}

function List({ session, state }: { session: TerminalSession; state: CompletionPopupState }) {
  const tx = useTx();
  const { completion } = session;
  const list = useRef<HTMLDivElement>(null);
  const { items, index } = state;
  const { x, y } = state.anchor;
  const anchor = useMemo(() => ({ getBoundingClientRect: () => session.cellRect(x, y) }), [session, x, y]);

  useEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: "nearest" });
  }, [index, items]);

  return (
    <Popup
      open
      anchor={anchor}
      placement="bottom-start"
      autoFocus={false}
      restoreFocus={false}
      onClose={() => completion.close()}
      className={styles.popup}
    >
      <div ref={list} className={styles.list} role="listbox" aria-label={tx("Completions")}>
        {items.map(({ name, kind, description }, i) => (
          <div
            key={`${kind} ${name}`}
            role="option"
            aria-selected={i === index}
            className={clsx(styles.item, i === index && styles.active)}
            onMouseDown={(e) => e.preventDefault()}
            onMouseMove={(e) => i !== index && !pointerRests(e) && completion.select(i)}
            onClick={() => completion.accept(i)}
          >
            <Icon name={ICONS[kind]} size={16} />
            <span className={styles.label}>{kind === "directory" ? `${name}/` : name}</span>
            {description && <span className={styles.description}>{description}</span>}
          </div>
        ))}
      </div>
    </Popup>
  );
}
