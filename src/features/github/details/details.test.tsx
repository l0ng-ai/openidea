import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import * as api from "../api/requests";
import type {
  GHPRMergeabilityState,
  GHPullRequest,
  GHPullRequestPendingReview,
  GHRepository,
  GHUser,
} from "../api/types";
import { reviewersStates } from "../data/model";
import { submitOrCreateReview } from "../data/operations";
import { clearPullRequests, setPullRequestData } from "../data/pullRequest";
import { useGhRepository } from "../data/repository";
import { GithubDialogHost } from "../ui/dialogs";
import { merge } from "./flow";
import { ReviewActions } from "./ReviewActions";
import { useReviewRequest, useReviewText } from "./state";
import { StatusSection } from "./StatusSection";
import { showSubmitReview } from "./SubmitReviewPopup";
import { deferred } from "@/test/deferred";
import { fieldValue, setFieldText } from "@/test/editorField";
import { MessagesHost } from "@/workbench/messages";

const me: GHUser = { __typename: "User", id: "U1", login: "me", url: "", avatarUrl: "", name: null };
const bob: GHUser = { __typename: "User", id: "U2", login: "bob", url: "", avatarUrl: "", name: "Bob" };
const repository: GHRepository = {
  id: "R1",
  owner: { __typename: "User", id: "O1", login: "org" },
  nameWithOwner: "org/app",
  viewerPermission: "WRITE",
  mergeCommitAllowed: false,
  squashMergeAllowed: true,
  rebaseMergeAllowed: true,
  defaultBranchRef: { name: "main" },
  isFork: false,
  url: "https://github.com/org/app",
  sshUrl: "",
};
const mergeability: GHPRMergeabilityState = {
  hasConflicts: true,
  ciJobs: [{ name: "build", status: "PENDING", isRequired: true, detailsUrl: null }],
  canBeMerged: true,
  canBeRebased: true,
  isRestricted: false,
  requiredApprovingReviewsCount: 1,
  checksState: null,
  mergeable: "CONFLICTING",
  mergeStateStatus: "BLOCKED",
};

function pr(patch: Partial<GHPullRequest> = {}): GHPullRequest {
  return {
    id: "PR1",
    url: "https://github.com/org/app/pull/7",
    number: 7,
    title: "Title",
    state: "OPEN",
    isDraft: false,
    author: me,
    createdAt: "",
    updatedAt: "",
    isReadByViewer: true,
    assignees: { nodes: [] },
    labels: { nodes: [] },
    reviewRequests: { nodes: [] },
    reviewThreads: { nodes: [] },
    reviews: { nodes: [] },
    mergeable: "MERGEABLE",
    viewerCanUpdate: true,
    viewerCanReact: true,
    viewerDidAuthor: true,
    reactions: {
      pageInfo: { startCursor: null, endCursor: null, hasNextPage: false, hasPreviousPage: false },
      nodes: [],
    },
    body: "",
    reviewDecision: null,
    baseRefName: "main",
    baseRefOid: "base",
    baseRepository: repository,
    headRef: { id: "ref" },
    headRefName: "feature",
    headRefOid: "head",
    headRepository: repository,
    viewerCanDeleteHeadRef: false,
    ...patch,
  };
}

beforeEach(() => {
  useGhRepository.setState({
    connection: { coordinates: { owner: "org", name: "app" }, repository, currentUser: me, root: null, remotes: [] },
  });
  setPullRequestData(7, "pendingReview", () => null);
});
afterEach(() => {
  cleanup();
  clearPullRequests();
  useGhRepository.setState({ connection: null });
});

describe("merge", () => {
  const dialogMessage = async () =>
    ((await screen.findByRole("textbox", { name: "Merge commit message" })) as HTMLTextAreaElement).value;

  beforeEach(() => {
    setPullRequestData(7, "details", () => pr());
    setPullRequestData(7, "commits", () => [{ commit: { messageHeadline: "first" } }] as never);
    render(<GithubDialogHost />);
  });

  it("squashes with the message github.com proposes, as edited", async () => {
    vi.spyOn(api, "findSquashMessage").mockResolvedValue({ title: "fix: title (#7)", body: "Why.\n\nMore." });
    const send = vi.spyOn(api, "mergePullRequest").mockResolvedValue();
    const merged = merge(7, "squash");
    expect(await dialogMessage()).toBe("fix: title (#7)\n\nWhy.\n\nMore.");
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    await merged;
    expect(send).toHaveBeenCalledWith(7, "squash", "head", { title: "fix: title (#7)", body: "Why.\n\nMore." });
  });

  it("lists the commits when the server proposes no message", async () => {
    vi.spyOn(api, "findSquashMessage").mockRejectedValue(new Error("Field doesn't exist"));
    const merged = merge(7, "squash");
    expect(await dialogMessage()).toBe("Merge pull request #7\n\n* first");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await merged;
  });

  it("keeps the merge commit's own message", async () => {
    const lookup = vi.spyOn(api, "findSquashMessage");
    lookup.mockClear();
    const merged = merge(7, "merge");
    expect(await dialogMessage()).toBe("Merge pull request #7\n\nTitle");
    expect(lookup).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await merged;
  });
});

describe("StatusSection", () => {
  it("shows the loading line until the mergeability loads", () => {
    render(
      <StatusSection
        pr={pr()}
        mergeability={undefined}
        reviewers={[]}
        canManage
        busy={false}
        resolve={{ error: "Details have not finished loading" }}
        onResolve={() => {}}
        permission="WRITE"
      />,
    );
    expect(screen.getByText("Loading pull request status")).toBeTruthy();
  });

  it("lists checks, conflicts, required reviews and reviewers", () => {
    const p = pr({ reviewRequests: { nodes: [{ requestedReviewer: bob }] } });
    render(
      <StatusSection
        pr={p}
        mergeability={mergeability}
        reviewers={reviewersStates(p)}
        canManage
        busy={false}
        resolve={{ error: "Merge is already in progress" }}
        onResolve={() => {}}
        permission="READ"
      />,
    );
    expect(screen.queryByText("Repository write access required to merge pull requests")).toBeTruthy();
    expect(screen.getByText("Checks in progress…")).toBeTruthy();
    expect(screen.getByText("Details…")).toBeTruthy();
    expect(screen.getByText("Branch has conflicts that must be resolved")).toBeTruthy();
    expect((screen.getByText("Resolve").closest("button") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("At least 1 approving review is required by reviewers with write access")).toBeTruthy();
    expect(screen.getByText("Waiting for review from Bob")).toBeTruthy();
    expect(screen.queryByText("Missing reviewer")).toBeNull();
  });
});

describe("ReviewActions", () => {
  const actions = (p: GHPullRequest, state: "ACCEPTED" | "NEED_REVIEW" = "NEED_REVIEW") =>
    render(
      <ReviewActions
        pr={p}
        mergeability={{ ...mergeability, hasConflicts: false }}
        reviewers={reviewersStates(p)}
        reviewState={state}
        submitRef={createRef()}
      />,
    );

  it("offers Reopen, Post and nothing for closed, draft and merged pull requests", () => {
    actions(pr({ state: "CLOSED" }));
    expect(screen.getByText("Reopen Pull Request")).toBeTruthy();
    cleanup();
    actions(pr({ isDraft: true }));
    expect(screen.getByText("Post Pull Request")).toBeTruthy();
    cleanup();
    const { container } = actions(pr({ state: "MERGED" }));
    expect(container.textContent).toBe("");
  });

  it("shows the author's Request Review… and, once accepted, the merge button", () => {
    actions(pr());
    expect(screen.getByText("Request Review…")).toBeTruthy();
    expect(screen.queryByText("Squash and Merge…")).toBeNull();
    cleanup();
    actions(pr(), "ACCEPTED");
    expect(screen.queryByText("Request Review…")).toBeNull();
    // Merge commits are not allowed in this repository: squash is the main action.
    expect(screen.getByText("Squash and Merge…")).toBeTruthy();
  });

  it("shows Submit Review… to reviewers and Set Myself as Reviewer to guests", () => {
    const asReviewer = pr({
      author: bob,
      viewerDidAuthor: false,
      reviewRequests: { nodes: [{ requestedReviewer: me }] },
    });
    actions(asReviewer);
    expect(screen.getByText("Submit Review…")).toBeTruthy();
    cleanup();
    actions(pr({ author: bob, viewerDidAuthor: false }));
    expect(screen.getByText("Set Myself as Reviewer")).toBeTruthy();
  });
});

describe("Submit Review draft", () => {
  const editor = () => screen.getByRole("textbox", { name: "Review comment" });
  const close = () => fireEvent.click(screen.getByRole("button", { name: "Close" }));

  function open(number: number) {
    act(() => {
      setPullRequestData(number, "details", () => pr({ number }));
      setPullRequestData(number, "pendingReview", () => null);
      void showSubmitReview(number);
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
    useReviewText.setState({ text: {} });
    useReviewRequest.setState({ requests: {} });
  });

  it("restores the draft only for the same repository, account and pull request", () => {
    const connection = useGhRepository.getState().connection!;
    render(<GithubDialogHost />);

    open(7);
    setFieldText(editor(), "Draft for org/app #7");
    close();

    open(8);
    expect(fieldValue(editor())).toBe("");
    close();

    act(() => {
      useGhRepository.setState({
        connection: {
          ...connection,
          coordinates: { owner: "org", name: "other" },
          repository: { ...repository, id: "R2", nameWithOwner: "org/other" },
        },
      });
    });
    open(7);
    const otherRepositoryDraft = fieldValue(editor());
    close();

    act(() => useGhRepository.setState({ connection: { ...connection, currentUser: bob } }));
    open(7);
    const otherAccountDraft = fieldValue(editor());
    close();

    act(() => useGhRepository.setState({ connection }));
    open(7);
    const restoredDraft = fieldValue(editor());
    close();

    expect(otherRepositoryDraft).toBe("");
    expect(otherAccountDraft).toBe("");
    expect(restoredDraft).toBe("Draft for org/app #7");
  });

  describe("while a review is being sent", () => {
    const SENT = "Please check the lower boundary.";
    const NEWER = "Keep the inventory history intact.";
    const review = { id: "review-1", commentsCount: 0, state: "PENDING" } as const;
    const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
    const escape = () => fireEvent.keyDown(editor(), { key: "Escape" });
    const storedText = () => Object.values(useReviewText.getState().text);

    function openAsReviewer(number: number) {
      open(number);
      act(() => setPullRequestData(number, "details", () => pr({ number, author: bob, viewerDidAuthor: false })));
    }

    /** Submits `text` with `action` and holds GitHub's response. */
    async function send(text: string, action = "Approve") {
      const response = deferred<GHPullRequestPendingReview>();
      const createReview = vi.spyOn(api, "createReview").mockReturnValue(response.promise);
      createReview.mockClear();
      render(<GithubDialogHost />);
      openAsReviewer(7);
      setFieldText(editor(), text);
      fireEvent.click(button(action));
      await vi.waitFor(() => expect(createReview).toHaveBeenCalledTimes(1));
      return { response, createReview };
    }

    // The dialog stack outlives a test's render.
    afterEach(() => {
      const button = screen.queryByRole("button", { name: "Close" });
      if (button) fireEvent.click(button);
    });

    const settle = (finish: () => void) =>
      act(async () => {
        finish();
        await new Promise((done) => setTimeout(done, 20));
      });

    it.each([
      ["Approve", "APPROVE"],
      ["Request Changes", "REQUEST_CHANGES"],
      ["Comment", "COMMENT"],
    ])("%s keeps the text written after reopening", async (action, event) => {
      const { response, createReview } = await send(SENT, action);
      escape();
      expect(screen.queryByRole("dialog")).toBeNull();
      openAsReviewer(7);
      setFieldText(editor(), NEWER);

      await settle(() => response.resolve(review));
      expect(createReview.mock.calls).toEqual([[{ pullRequestId: "PR1", event, body: SENT }]]);
      expect(fieldValue(editor())).toBe(NEWER);
      expect(storedText()).toEqual([NEWER]);
    });

    it("allows no second request until the first one settles", async () => {
      const { response } = await send(SENT);
      expect(editor()).toHaveAttribute("contenteditable", "false");
      escape();
      openAsReviewer(7);
      act(() => setPullRequestData(7, "pendingReview", () => ({ ...review, commentsCount: 2 })));
      const requests = ["Approve", "Request Changes", "Comment", "Discard pending comments"];
      const disabled = () => requests.map((name) => button(name).disabled);
      expect(disabled()).toEqual([true, true, true, true]);
      expect(editor()).toHaveAttribute("contenteditable", "true");

      setFieldText(editor(), NEWER);
      expect(disabled()).toEqual([true, true, true, true]);
      await settle(() => response.resolve(review));
      expect(disabled()).toEqual([false, false, false, false]);
    });

    it("sends one review for two clicks in the same frame", async () => {
      const createReview = vi.spyOn(api, "createReview").mockResolvedValue(review);
      render(<GithubDialogHost />);
      openAsReviewer(7);
      const approve = button("Approve");
      await act(async () => {
        approve.click();
        approve.click();
        await new Promise((done) => setTimeout(done, 20));
      });
      expect(createReview).toHaveBeenCalledTimes(1);
    });

    it("blocks a submission while the pending comments are being discarded", async () => {
      const response = deferred<void>();
      const deleteReview = vi.spyOn(api, "deleteReview").mockReturnValue(response.promise);
      render(
        <>
          <GithubDialogHost />
          <MessagesHost />
        </>,
      );
      openAsReviewer(7);
      act(() => setPullRequestData(7, "pendingReview", () => ({ ...review, commentsCount: 2 })));
      fireEvent.click(button("Discard pending comments"));
      fireEvent.click(await screen.findByRole("button", { name: "Yes" }));
      await vi.waitFor(() => expect(deleteReview).toHaveBeenCalledTimes(1));
      if (screen.queryByRole("dialog", { name: "Submit Review" })) escape();
      openAsReviewer(7);
      expect(button("Approve").disabled).toBe(true);

      await settle(() => response.resolve());
      expect(button("Approve").disabled).toBe(false);
    });

    it("shows a failure in the reopened popup and keeps its text", async () => {
      const { response } = await send(SENT);
      escape();
      openAsReviewer(7);
      setFieldText(editor(), NEWER);

      await settle(() => response.reject(new Error("Review request failed")));
      expect(screen.getByRole("alert")).toHaveTextContent("Review request failed");
      expect(fieldValue(editor())).toBe(NEWER);
      expect(button("Approve").disabled).toBe(false);
    });

    it("keeps a failure that arrives while the popup is closed until the text is edited", async () => {
      const { response } = await send(SENT);
      escape();
      await settle(() => response.reject(new Error("Review request failed")));
      openAsReviewer(7);
      expect(screen.getByRole("alert")).toHaveTextContent("Review request failed");
      expect(fieldValue(editor())).toBe(SENT);

      setFieldText(editor(), NEWER);
      expect(screen.queryByRole("alert")).toBeNull();
      close();
      openAsReviewer(7);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(fieldValue(editor())).toBe(NEWER);
    });

    it("clears a sent draft nobody changed, in a closed popup and in a reopened one", async () => {
      const closed = await send(SENT);
      escape();
      await settle(() => closed.response.resolve(review));
      openAsReviewer(7);
      expect(fieldValue(editor())).toBe("");
      close();
      cleanup();

      const reopened = await send(SENT);
      escape();
      openAsReviewer(7);
      expect(fieldValue(editor())).toBe(SENT);
      await settle(() => reopened.response.resolve(review));
      expect(fieldValue(editor())).toBe("");
      expect(storedText()).toEqual([""]);
      expect(useReviewRequest.getState().requests).toEqual({});
    });

    it("counts a review GitHub accepted as sent when the reload after it fails", async () => {
      const reload = vi.spyOn(api, "findPendingReview").mockRejectedValue(new Error("Reload failed"));
      vi.spyOn(api, "findPullRequest").mockRejectedValue(new Error("Reload failed"));
      const { response } = await send(SENT);
      await settle(() => response.resolve(review));
      expect(reload).toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
      openAsReviewer(7);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(fieldValue(editor())).toBe("");
    });

    it("leaves other pull requests and repositories alone", async () => {
      const connection = useGhRepository.getState().connection!;
      const { response } = await send(SENT);
      escape();
      openAsReviewer(8);
      setFieldText(editor(), "Draft for #8");
      expect(button("Approve").disabled).toBe(false);
      close();
      act(() => useGhRepository.setState({ connection: { ...connection, repository: { ...repository, id: "R2" } } }));
      openAsReviewer(7);
      setFieldText(editor(), "Draft for org/other #7");
      expect(button("Approve").disabled).toBe(false);

      await settle(() => response.resolve(review));
      expect(fieldValue(editor())).toBe("Draft for org/other #7");
      expect(storedText()).toEqual(["", "Draft for #8", "Draft for org/other #7"]);
    });
  });

  it("closes an open review popup when its account changes", () => {
    const connection = useGhRepository.getState().connection!;
    render(<GithubDialogHost />);
    open(7);
    setFieldText(editor(), "Draft for me");

    act(() => useGhRepository.setState({ connection: { ...connection, currentUser: bob } }));
    const remainingEditor = screen.queryByRole("textbox", { name: "Review comment" });
    if (remainingEditor) close();
    expect(remainingEditor).toBeNull();
  });

  it("cancels submission if the account changes during the pull request lookup", async () => {
    const connection = useGhRepository.getState().connection!;
    const lookup = deferred<string>();
    const findPullRequestId = vi.spyOn(api, "findPullRequestId").mockReturnValue(lookup.promise);
    const createReview = vi.spyOn(api, "createReview").mockRejectedValue(new Error("Unexpected review mutation"));

    const submission = submitOrCreateReview(7, "COMMENT", "Draft for me", connection);
    await vi.waitFor(() => expect(findPullRequestId).toHaveBeenCalledWith(7));
    useGhRepository.setState({ connection: { ...connection, currentUser: bob } });
    lookup.resolve("PR1");

    await expect(submission).resolves.toBe(false);
    expect(createReview).not.toHaveBeenCalled();
  });

  it("cancels submission if the connection closes during the pending review lookup", async () => {
    const connection = useGhRepository.getState().connection!;
    setPullRequestData(8, "details", () => pr({ number: 8 }));
    const lookup = deferred<GHPullRequestPendingReview>();
    const findPendingReview = vi.spyOn(api, "findPendingReview").mockReturnValue(lookup.promise);
    const submitReview = vi.spyOn(api, "submitReview").mockRejectedValue(new Error("Unexpected review mutation"));

    const submission = submitOrCreateReview(8, "COMMENT", "Draft for me", connection);
    await vi.waitFor(() => expect(findPendingReview).toHaveBeenCalledWith("PR1"));
    useGhRepository.setState({ connection: null });
    lookup.resolve({ id: "review-1", commentsCount: 0, state: "PENDING" });

    await expect(submission).resolves.toBe(false);
    expect(submitReview).not.toHaveBeenCalled();
  });
});
