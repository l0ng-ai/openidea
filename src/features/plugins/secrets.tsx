/**
 * `[[contributes.secrets]]` on the plugin details page: a password field per
 * declared secret. Values go to the backend's secret store (the macOS
 * Keychain in the desktop app) and never come back to the UI; plugins use
 * them only as `{{secret:<name>}}` placeholders in `net` request headers.
 */
import { useCallback, useEffect, useState } from "react";
import type { PluginInfo, PluginSecretState } from "@/bindings";
import { tx } from "@/platform/i18n";
import { Badge, Button, Input, T } from "@/ui";
import { pluginsBackend } from "./backend";
import { usePluginT } from "./pluginText";
import type { UiItem } from "./projection";
import styles from "./PluginsPage.module.css";

export interface SecretDecl {
  name: string;
  label: string;
  description?: string | null;
}

function SecretRow({
  plugin,
  decl,
  isSet,
  onChanged,
}: {
  plugin: PluginInfo;
  decl: SecretDecl;
  isSet: boolean;
  onChanged: () => void;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (v: string | null) => {
    setBusy(true);
    setError(null);
    try {
      await pluginsBackend().setSecret(plugin.id, decl.name, v);
      setValue("");
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className={styles.secretRow}>
      <div className={styles.secretInfo}>
        <span title={decl.description ?? undefined}>{decl.label}</span>
        <Badge className={styles.secretStatus} tone={isSet ? "success" : "neutral"}>
          {isSet ? tx("Stored") : tx("Not set")}
        </Badge>
      </div>
      <div className={styles.secretControls}>
        <Input
          type="password"
          value={value}
          disabled={busy}
          placeholder={isSet ? "Replace…" : "Value"}
          aria-label={tx`Value of ${decl.label}`}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            if (value && !e.repeat) void save(value);
          }}
        />
        <div className={styles.secretActions}>
          <Button size="small" variant="ghost" disabled={busy || !value} onClick={() => void save(value)}>
            <T>Save</T>
          </Button>
          {isSet && (
            <Button
              size="small"
              variant="ghost"
              disabled={busy}
              onClick={() => void save(null)}
              aria-label={tx`Remove ${decl.label}`}
            >
              <T>Remove</T>
            </Button>
          )}
        </div>
      </div>
      {error && (
        <span className={styles.error} role="alert">
          {error}
        </span>
      )}
    </li>
  );
}

export function SecretsDetails({ plugin, items }: { plugin: PluginInfo; items: UiItem<SecretDecl>[] }) {
  const [state, setState] = useState<PluginSecretState[]>([]);
  const refresh = useCallback(() => {
    pluginsBackend()
      .secrets(plugin.id)
      .then(setState, () => setState([]));
  }, [plugin.id]);
  useEffect(refresh, [refresh]);
  return (
    <>
      <ul className={styles.items} aria-label={tx("Secrets")}>
        {items.map(({ decl }) => (
          <SecretRow
            key={decl.name}
            plugin={plugin}
            decl={decl}
            isSet={state.some((s) => s.name === decl.name && s.set)}
            onChanged={refresh}
          />
        ))}
      </ul>
      <div className={styles.muted}>
        <T>The plugin can only send these with its network requests; it cannot read them.</T>
      </div>
    </>
  );
}

export interface SecretGroupDecl {
  name: string;
  label: string;
  description?: string | null;
}

/**
 * Settings › Plugins, a plugin's `secretGroups` point: one collapsible row
 * per group, listing the entries the plugin stored so far. Entries are
 * write-only and removed one by one.
 */
export function SecretGroupDetails({ plugin, items }: { plugin: PluginInfo; items: UiItem<SecretGroupDecl>[] }) {
  const [state, setState] = useState<PluginSecretState[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(() => {
    pluginsBackend()
      .secrets(plugin.id)
      .then(setState, () => setState([]));
  }, [plugin.id]);
  useEffect(refresh, [refresh]);
  const t = usePluginT(plugin.id);

  const remove = async (name: string) => {
    setBusy(name);
    setError(null);
    const result = await pluginsBackend()
      .setSecret(plugin.id, name, null)
      .then(
        () => true,
        (e: unknown) => e,
      );
    setBusy(null);
    if (result === true) {
      refresh();
    } else {
      setError(typeof result === "string" ? result : tx("Could not remove the entry."));
    }
  };

  if (!items.length) return null;
  return (
    <>
      <ul className={styles.items} aria-label={tx("Secret groups")}>
        {items.map(({ decl }) => {
          const prefix = `${decl.name}/`;
          const entries = state
            .filter((s) => s.set && s.name.startsWith(prefix))
            .map((s) => s.name.slice(prefix.length));
          return (
            <li key={decl.name} className={styles.secretGroup}>
              <details>
                <summary className={styles.secretGroupSummary}>
                  <span title={decl.description ?? undefined}>{t(decl.label)}</span>
                  <Badge tone="neutral">
                    {entries.length} {entries.length === 1 ? <T>entry</T> : <T>entries</T>}
                  </Badge>
                </summary>
                {decl.description && <p className={styles.description}>{t(decl.description)}</p>}
                {entries.length === 0 ? (
                  <div className={styles.muted}>
                    <T>Nothing saved yet.</T>
                  </div>
                ) : (
                  <ul className={styles.secretGroupEntries}>
                    {entries.map((entry) => (
                      <li key={entry} className={styles.secretRow}>
                        <div className={styles.secretInfo}>
                          <span>{entry}</span>
                        </div>
                        <div className={styles.secretControls}>
                          <Button
                            size="small"
                            variant="ghost"
                            disabled={busy !== null}
                            aria-label={tx`Remove ${entry}`}
                            onClick={() => void remove(`${decl.name}/${entry}`)}
                          >
                            {busy === `${decl.name}/${entry}` ? tx("Removing…") : <T>Remove</T>}
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </details>
            </li>
          );
        })}
      </ul>
      <div className={styles.muted}>
        <T>The plugin can only send these with its network requests; it cannot read them.</T>
      </div>
      {error && (
        <span className={styles.error} role="alert">
          {error}
        </span>
      )}
    </>
  );
}
