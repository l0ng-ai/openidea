import { useCallback, useState, type MouseEvent } from "react";
import { useRowHeight } from "@/ui/density";
import { editorService } from "@/workbench/contributions";
import { tx } from "@/platform/i18n";
import { isImeKey } from "@/platform/ime";
import { Button, EmptyState, Icon, IconButton, List, SearchField, Select, T } from "@/ui";
import { nameWithOwner, repositoryKey, useGhRepository, type GHConnection } from "../data/repository";
import { GithubConnectionGate } from "../toolwindow/GithubConnectionGate";
import { issueList, type IssueRow, type IssueStateFilter } from "./api";
import { issueInput } from "./input";
import { usePages } from "./usePages";
import styles from "./Issues.module.css";

const issueKey = (item: IssueRow) => item.number;

export function IssuesToolWindow() {
  const connection = useGhRepository((s) => s.connection);
  return (
    <GithubConnectionGate issues>
      {connection && (
        <IssuesList
          key={repositoryKey(connection.coordinates) + connection.currentUser.login}
          connection={connection}
        />
      )}
    </GithubConnectionGate>
  );
}

function IssuesList({ connection }: { connection: GHConnection }) {
  const [text, setText] = useState("");
  const [term, setTerm] = useState("");
  const [state, setState] = useState<IssueStateFilter>("OPEN");
  const [mine, setMine] = useState(false);
  const [selectedNumber, setSelectedNumber] = useState<number | null>(null);
  const fetchPage = useCallback(
    (cursor: string | null) =>
      issueList(connection.coordinates, term, state, mine ? connection.currentUser.login : null, cursor),
    [connection, term, state, mine],
  );
  const page = usePages(fetchPage, issueKey);
  const rowHeight = useRowHeight(44);
  const exact = /^#\d+$/.test(term);
  const activeIndex = page.items.length
    ? Math.max(
        0,
        page.items.findIndex((i) => i.number === selectedNumber),
      )
    : -1;
  return (
    <div className={styles.panel}>
      <div className={styles.toolbar}>
        <span className={styles.repo} title={nameWithOwner(connection.coordinates)}>
          {nameWithOwner(connection.coordinates)}
        </span>
        <IconButton icon="plus" action="github.issue.create" size="small" />
        <IconButton title="Refresh" icon="refresh" size="small" onClick={() => void page.refresh()} />
      </div>
      <SearchField
        value={text}
        aria-label="Search issues"
        placeholder="Title or #number"
        onChange={(v) => {
          setText(v);
          if (!v.trim()) setTerm("");
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !isImeKey(e.nativeEvent)) setTerm(text.trim());
        }}
      />
      <div className={styles.filters}>
        <Select<IssueStateFilter>
          aria-label="Issue state"
          variant="chip"
          value={state}
          disabled={exact}
          options={[
            { value: "OPEN", label: "Open" },
            { value: "CLOSED", label: "Closed" },
            { value: "ALL", label: "All" },
          ]}
          onChange={setState}
        />
        <Button size="small" variant="ghost" aria-pressed={mine} disabled={exact} onClick={() => setMine((v) => !v)}>
          {mine && <Icon name="check" size={12} />}
          <T>Assigned to me</T>
        </Button>
      </div>
      <List
        rowHeight={rowHeight}
        items={page.items}
        getKey={(i) => String(i.number)}
        activeIndex={activeIndex}
        onActiveChange={(i) => setSelectedNumber(page.items[i]?.number ?? null)}
        className={styles.list}
        aria-label="GitHub Issues"
        onActivate={(row, _i, event) => {
          if (event.type === "click" && (event as MouseEvent).detail !== 2) return;
          void editorService().openInput(issueInput(repositoryKey(connection.coordinates), row), { focus: true });
        }}
        renderItem={(row) => (
          <span className={styles.row} title={row.title}>
            <Icon name={row.state === "OPEN" ? "issue-open" : "issue-closed"} size={16} />
            <span className={styles.subject}>
              <span className={styles.number}>#{row.number}</span> {row.title}
            </span>
          </span>
        )}
        empty={page.error ? null : <EmptyState title={page.loading ? "Loading…" : "No matching issues"} />}
      />
      {page.error && (
        <div className={styles.error} role="alert">
          {page.error}
        </div>
      )}
      {(page.next || page.error) && (
        <Button size="small" disabled={page.loading} onClick={() => void page.more()}>
          {tx(page.error ? "Retry" : "Load more")}
        </Button>
      )}
    </div>
  );
}
