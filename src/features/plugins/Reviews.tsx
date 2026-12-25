/**
 * A plugin's Reviews tab: what its reviews add up to, the user's own, and the list. Reading needs
 * no account; writing, replying (its publisher) and reporting ask to sign in first.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import type { OwnReview, PluginReview, ReportReason, ReportTarget, ReviewPage, ReviewSort } from "@/bindings";
import { formatPrettyDay } from "@/platform/dateFormat";
import { tx, useI18n } from "@/platform/i18n";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { Button, Dialog, Icon, Select, Spinner, T } from "@/ui";
import { AccountPicture, PolicyLink, SignInProgress, useAccountSignIn } from "@/workbench/account";
import { confirm } from "@/workbench/messages";
import { formatRating, Stars } from "./Stars";
import styles from "./Reviews.module.css";

const MAX_TEXT = 2000;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const SORTS: { value: ReviewSort; label: string }[] = [
  { value: "newest", label: "Newest first" },
  { value: "highest", label: "Highest rating first" },
  { value: "lowest", label: "Lowest rating first" },
];

/** What waits for the user to sign in. */
type Intent = { kind: "write" } | { kind: "report"; review: string; target: ReportTarget };

export function Reviews({ plugin, version }: { plugin: string; version: string | null }) {
  const [sort, setSort] = useState<ReviewSort>("newest");
  const [page, setPage] = useState<ReviewPage | null>(null);
  const [own, setOwn] = useState<OwnReview | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [editing, setEditing] = useState(false);
  const [replying, setReplying] = useState<string | null>(null);
  const [reporting, setReporting] = useState<Extract<Intent, { kind: "report" }> | null>(null);
  const [reported, setReported] = useState(false);
  const account = useAccountSignIn();
  const latest = useRef(0);

  const loadPage = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const next = await call(commands.pluginReviews(plugin, sort, null));
      if (mine !== latest.current) return;
      setPage(next);
      setFailed(null);
    } catch (e) {
      if (mine === latest.current) setFailed(message(e));
    }
  }, [plugin, sort]);
  // Without it the list still shows; writing reports what is wrong.
  const loadOwn = useCallback(async () => {
    const next = await call(commands.pluginOwnReview(plugin)).catch(() => null);
    setOwn(next);
    return next;
  }, [plugin]);

  useEffect(() => void loadPage(), [loadPage]);
  useEffect(() => {
    void loadOwn();
    return onIdeEvent("accountChanged", () => void loadOwn());
  }, [loadOwn]);

  const run = async (work: () => Promise<unknown>) => {
    setError(null);
    setReported(false);
    try {
      await work();
      return true;
    } catch (e) {
      setError(message(e));
      return false;
    }
  };
  const change = (work: () => Promise<unknown>) =>
    run(async () => {
      await work();
      await Promise.all([loadPage(), loadOwn()]);
    });
  const start = (intent: Intent) =>
    run(async () => {
      let mine = own;
      if (!mine) {
        if (!(await account.signIn())) return;
        mine = await loadOwn();
      }
      if (intent.kind === "report") setReporting(intent);
      else if (!mine?.owner) setEditing(true);
    });
  const more = () =>
    run(async () => {
      if (!page?.nextCursor) return;
      const mine = latest.current;
      setLoadingMore(true);
      try {
        const next = await call(commands.pluginReviews(plugin, sort, page.nextCursor));
        if (mine === latest.current) setPage({ ...next, reviews: [...page.reviews, ...next.reviews] });
      } finally {
        setLoadingMore(false);
      }
    });
  const remove = async () => {
    const ok = await confirm({ title: "Delete Review", message: "Delete your review of this plugin?", ok: "Delete" });
    if (ok) await change(() => call(commands.pluginReviewDelete(plugin)));
  };

  const mine = own?.review ?? null;
  const others = page?.reviews.filter((r) => r.id !== mine?.id) ?? [];

  return (
    <div className={styles.reviews}>
      {page && <Summary page={page} />}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {reported && (
        <p className={styles.hint} role="status">
          <T>Thank you. The moderators will look at your report.</T>
        </p>
      )}
      {account.waiting ? (
        <SignInProgress onCancel={account.cancel} />
      ) : editing ? (
        <ReviewForm
          review={mine}
          onCancel={() => setEditing(false)}
          onSave={async (rating, body) => {
            const language = useI18n.getState().locale;
            const usedVersion = version ?? mine?.pluginVersion ?? "";
            if (await change(() => call(commands.pluginReviewSave(plugin, rating, body, usedVersion, language))))
              setEditing(false);
          }}
        />
      ) : mine ? (
        <section className={styles.own} aria-label={tx("Your review")}>
          <Review review={mine} title={tx("Your review")} />
          {own?.hidden && (
            <p className={styles.error}>
              <T>A moderator took this review down. Only you can see it.</T>
            </p>
          )}
          <div className={styles.actions}>
            <Button size="small" onClick={() => setEditing(true)}>
              Edit
            </Button>
            <Button size="small" onClick={() => void remove()}>
              Delete
            </Button>
          </div>
        </section>
      ) : own?.owner ? null : version ? (
        <div className={styles.actions}>
          <Button onClick={() => void start({ kind: "write" })}>Write a Review…</Button>
        </div>
      ) : (
        <p className={styles.hint}>
          <T>Install the plugin to review it.</T>
        </p>
      )}

      {failed ? (
        <div className={styles.failed}>
          <p className={styles.error} role="alert">
            {failed}
          </p>
          <Button onClick={() => void loadPage()}>Try Again</Button>
        </div>
      ) : !page ? (
        <Spinner size={16} label={tx("Loading reviews")} />
      ) : page.rating.count === 0 ? (
        <p className={styles.hint}>
          <T>No reviews yet.</T>
        </p>
      ) : (
        others.length > 0 && (
          <>
            <Select
              className={styles.sort}
              variant="ghost"
              value={sort}
              options={SORTS}
              onChange={setSort}
              aria-label="Sort reviews"
            />
            <ul className={styles.list}>
              {others.map((r) => (
                <li key={r.id} className={styles.item}>
                  <Review
                    review={r}
                    onReport={(target) => void start({ kind: "report", review: r.id, target })}
                    canReport={!own?.owner}
                  />
                  {own?.owner &&
                    (replying === r.id ? (
                      <ReplyForm
                        initial={r.reply?.body ?? ""}
                        onCancel={() => setReplying(null)}
                        onSave={async (body) => {
                          if (await change(() => call(commands.pluginReviewReply(r.id, body)))) setReplying(null);
                        }}
                      />
                    ) : (
                      <div className={styles.actions}>
                        <Button size="small" onClick={() => setReplying(r.id)}>
                          {r.reply ? "Edit Reply" : "Reply"}
                        </Button>
                        {r.reply && (
                          <Button
                            size="small"
                            onClick={() => void change(() => call(commands.pluginReviewReply(r.id, null)))}
                          >
                            Delete Reply
                          </Button>
                        )}
                        <Button
                          size="small"
                          variant="ghost"
                          onClick={() => setReporting({ kind: "report", review: r.id, target: "review" })}
                        >
                          Report…
                        </Button>
                      </div>
                    ))}
                </li>
              ))}
            </ul>
            {page.nextCursor && (
              <div className={styles.actions}>
                <Button disabled={loadingMore} onClick={() => void more()}>
                  Show More
                </Button>
              </div>
            )}
          </>
        )
      )}
      {reporting && (
        <ReportDialog
          onClose={() => setReporting(null)}
          onReport={async (reason, details) => {
            const { review, target } = reporting;
            setReporting(null);
            if (await run(() => call(commands.pluginReviewReport(review, target, reason, details)))) setReported(true);
          }}
        />
      )}
    </div>
  );
}

function Summary({ page: { rating } }: { page: ReviewPage }) {
  if (rating.count === 0) return null;
  return (
    <div className={styles.summary}>
      <div className={styles.average}>
        {rating.average !== null && (
          <>
            <span className={styles.number}>{formatRating(rating.average)}</span>
            <Stars value={rating.average} />
          </>
        )}
        <span className={styles.hint}>{rating.count === 1 ? tx("1 review") : tx`${rating.count} reviews`}</span>
      </div>
      <ul className={styles.distribution}>
        {[5, 4, 3, 2, 1].map((stars) => {
          const count = rating.distribution[stars - 1] ?? 0;
          return (
            <li key={stars} aria-label={tx`${stars} of 5 stars: ${count}`}>
              <span aria-hidden>{stars}</span>
              <span className={styles.bar} aria-hidden>
                <span style={{ width: `${(count / rating.count) * 100}%` }} />
              </span>
              <span aria-hidden>{count}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Review({
  review,
  title,
  canReport,
  onReport,
}: {
  review: PluginReview;
  title?: string;
  canReport?: boolean;
  onReport?: (target: ReportTarget) => void;
}) {
  return (
    <>
      <div className={styles.byline}>
        <AccountPicture name={review.author.displayName} url={review.author.avatarUrl} size={20} />
        <span className={styles.author}>{title ?? review.author.displayName}</span>
        <Stars value={review.rating} />
        <span className={styles.hint}>{formatPrettyDay(review.updatedAt)}</span>
        <span className={styles.hint}>{tx`Version ${review.pluginVersion}`}</span>
        {canReport && (
          <Button size="small" variant="ghost" className={styles.report} onClick={() => onReport?.("review")}>
            Report…
          </Button>
        )}
      </div>
      {review.body && <p className={styles.body}>{review.body}</p>}
      {review.reply && (
        <div className={styles.reply}>
          <div className={styles.byline}>
            <span className={styles.author}>{tx`Reply from ${review.reply.author.displayName}`}</span>
            <span className={styles.hint}>{formatPrettyDay(review.reply.updatedAt)}</span>
            {canReport && (
              <Button size="small" variant="ghost" className={styles.report} onClick={() => onReport?.("reply")}>
                Report…
              </Button>
            )}
          </div>
          <p className={styles.body}>{review.reply.body}</p>
        </div>
      )}
    </>
  );
}

function TextArea({
  label,
  value,
  onChange,
  autoFocus,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
}) {
  return (
    <textarea
      className={styles.text}
      aria-label={label}
      placeholder={label}
      rows={4}
      maxLength={MAX_TEXT}
      autoFocus={autoFocus}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function ReviewForm({
  review,
  onSave,
  onCancel,
}: {
  review: PluginReview | null;
  onSave: (rating: number, body: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [rating, setRating] = useState(review?.rating ?? 0);
  const [body, setBody] = useState(review?.body ?? "");
  const [saving, setSaving] = useState(false);
  const name = useId();
  return (
    <form
      className={styles.form}
      onSubmit={(e) => {
        e.preventDefault();
        setSaving(true);
        void onSave(rating, body).finally(() => setSaving(false));
      }}
    >
      <fieldset className={styles.rate}>
        <legend className={styles.srOnly}>
          <T>Your rating</T>
        </legend>
        {[1, 2, 3, 4, 5].map((n) => (
          <label key={n} className={styles.star}>
            <input
              type="radio"
              name={name}
              className={styles.srOnly}
              aria-label={tx`${n} of 5 stars`}
              autoFocus={n === (rating || 1)}
              checked={rating === n}
              onChange={() => setRating(n)}
            />
            <Icon name={n <= rating ? "star" : "star-outline"} size={20} />
          </label>
        ))}
      </fieldset>
      <TextArea label={tx("What do you like or miss? (optional)")} value={body} onChange={setBody} />
      <p className={styles.hint}>
        <T>Your GitHub name and picture are shown with the review.</T> <PolicyLink page="reviews" />
      </p>
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={!rating || saving}>
          {review ? "Save" : "Publish Review"}
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

function ReplyForm({
  initial,
  onSave,
  onCancel,
}: {
  initial: string;
  onSave: (body: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [body, setBody] = useState(initial);
  const [saving, setSaving] = useState(false);
  return (
    <form
      className={clsx(styles.form, styles.reply)}
      onSubmit={(e) => {
        e.preventDefault();
        setSaving(true);
        void onSave(body).finally(() => setSaving(false));
      }}
    >
      <TextArea label={tx("Your reply")} value={body} onChange={setBody} autoFocus />
      <div className={styles.actions}>
        <Button type="submit" size="small" variant="primary" disabled={!body.trim() || saving}>
          {initial ? "Save" : "Publish Reply"}
        </Button>
        <Button size="small" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

const REASONS: { value: ReportReason; label: string }[] = [
  { value: "spam", label: "Spam or advertising" },
  { value: "abuse", label: "Insults or harassment" },
  { value: "off-topic", label: "Not about the plugin" },
  { value: "other", label: "Something else" },
];

function ReportDialog({
  onReport,
  onClose,
}: {
  onReport: (reason: ReportReason, details: string) => Promise<void>;
  onClose: () => void;
}) {
  const [reason, setReason] = useState<ReportReason>("spam");
  const [details, setDetails] = useState("");
  return (
    <Dialog
      open
      onClose={onClose}
      title={<T>Report to the Moderators</T>}
      width={420}
      buttons={[
        { label: "Cancel", role: "cancel" },
        { label: "Report", role: "default", onClick: () => void onReport(reason, details) },
      ]}
    >
      <div className={clsx(styles.form, styles.dialog)}>
        <Select value={reason} options={REASONS} onChange={setReason} aria-label="Reason" autoFocus />
        <TextArea label={tx("Details (optional)")} value={details} onChange={setDetails} />
      </div>
    </Dialog>
  );
}
