/**
 * Refresh of an editor layer driven by a stream of triggers (edits, provider changes). A refresh
 * runs `delayMs` after the latest trigger, but no later than `maxWaitMs` after the first trigger
 * it covers: a steady stream (plugin navigation notifies every ~250 ms while a project indexes)
 * must not postpone it forever. Runs are numbered; a run's result is shown only when no later
 * run's result already is, so a slow run never replaces a newer one, and a newer trigger no
 * longer throws away the run in flight.
 */
export class CoalescedRefresh {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private due = 0;
  private started = 0;
  private shown = 0;
  private closed = false;

  constructor(
    private readonly run: (ticket: number) => void,
    private readonly delayMs: number,
    private readonly maxWaitMs = delayMs * 4,
  ) {}

  schedule(): void {
    if (this.closed) return;
    const now = Date.now();
    if (this.timer === undefined) this.due = now + this.maxWaitMs;
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.run(++this.started);
      },
      Math.max(0, Math.min(this.delayMs, this.due - now)),
    );
  }

  /** Whether the result of run `ticket` may be shown: no later run's result is shown yet. */
  current(ticket: number): boolean {
    return !this.closed && ticket >= this.shown;
  }

  /** Records that run `ticket`'s result is shown. */
  show(ticket: number): void {
    this.shown = Math.max(this.shown, ticket);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
