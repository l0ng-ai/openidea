/**
 * Collapses the repeated data emissions of one IME commit.
 *
 * WebKitGTK commits IME text with an inconsistent mix of events, and xterm's
 * `CompositionHelper` only copes with part of it:
 *
 * - A composed word (`你好`) reports `compositionstart`, so xterm records where the
 *   composition starts in its hidden textarea and sends the committed text once on
 *   `compositionend`.
 * - Text that the IME commits directly (punctuation such as `；` or `，`) reports
 *   `insertFromComposition` + `compositionend` **without** `compositionstart`. xterm then
 *   finalizes the *previous* composition's position: it sends the keydown's textarea diff
 *   first and, once `compositionend` runs, a stale `value.substring(start)` on top. That
 *   second emission is the duplicated suffix users see (typing `；你好，` sends `，` and then
 *   `好，`). Newer WebKitGTK delivers the same commits as `insertText` without any
 *   composition events, which xterm sends through its keydown path; the stale emission there
 *   carries the previous commit's text instead.
 *
 * xterm 6.1 bounds the composition at the textarea selection and stops sending DEL when an
 * IME clears the textarea, but a commit that arrives without `compositionstart` is still
 * finalized from the previous composition's position, so the stale emission remains.
 *
 * One commit must send one text chunk, so the gate lets the first emission through and drops
 * the rest until the commit closes. Protocol replies and mouse reports bypass the gate.
 * A commit is delimited by the IME's own keystroke (code 229)
 * outside a composition, or by a composition input when the platform sends no keydown.
 * Commits that really compose are left to xterm: `compositionstart` stands the gate down for
 * that commit only — it must not disable the gate for the session, because the very next
 * punctuation commit still needs deduplication.
 *
 * A key the IME leaves alone during a real composition (the shortcut that ends Doubao's voice
 * input) makes xterm send the text composed so far at once, and the whole text again on
 * `compositionend`. `remaining` takes the part already sent off the second one.
 *
 * xterm sends that text from a timer. Korean input begins the next syllable before it runs, so
 * the first text after `compositionend` belongs to the composition that ended, even when the
 * next one is already open.
 *
 * xterm never clears its hidden textarea by itself, so every commit ends with a rebase: the
 * textarea is emptied after xterm's own senders have run, keeping the next commit from
 * carrying old text.
 */

/** How long a commit may stay open when its `compositionend` never arrives. */
export const IME_COMMIT_TIMEOUT_MS = 250;

export interface ImeScheduler {
  after(callback: () => void, ms: number): number;
  cancel(id: number): void;
}

const WINDOW_SCHEDULER: ImeScheduler = {
  after: (callback, ms) => window.setTimeout(callback, ms),
  cancel: (id) => window.clearTimeout(id),
};

export class ImeCommitGate {
  private open = false;
  private sent = false;
  private composing = false;
  /** What xterm sent of the current composition before it ended. */
  private early = "";
  /** The `early` text of the composition that just ended, until xterm's timer sent its commit. */
  private ended: { early: string; timer: number } | null = null;
  private timer: number | null = null;
  private readonly rebase: () => void;
  private readonly scheduler: ImeScheduler;

  constructor(rebase: () => void, scheduler: ImeScheduler = WINDOW_SCHEDULER) {
    this.rebase = rebase;
    this.scheduler = scheduler;
  }

  get isComposing(): boolean {
    return this.composing;
  }

  /** Whether an IME key or composition still needs xterm to read the textarea. */
  get hasPendingInput(): boolean {
    return this.open || this.composing || this.ended !== null;
  }

  /**
   * A commit starts: the IME's own keystroke (code 229) outside a composition.
   *
   * Always starts a fresh commit, even when the previous one is still inside its timeout:
   * two commits can arrive back to back, and the second must not be swallowed.
   */
  begin(): void {
    if (this.composing) return;
    this.cancelTimer();
    this.open = true;
    this.sent = false;
    this.timer = this.scheduler.after(() => this.close(), IME_COMMIT_TIMEOUT_MS);
  }

  /**
   * A composition input arrived. Opens a commit only when no commit is open: resetting
   * `sent` here would let the emissions already queued for this commit go out again.
   */
  input(): void {
    if (this.composing || this.open) return;
    this.open = true;
    this.sent = false;
    this.timer = this.scheduler.after(() => this.close(), IME_COMMIT_TIMEOUT_MS);
  }

  /**
   * An IME composition begins. xterm's own composition handling owns this commit, so the
   * gate stays out of its way — but only until the composition ends.
   */
  compositionStart(): void {
    this.composing = true;
    this.early = "";
    this.cancelTimer();
    this.open = false;
    this.sent = false;
  }

  /**
   * The composition — or, on WebKitGTK, a directly committed character — ended.
   * Bubble phase: xterm's own `compositionend` listener ran first and queued its send, so a
   * 0 ms close lands behind that emission and cannot cut the committed text off.
   */
  finish(): void {
    if (this.composing) {
      // Not sent yet: xterm sends that composition and this one together.
      const early = this.ended?.early || this.early;
      if (this.ended) this.scheduler.cancel(this.ended.timer);
      // Lands behind xterm's timer: a composition that was cancelled sends nothing.
      this.ended = { early, timer: this.scheduler.after(() => (this.ended = null), 0) };
      this.early = "";
    }
    this.composing = false;
    this.cancelTimer();
    this.timer = this.scheduler.after(() => this.close(), 0);
  }

  /**
   * A keystroke the IME did not take (Enter, an arrow, a letter typed outside it): the commit
   * is over, and what that key sends must reach the PTY.
   */
  keystroke(): void {
    if (this.open && !this.composing) this.close();
  }

  /** Only text can be a duplicate commit; terminal replies and mouse reports must always reach the PTY. */
  accept(data: string): boolean {
    if (!this.open || data.startsWith("\x1b")) return true;
    if (this.sent) return false;
    this.sent = true;
    return true;
  }

  /** `data` without the text a key already made xterm send while it was being composed. */
  remaining(data: string): string {
    if (data.startsWith("\x1b")) return data;
    if (this.ended) {
      const { early, timer } = this.ended;
      if (!data.startsWith(early)) return data;
      this.scheduler.cancel(timer);
      this.ended = null;
      return data.slice(early.length);
    }
    if (this.composing) this.early ||= data;
    return data;
  }

  /** Ends the commit and rebases the textarea to an empty value. */
  close(): void {
    this.cancelTimer();
    // A new composition started before this close ran; its own finish will rebase.
    if (this.composing) return;
    this.open = false;
    this.sent = false;
    this.early = "";
    this.rebase();
  }

  private cancelTimer(): void {
    if (this.timer === null) return;
    this.scheduler.cancel(this.timer);
    this.timer = null;
  }
}
