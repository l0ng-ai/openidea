import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { create } from "zustand";
import { call, commands } from "@/platform/ipc";
import { useTx } from "@/platform/i18n";
import { Dialog, Input } from "@/ui";
import styles from "./Run.module.css";

/** `host:port` as adb takes it; never an option. */
export const isAddress = (v: string) => /^[^\s:-][^\s]*:\d{1,5}$/.test(v.trim());

const usePairDialog = create<{ open: boolean; onDone: (() => void) | null }>(() => ({ open: false, onDone: null }));

/** Opens Pair Devices Using Wi-Fi; `onDone` runs after a device was paired or connected. */
export function openAndroidPairDialog(onDone?: () => void): void {
  usePairDialog.setState({ open: true, onDone: onDone ?? null });
}

/**
 * Android Studio's "Pair devices using Wi-Fi" (pairing code): `adb pair` with the address and
 * code under Wireless debugging › Pair device with pairing code, then `adb connect` to the
 * address on the Wireless debugging screen. Either half may be left empty.
 */
export function AndroidPairDialog() {
  const open = usePairDialog((s) => s.open);
  return open ? <PairDialog /> : null;
}

function PairDialog() {
  const tx = useTx();
  const [pairing, setPairing] = useState("");
  const [code, setCode] = useState("");
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pairs = code.trim() !== "" || pairing.trim() !== "";
  const pairValid = isAddress(pairing) && /^\d{6}$/.test(code.trim());
  const connectValid = address.trim() === "" || isAddress(address);
  const ready = !busy && (pairs ? pairValid : isAddress(address)) && connectValid;
  // Cancel works while pairing: what adb answers then must not touch a dialog opened since.
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const close = () => usePairDialog.setState({ open: false, onDone: null });

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await call(commands.androidPairWifi(pairs ? pairing.trim() : "", pairs ? code.trim() : "", address.trim()));
      if (!shown.current) return;
      const done = usePairDialog.getState().onDone;
      close();
      done?.();
    } catch (e) {
      // Stays open with what adb said (a wrong code), to try again.
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  const onEnter = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <Dialog
      open
      title={tx("Pair Devices Using Wi-Fi")}
      onClose={close}
      width={460}
      buttons={[
        { label: busy ? tx("Pairing…") : tx("Pair"), role: "default", disabled: !ready, onClick: () => void submit() },
        { label: tx("Cancel"), role: "cancel" },
      ]}
    >
      <div className={styles.dialogBody}>
        <span>{tx("On the device, open Developer options › Wireless debugging › Pair device with pairing code.")}</span>
        <label className={styles.pairField}>
          <span>{tx("Pairing address")}</span>
          <Input autoFocus value={pairing} onChange={(e) => setPairing(e.target.value)} onKeyDown={onEnter} />
        </label>
        <label className={styles.pairField}>
          <span>{tx("Pairing code")}</span>
          <Input
            inputMode="numeric"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={onEnter}
          />
        </label>
        <label className={styles.pairField}>
          <span>{tx("Connect to address")}</span>
          <Input value={address} onChange={(e) => setAddress(e.target.value)} onKeyDown={onEnter} />
        </label>
        <span className={styles.pairHint}>
          {tx(
            "The IP address and port on the Wireless debugging screen. Leave it empty if the device connects by itself.",
          )}
        </span>
        {error && (
          <span role="alert" className={styles.pairError}>
            {error}
          </span>
        )}
      </div>
    </Dialog>
  );
}
