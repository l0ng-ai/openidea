import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import type { RemoteEntry } from "@/platform/ipc";
import { useTx } from "@/platform/i18n";
import { Button, Dialog, Icon, IconButton, Input, T } from "@/ui";
import { useSshMachine } from "../model/sshMachine";
import { parentPath } from "../pages/runTargetsPaths";
import styles from "./SshFolderDialog.module.css";

const UNKNOWN_HOST = /^Unknown SSH host key/;
const NEEDS_SECRET = /^SSH (password|key passphrase) required|passphrase required|^cannot decrypt SSH key/;

export function SshFolderDialog({
  title = "Select Folder on Target",
  sshConfig,
  saveSecret = false,
  initial,
  onClose,
  onChoose,
}: {
  title?: string;
  sshConfig: string;
  /** Whether a password or passphrase entered here is also saved. */
  saveSecret?: boolean;
  initial: string;
  onClose: () => void;
  onChoose: (path: string) => void;
}) {
  const tx = useTx();
  const machine = useSshMachine();
  const [path, setPath] = useState(initial || "~");
  const [pathText, setPathText] = useState(initial || "~");
  const [entries, setEntries] = useState<RemoteEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [secret, setSecret] = useState("");
  // The listed folder; `path` may then switch to its absolute form without listing again.
  const [request, setRequest] = useState(() => ({ path: initial || "~" }));

  useEffect(() => {
    let live = true;
    machine.list(sshConfig, request.path).then(
      (list) => {
        if (!live) return;
        setEntries(list.filter((e) => e.isDir).sort((a, b) => a.name.localeCompare(b.name)));
        // `~` and relative paths become absolute once an entry tells where they are.
        const absolute = list[0] ? parentPath(list[0].path) : null;
        if (absolute && absolute !== request.path) {
          setPath(absolute);
          setPathText(absolute);
        }
      },
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [machine, sshConfig, request]);

  const go = useCallback((next: string) => {
    setEntries(null);
    setError(null);
    setSelected(null);
    setPath(next);
    setPathText(next);
    setRequest({ path: next });
  }, []);
  const retry = () => go(path);
  const trust = async () => {
    try {
      await machine.trustHost(sshConfig);
      retry();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const sendSecret = async () => {
    await machine.setSecret(sshConfig, secret, saveSecret);
    setSecret("");
    retry();
  };
  const parent = parentPath(path);
  const chosen = selected ?? path;

  return (
    <Dialog
      open
      title={title}
      onClose={onClose}
      width={520}
      buttons={[
        { label: "OK", role: "default", disabled: !!error || entries === null, onClick: () => onChoose(chosen) },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.browser}>
        <div className={styles.browserPath}>
          <IconButton
            icon="arrow-up"
            size="small"
            title="Parent Folder"
            disabled={!parent}
            onClick={() => parent && go(parent)}
          />
          <Input
            mono
            className={styles.pathInput}
            aria-label="Remote path"
            value={pathText}
            onChange={(e) => setPathText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && pathText.trim()) {
                e.preventDefault();
                go(pathText.trim());
              }
            }}
          />
          <IconButton icon="refresh" size="small" title="Refresh" onClick={retry} />
        </div>
        <div className={styles.browserList} role="listbox" aria-label={tx("Remote folders")}>
          {error ? (
            <div className={styles.browserError} role="alert">
              <span>{error}</span>
              {UNKNOWN_HOST.test(error) && (
                <span>
                  <Button size="small" onClick={() => void trust()}>
                    Trust Host
                  </Button>
                </span>
              )}
              {NEEDS_SECRET.test(error) && (
                <span className={styles.browserAuth}>
                  <Input
                    type="password"
                    aria-label="Password or passphrase"
                    placeholder={tx("Password or passphrase")}
                    value={secret}
                    onChange={(e) => setSecret(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && void sendSecret()}
                  />
                  <Button size="small" onClick={() => void sendSecret()}>
                    Connect
                  </Button>
                </span>
              )}
            </div>
          ) : entries === null ? (
            <div className={styles.browserStatus}>
              <T>Loading…</T>
            </div>
          ) : entries.length === 0 ? (
            <div className={styles.browserStatus}>
              <T>No subfolders</T>
            </div>
          ) : (
            entries.map((e) => (
              <button
                key={e.path}
                type="button"
                role="option"
                aria-selected={selected === e.path}
                className={clsx(styles.browserRow, selected === e.path && styles.browserRowSelected)}
                onClick={() => setSelected(e.path)}
                onDoubleClick={() => go(e.path)}
              >
                <Icon name="folder" size={14} />
                <span>{e.name}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </Dialog>
  );
}
