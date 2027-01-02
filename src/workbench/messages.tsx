/**
 * Messages (IDEA's `Messages` / `MessageDialogBuilder`): promise-based alert
 * dialogs for confirmations, questions and errors, shared by every feature.
 *
 *   const { button, checked } = await ask({ title, body, buttons, checkbox });
 *   if (await confirm({ title: "Delete", message: "Delete x?", ok: "Delete" })) …
 *   await showError("Cannot rebase", e.message);
 *
 * `MessagesHost` (rendered by `OverlayHost`) shows them, newest on top.
 */
import { useState, type ReactNode } from "react";
import { create } from "zustand";
import { t, VerbatimTextContext } from "@/platform/i18n";
import { Checkbox, Dialog, Given, selectableText, type DialogButton, type MessageIconKind } from "@/ui";
import styles from "./messages.module.css";

export interface MessageButton {
  id: string;
  label: string;
  /** The default button (Enter); at most one. */
  primary?: boolean;
}

export interface MessageRequest {
  title: string;
  body: ReactNode;
  /** Declaration order (IDEA `createActions`); the dialog orders them per platform. */
  buttons: MessageButton[];
  /** Adds a Cancel button (id `cancel`) unless one is declared. Default true. */
  cancel?: boolean;
  /** Initially focus Cancel. */
  focusCancel?: boolean;
  /** "Don't ask again" and similar, shown under the text. */
  checkbox?: string;
  /** Initial state of `checkbox` (default unchecked). */
  checked?: boolean;
  /** Closes the dialog from outside (work finished meanwhile): resolves with button `dismissed`. */
  signal?: AbortSignal;
  /** Defaults to `question`. */
  icon?: MessageIconKind;
  /** A form body, or the compact single-action message layout. */
  presentation?: "form" | "message";
  width?: number;
  /** Title, text and labels come from outside the IDE (a plugin) and are shown as written. */
  verbatim?: boolean;
}

export interface MessageResult {
  /** The chosen button's id; `cancel` for Escape and the Cancel button. */
  button: string;
  checked: boolean;
}

export type Ask = (request: MessageRequest) => Promise<MessageResult>;

interface Pending extends MessageRequest {
  id: number;
  resolve: (r: MessageResult) => void;
}

const useMessages = create<{ stack: Pending[] }>(() => ({ stack: [] }));
let seq = 0;

/** Shows a message dialog; resolves with the chosen button. */
export const ask: Ask = (request) =>
  new Promise((resolve) => {
    const id = ++seq;
    let settled = false;
    const finish = (r: MessageResult) => {
      if (settled) return;
      settled = true;
      request.signal?.removeEventListener("abort", onAbort);
      useMessages.setState((st) => ({ stack: st.stack.filter((m) => m.id !== id) }));
      resolve(r);
    };
    const onAbort = () => finish({ button: "dismissed", checked: !!request.checked });
    if (request.signal?.aborted) return onAbort();
    request.signal?.addEventListener("abort", onAbort);
    useMessages.setState((s) => ({ stack: [...s.stack, { ...request, id, resolve: finish }] }));
  });

export interface ConfirmOptions {
  title: string;
  message: ReactNode;
  /** Label of the default button. */
  ok: string;
  focusCancel?: boolean;
  icon?: MessageIconKind;
  presentation?: MessageRequest["presentation"];
  checkbox?: string;
  /** Initial state of `checkbox`. */
  checked?: boolean;
  /** Closes the dialog as cancelled when aborted. */
  signal?: AbortSignal;
  /** Title, text and labels come from outside the IDE (a plugin) and are shown as written. */
  verbatim?: boolean;
}

/** OK / Cancel question; resolves `null` when cancelled, else the checkbox state. */
export async function confirmChecked(opts: ConfirmOptions): Promise<{ checked: boolean } | null> {
  const r = await ask({
    title: opts.title,
    body: opts.message,
    icon: opts.icon,
    presentation: opts.presentation,
    focusCancel: opts.focusCancel,
    checkbox: opts.checkbox,
    checked: opts.checked,
    buttons: [{ id: "ok", label: opts.ok, primary: true }],
    signal: opts.signal,
    verbatim: opts.verbatim,
  });
  return r.button === "ok" ? { checked: r.checked } : null;
}

/** OK / Cancel question; resolves true for OK. */
export async function confirm(opts: Omit<ConfirmOptions, "checkbox" | "checked">): Promise<boolean> {
  return (await confirmChecked(opts)) !== null;
}

/** IDEA's `Messages.showErrorDialog`: the error and an OK button. */
export async function showError(title: string, message: ReactNode): Promise<void> {
  await ask({
    title,
    body: message,
    icon: "error",
    cancel: false,
    buttons: [{ id: "ok", label: "OK", primary: true }],
  });
}

export function MessagesHost() {
  const stack = useMessages((s) => s.stack);
  return (
    <>
      {stack.map((m) => (
        <MessageDialog key={m.id} message={m} />
      ))}
    </>
  );
}

function MessageDialog({ message }: { message: Pending }) {
  const [checked, setChecked] = useState(!!message.checked);
  const done = (button: string) => message.resolve({ button, checked });
  const declared: DialogButton[] = message.buttons.map((b) => ({
    label: b.label,
    role: b.primary ? "default" : b.id === "cancel" ? "cancel" : "extra",
    autoFocus: message.focusCancel ? b.id === "cancel" : b.primary,
    onClick: () => done(b.id),
  }));
  const withCancel = message.cancel !== false && !message.buttons.some((b) => b.id === "cancel");
  const form = message.presentation === "form";
  const checkbox = message.checkbox && <Checkbox checked={checked} onChange={setChecked} label={message.checkbox} />;
  return (
    <VerbatimTextContext.Provider value={!!message.verbatim}>
      <Dialog
        open
        blockWorkbenchShortcuts
        onClose={() => done("cancel")}
        title={message.title}
        icon={form ? undefined : (message.icon ?? "question")}
        variant={message.presentation === "message" ? "message" : undefined}
        width={message.width ?? (message.presentation === "message" ? undefined : 460)}
        footerStart={!form && checkbox}
        buttons={
          withCancel
            ? [...declared, { label: t("common.cancel"), role: "cancel", autoFocus: message.focusCancel }]
            : declared
        }
      >
        {form ? (
          <div className={styles.form}>
            <div className={selectableText}>
              {typeof message.body === "string" ? <Given>{message.body}</Given> : message.body}
            </div>
            {checkbox}
          </div>
        ) : (
          message.body
        )}
      </Dialog>
    </VerbatimTextContext.Provider>
  );
}
