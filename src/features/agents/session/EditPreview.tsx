import type { AgentDiffPreview } from "@/bindings";
import { editorsFor } from "@/editor/api";
import { highlightTokens, languageForPath, type CodeToken } from "@/editor/lsp/markdown";
import { useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { tokenSpans } from "@/ui/tokenSpans";
import clsx from "clsx";
import { useEffect, useMemo, useState } from "react";
import { openPathLink } from "../Markdown";
import styles from "../Session.module.css";

interface Row {
  prefix: string;
  text: string;
  number: number;
  target: number;
  hunk: number;
  offset: number;
}

const VISIBLE_LINES = 7;

export function parsePreview(patch: string) {
  const rows: Row[] = [];
  let old = 0;
  let next = 0;
  let hunk = -1;
  let source = "";
  for (const line of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      old = Number(header[1]);
      next = Number(header[2]);
      hunk++;
      continue;
    }
    if (hunk < 0 || !/^[+ -]/.test(line)) continue;
    const prefix = line[0]!;
    const text = line.slice(1);
    rows.push({
      prefix,
      text,
      number: prefix === "-" ? old : next,
      target: Math.max(0, next - 1),
      hunk,
      offset: source.length,
    });
    if (prefix !== "+") old++;
    if (prefix !== "-") next++;
    source += text + "\n";
  }
  return { rows, source };
}

/** A fragment's lines are relative to the replacement. Resolve them only on click and only for a unique match. */
export function fragmentLine(text: string, rows: Row[], row: Row) {
  const after = rows.filter((r) => r.hunk === row.hunk && r.prefix !== "-");
  const needle = after.map((r) => r.text).join("\n");
  if (!needle.trim()) return;
  const start = text.indexOf(needle);
  if (start < 0 || text.indexOf(needle, start + 1) >= 0) return;
  const first = text.slice(0, start).split("\n").length - 1;
  return first + Math.max(0, Math.min(after.length - 1, row.target - after[0]!.target));
}

async function locate(path: string, rows: Row[], row: Row) {
  try {
    const doc = editorsFor(path)[0]?.view.state.doc;
    if (doc && doc.length > 1024 * 1024) return;
    if (doc) return fragmentLine(doc.toString(), rows, row);
    const probe = await call(commands.fsProbe(path));
    if (probe.binary || probe.size > 1024 * 1024) return;
    return fragmentLine((await call(commands.fsReadText(path))).replace(/\r\n?/g, "\n"), rows, row);
  } catch {
    return;
  }
}

export function EditPreview({
  preview,
  path,
  openDiff,
  deleted,
}: {
  preview: AgentDiffPreview;
  path: string;
  openDiff: () => void;
  deleted: boolean;
}) {
  const tx = useTx();
  const { rows, source } = useMemo(() => parsePreview(preview.patch), [preview.patch]);
  const [expanded, setExpanded] = useState(false);
  const [colors, setColors] = useState<{ source: string; tokens: CodeToken[] } | null>(null);
  useEffect(() => {
    let active = true;
    void highlightTokens(source, languageForPath(path)).then((tokens) => {
      if (active && tokens.length) setColors({ source, tokens });
    });
    return () => {
      active = false;
    };
  }, [source, path]);
  const tokens = colors?.source === source ? colors.tokens : null;
  const open = (row: Row) => {
    if (deleted) return openDiff();
    if (preview.numbered) return openPathLink({ path, line: row.target });
    void locate(path, rows, row).then((line) => openPathLink({ path, line }));
  };
  const changed = rows.findIndex((r) => r.prefix !== " ");
  const start = expanded ? 0 : Math.max(0, Math.min(changed - 1, rows.length - VISIBLE_LINES));
  const visible = expanded ? rows : rows.slice(start, start + VISIBLE_LINES);
  return (
    <>
      <div className={styles.inlineDiff}>
        <div className={styles.previewLines}>
          {visible.map((row, i) => {
            const hunkLine = row.target + 1;
            return (
              <button
                type="button"
                key={row.offset}
                className={clsx(
                  styles.previewLine,
                  row.prefix === "+" && styles.inlineDiffAdd,
                  row.prefix === "-" && styles.inlineDiffDel,
                  i > 0 && visible[i - 1]?.hunk !== row.hunk && styles.previewGap,
                )}
                title={deleted ? tx("Open Diff") : preview.numbered ? tx`Open at line ${hunkLine}` : path}
                onClick={() => open(row)}
              >
                {preview.numbered && <span className={styles.previewNumber}>{row.number}</span>}
                <span className={styles.previewSign}>{row.prefix}</span>
                <span>{tokenSpans(source, row.offset, row.offset + row.text.length, tokens)}</span>
              </button>
            );
          })}
        </div>
      </div>
      {(rows.length > VISIBLE_LINES || preview.truncated) && (
        <div className={styles.previewFooter}>
          {rows.length > VISIBLE_LINES && (
            <button type="button" onClick={() => setExpanded(!expanded)}>
              {expanded ? tx("Show less") : tx("Show more")}
            </button>
          )}
          {preview.truncated && <span>{tx("truncated")}</span>}
          {preview.truncated && (
            <button type="button" onClick={openDiff}>
              {tx("Open Diff")}
            </button>
          )}
        </div>
      )}
    </>
  );
}
