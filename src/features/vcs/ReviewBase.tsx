import { useCallback, useEffect, useId, useMemo, useState } from "react";
import type { Branch, ReviewSummary } from "@/bindings";
import { tx, txTemplate } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { Button, Icon, List, listNavigate, PickerPopup, SearchField } from "@/ui";
import { fileCount } from "./model";
import { errorMessage } from "./ops";
import { requestReview, type ReviewRoot } from "./reviewStore";
import { revisionItems } from "./RevisionChooser";
import { branchLines, repoName } from "./store";
import styles from "./ReviewChanges.module.css";

function BaseCount({ root, base }: { root: ReviewRoot; base: string }) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const { repo, summary } = root;
  useEffect(() => {
    let cancelPage: (() => void) | undefined;
    const fail = (e: unknown) => setError(errorMessage(e));
    const show = (result: ReviewSummary) => {
      const showCount = (count: number) =>
        setText([count === 1 ? tx("1 commit") : tx`${count} commits`, fileCount(result.total)].join(", "));
      const { head, mergeBase } = result;
      if (!head || !mergeBase) return showCount(0);
      cancelPage = requestReview(
        (id) => call(commands.vcsReviewCommits(repo, { tip: head, exclude: [mergeBase] }, 0, id)),
        (page) => showCount(page.total),
        fail,
        true,
      );
    };
    const cancel =
      summary?.base === base
        ? show(summary)
        : requestReview(
            (id) => call(commands.vcsReviewSummary(repo, { kind: "all", base }, "count", id)),
            show,
            fail,
            true,
          );
    return () => {
      cancel?.();
      cancelPage?.();
    };
  }, [repo, base, summary]);
  return (
    <span className={styles.meta} title={error ? txTemplate(error) : text}>
      {error ? txTemplate(error) : text}
    </span>
  );
}

export function ReviewBase({
  root,
  anchor,
  close,
  choose,
}: {
  root: ReviewRoot;
  anchor: HTMLElement;
  close: () => void;
  choose: (name: string) => void;
}) {
  const [branches, setBranches] = useState<Branch[]>();
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const [mounted, setMounted] = useState(false);
  // A wheel scroll can unmount the active option without changing the index.
  const activeOption = useCallback((node: HTMLSpanElement | null) => setMounted(node !== null), []);
  const [generation, setGeneration] = useState(0);
  const { repo } = root;
  const name = repoName(repo);
  useEffect(() => {
    let live = true;
    void branchLines(repo).then(
      (value) => {
        if (live) setBranches(value);
      },
      (e) => {
        if (live) setError(errorMessage(e));
      },
    );
    return () => {
      live = false;
    };
  }, [repo, generation]);
  const items = useMemo(
    () => revisionItems([{ root: repo, branches: branches ?? [], tags: [] }], query, true),
    [repo, branches, query],
  );
  const index = Math.min(active, items.length - 1);
  return (
    <PickerPopup
      open
      anchor={anchor}
      aria-label={tx`Choose base branch for ${name}`}
      onClose={close}
      className={styles.popup}
    >
      <SearchField
        role="combobox"
        aria-expanded={!error}
        aria-autocomplete="list"
        aria-controls={error ? undefined : listId}
        aria-activedescendant={mounted && index >= 0 ? `${listId}-${index}` : undefined}
        value={query}
        onChange={(v) => {
          setQuery(v);
          setActive(0);
        }}
        placeholder="Search branches"
        aria-label="Base branch"
        data-autofocus
        onKeyDown={(e) => {
          if (e.key === "Enter" && items[index]) {
            e.preventDefault();
            choose(items[index].rev);
            return;
          }
          const next = listNavigate(e.key, { items, active: index, wrap: true });
          if (next !== null) {
            e.preventDefault();
            setActive(next);
          }
        }}
      />
      {error ? (
        <div role="alert">
          {txTemplate(error)}
          <Button
            size="small"
            onClick={() => {
              setError("");
              setGeneration((g) => g + 1);
            }}
          >
            Retry
          </Button>
        </div>
      ) : (
        <List
          id={listId}
          className={styles.branches}
          items={items}
          getKey={(i) => i.detail + "\0" + i.rev}
          focusable={false}
          hoverSelects
          activeIndex={index}
          onActiveChange={setActive}
          empty={branches ? tx("No branches") : tx("Loading…")}
          aria-label={tx("Branches")}
          onActivate={(i) => choose(i.rev)}
          overscan={1}
          renderItem={(i, { active }) => (
            <>
              {root.summary?.base === i.rev ? <Icon name="check" label={tx("Base branch")} /> : <Icon name="branch" />}
              <span ref={active ? activeOption : undefined} className={styles.name} title={i.rev}>
                {i.rev}
              </span>
              <BaseCount root={root} base={i.rev} />
            </>
          )}
        />
      )}
      <span className={styles.meta}>{tx("Remembered for this repository")}</span>
    </PickerPopup>
  );
}
