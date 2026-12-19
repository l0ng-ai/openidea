import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Dialog, IconButton, Input, T } from "@/ui";
import { call, commands, nextRequestId, type RedisEdit, type RedisKeyInfo, type RedisValue } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { confirm } from "@/workbench/messages";
import { closeDialog, sourceById } from "./store";
import styles from "./Database.module.css";

function formatTtl(ttlMs: number | null): string {
  if (ttlMs == null) return "—";
  if (ttlMs < 0) return "persistent";
  if (ttlMs < 1000) return `${ttlMs} ms`;
  return `${Math.ceil(ttlMs / 1000)} s`;
}

function valueText(value: RedisValue | null): string {
  if (!value) return "";
  if (value.kind === "string") return value.value;
  if (value.kind === "unsupported") return "Unsupported Redis type";
  return value.items.map((item) => (item.field ? `${item.field}\t${item.value}` : item.value)).join("\n");
}

export function RedisBrowser({ id }: { id: string }) {
  const readOnly = !!sourceById(id)?.readOnly;
  const [pattern, setPattern] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [keys, setKeys] = useState<RedisKeyInfo[]>([]);
  const [cursor, setCursor] = useState("0");
  const [selected, setSelected] = useState<RedisKeyInfo | null>(null);
  const [value, setValue] = useState<RedisValue | null>(null);
  const [draft, setDraft] = useState("");
  const [command, setCommand] = useState("");
  const [commandOutput, setCommandOutput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [commandBusy, setCommandBusy] = useState(false);
  const request = useMemo(() => nextRequestId(), []);

  const scan = useCallback(
    async (reset = false) => {
      setLoading(true);
      setError(null);
      const next = reset ? "0" : cursor;
      try {
        const page = await call(
          commands.dbRedisScan(request, id, next, pattern.trim() || null, 100, typeFilter || null),
        );
        setKeys((old) => (reset ? page.keys : [...old, ...page.keys]));
        setCursor(page.cursor);
        if (reset) {
          setSelected(null);
          setValue(null);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [cursor, id, pattern, request, typeFilter],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => void scan(true), 0);
    return () => {
      window.clearTimeout(timer);
      void commands.cancelRequest(request).catch(() => {});
    };
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  const selectKey = async (info: RedisKeyInfo) => {
    setSelected(info);
    setValue(null);
    setError(null);
    try {
      const next = await call(commands.dbRedisValue(request, id, info.key, "0", 100));
      setValue(next);
      setDraft(valueText(next));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const edit = async (edit: RedisEdit) => {
    if (!selected || readOnly) return;
    setError(null);
    try {
      await call(commands.dbRedisEdit(id, selected.key, edit));
      await scan(true);
      if (edit.kind === "delete") {
        setSelected(null);
        setValue(null);
      } else {
        const current = keys.find((key) => key.key.text === selected.key.text && key.key.hex === selected.key.hex);
        if (current) await selectKey(current);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const saveValue = async () => {
    if (!selected || value?.kind !== "string") return;
    await edit({ kind: "update", original: value.value, value: draft });
  };

  const runCommand = async (confirmed = false) => {
    if (!command.trim()) return;
    setCommandBusy(true);
    setError(null);
    try {
      const result = await call(commands.dbRedisCommand(request, id, command, confirmed));
      if (result.kind === "confirm") {
        if (await confirm({ title: "Confirm Redis command", message: tx`Run ${command}?`, ok: "Execute" }))
          await runCommand(true);
      } else {
        setCommandOutput(result.text + (result.truncated ? "\n… output truncated" : ""));
        await scan(true);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCommandBusy(false);
    }
  };

  const keyRows = keys.map((info) => (
    <button
      type="button"
      key={`${info.key.hex ? "hex:" : "text:"}${info.key.text}`}
      className={styles.redisKeyRow}
      data-selected={selected?.key.text === info.key.text && selected.key.hex === info.key.hex ? "" : undefined}
      onClick={() => void selectKey(info)}
    >
      <span className={styles.redisKeyName}>{info.key.text}</span>
      <span className={styles.redisKeyType}>{info.kind}</span>
      <span className={styles.redisKeyTtl}>{formatTtl(info.ttlMs)}</span>
    </button>
  ));

  return (
    <Dialog
      open
      onClose={closeDialog}
      title={tx("Redis Keys")}
      width={960}
      minWidth={720}
      minHeight={520}
      resizable="both"
    >
      <div className={styles.redisBrowser}>
        <div className={styles.redisToolbar}>
          <Input value={pattern} placeholder={tx("Pattern, e.g. app:*")} onChange={(e) => setPattern(e.target.value)} />
          <Input value={typeFilter} placeholder={tx("Type")} onChange={(e) => setTypeFilter(e.target.value)} />
          <Button size="small" onClick={() => void scan(true)} disabled={loading}>
            <T>Refresh</T>
          </Button>
          <span className={styles.spacer} />
          <IconButton icon="close" title="Close" size="small" onClick={closeDialog} />
        </div>
        <div className={styles.redisBody}>
          <div className={styles.redisKeyList} aria-label="Redis keys">
            <div className={styles.redisKeyHeader}>
              <span>
                <T>Key</T>
              </span>
              <span>
                <T>Type</T>
              </span>
              <span>
                <T>TTL</T>
              </span>
            </div>
            {keyRows}
            {!loading && cursor !== "0" && (
              <Button size="small" onClick={() => void scan()}>
                <T>Load more</T>
              </Button>
            )}
            {loading && (
              <span className={styles.formHint}>
                <T>Loading…</T>
              </span>
            )}
            {!loading && !keys.length && (
              <span className={styles.formHint}>
                <T>No keys found</T>
              </span>
            )}
          </div>
          <div className={styles.redisValuePane}>
            {selected ? (
              <>
                <div className={styles.redisValueHeader}>
                  <strong>{selected.key.text}</strong>
                  <span>{selected.kind}</span>
                </div>
                {value?.kind === "string" ? (
                  <textarea
                    className={styles.redisValueEditor}
                    value={draft}
                    readOnly={readOnly}
                    onChange={(e) => setDraft(e.target.value)}
                  />
                ) : (
                  <pre className={styles.redisValueOutput}>{valueText(value) || "Loading…"}</pre>
                )}
                {value?.kind === "string" && (
                  <Button size="small" onClick={() => void saveValue()} disabled={readOnly || draft === value.value}>
                    <T>Save value</T>
                  </Button>
                )}
                <div className={styles.redisActions}>
                  <Button size="small" disabled={readOnly} onClick={() => void edit({ kind: "persist" })}>
                    <T>Persist</T>
                  </Button>
                  <Button size="small" disabled={readOnly} onClick={() => void edit({ kind: "delete" })}>
                    <T>Delete</T>
                  </Button>
                </div>
              </>
            ) : (
              <span className={styles.formHint}>
                <T>Select a key to inspect it.</T>
              </span>
            )}
          </div>
        </div>
        <div className={styles.redisCommandBar}>
          <Input
            mono
            value={command}
            placeholder={tx("Redis command")}
            onChange={(e) => setCommand(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void runCommand();
            }}
          />
          <Button size="small" onClick={() => void runCommand()} disabled={commandBusy || !command.trim()}>
            <T>Execute</T>
          </Button>
        </div>
        {commandOutput && <pre className={styles.redisCommandOutput}>{commandOutput}</pre>}
        {error && <pre className={styles.error}>{error}</pre>}
      </div>
    </Dialog>
  );
}
