/**
 * Client state of the details tab: the changes of single commits (REST `commits/{sha}`,
 * cached per commit), the changes tree's grouping (`GithubPullRequestsProjectUISettings
 * .changesGrouping`, kept in local storage) and the Submit Review popup's text, kept per
 * pull request, repository and account until the review is submitted, with the request
 * in flight for it.
 */
import { useEffect } from "react";
import { create } from "zustand";
import { errorMessage } from "../api/client";
import { commitChangedFiles } from "../api/requests";
import type { GHCommitFile } from "../api/types";
import type { Loadable } from "../data/pullRequest";
import { useGhRepository, type GHConnection } from "../data/repository";

const useCommitFiles = create<{ bySha: Record<string, Loadable<GHCommitFile[]>> }>(() => ({ bySha: {} }));

const EMPTY: Loadable<GHCommitFile[]> = { value: undefined, loading: false, error: null };

function loadCommitFiles(sha: string) {
  const cur = useCommitFiles.getState().bySha[sha];
  if (cur?.value || cur?.loading) return;
  const put = (v: Loadable<GHCommitFile[]>) => useCommitFiles.setState((s) => ({ bySha: { ...s.bySha, [sha]: v } }));
  put({ value: undefined, loading: true, error: null });
  commitChangedFiles(sha).then(
    (value) => put({ value, loading: false, error: null }),
    (e: unknown) => put({ value: undefined, loading: false, error: errorMessage(e) }),
  );
}

/** The files commit `sha` changes; nothing for null. */
export function useCommitFilesOf(sha: string | null): Loadable<GHCommitFile[]> {
  useEffect(() => {
    if (sha) loadCommitFiles(sha);
  }, [sha]);
  return useCommitFiles((s) => (sha ? (s.bySha[sha] ?? EMPTY) : EMPTY));
}

/** Drops the cached commit changes (Refresh). */
export function clearCommitFiles() {
  useCommitFiles.setState({ bySha: {} });
}

useGhRepository.subscribe((s, prev) => {
  if (s.connection?.coordinates !== prev.connection?.coordinates) clearCommitFiles();
});

// ---------------------------------------------------------------------------

const GROUPING_KEY = "openidea.github.changesGrouping.v1";

function loadGrouping(): boolean {
  try {
    return globalThis.localStorage?.getItem(GROUPING_KEY) !== "none";
  } catch {
    return true;
  }
}

/** Group By › Directory of the changes tree (on by default). */
export const useChangesGrouping = create<{ byDirectory: boolean }>(() => ({ byDirectory: loadGrouping() }));

export function setGroupByDirectory(on: boolean) {
  useChangesGrouping.setState({ byDirectory: on });
  try {
    globalThis.localStorage?.setItem(GROUPING_KEY, on ? "directory" : "none");
  } catch {
    /* storage unavailable */
  }
}

// ---------------------------------------------------------------------------

/** The Submit Review popup's text by GitHub account, repository and pull request. */
export const useReviewText = create<{ text: Record<string, string> }>(() => ({ text: {} }));

export function reviewDraftKey(connection: GHConnection | null, number: number): string | null {
  return connection ? JSON.stringify([connection.currentUser.id, connection.repository.id, number]) : null;
}

export function setReviewText(key: string, text: string) {
  useReviewText.setState((s) => ({ text: { ...s.text, [key]: text } }));
}

interface ReviewRequest {
  busy: boolean;
  error: string | null;
}

/**
 * The popup's request in flight, or its last failure, by draft key: like the draft, both outlive
 * the popup. A key without either has no entry.
 */
export const useReviewRequest = create<{ requests: Record<string, ReviewRequest> }>(() => ({ requests: {} }));

function setReviewRequest(key: string, request: ReviewRequest | null) {
  useReviewRequest.setState((s) => {
    const requests = { ...s.requests };
    if (request) requests[key] = request;
    else delete requests[key];
    return { requests };
  });
}

/** Runs `request` unless one for the same draft is still running; its failure is kept for the popup. */
export async function runReviewRequest(key: string, request: () => Promise<void>): Promise<void> {
  if (useReviewRequest.getState().requests[key]?.busy) return;
  setReviewRequest(key, { busy: true, error: null });
  try {
    await request();
    setReviewRequest(key, null);
  } catch (e) {
    setReviewRequest(key, { busy: false, error: errorMessage(e) });
  }
}

export function clearReviewError(key: string) {
  if (useReviewRequest.getState().requests[key]?.error) setReviewRequest(key, null);
}

/** Drops the draft once `sent` was submitted, unless it was edited meanwhile. */
export function clearSentReviewText(key: string, sent: string) {
  if (useReviewText.getState().text[key] === sent) setReviewText(key, "");
}
