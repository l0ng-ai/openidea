/**
 * Per-document edit pipeline between CodeMirror and the Rust document.
 *
 * Model (classic single-server OT client):
 *   confirmed  — the text at `serverVersion`, i.e. what the backend has acked
 *   inflight   — one change set sent with base `serverVersion`, awaiting reply
 *   buffer     — local changes made since, composed into one change set
 *   local text = confirmed ∘ inflight ∘ buffer
 *
 * Local edits never wait for IPC: `local()` composes into the buffer and a
 * flush is scheduled once per frame, so a burst of keystrokes becomes one
 * `doc_edit`. Only one request is in flight per document, so the backend
 * receives edits strictly in order.
 *
 * Remote patches (`docPatched`) are applied when their base equals
 * `serverVersion`; patches that arrive early (the event can overtake the
 * reply of our own edit) wait in `pendingRemote`. A patch with base ==
 * `serverVersion` while a request is in flight means the backend applied it
 * first, so our request will come back `outOfSync`: we transform inflight /
 * buffer over the patch right away and simply resend the transformed inflight
 * on rejection. If a rejection arrives without the corresponding patch (lost
 * or delayed event), we fetch a snapshot, derive the missing patch by diffing
 * it against `confirmed`, and rebase the same way — local typing survives.
 * Unexpected failures fall back to a snapshot. A draft retains unconfirmed
 * changes and checks whether the snapshot already contains its in-flight edit.
 */
import { ChangeSet, Text } from "@codemirror/state";
import { isErrorKind, type TextChange } from "@/platform/ipc";
import { minimalChanges } from "./diff";

export interface SyncTransport {
  edit(baseVersion: number, changes: TextChange[]): Promise<number>;
  snapshot(): Promise<{ text: string; version: number }>;
}

export interface SyncHost {
  /** Apply a change set (in local-text coordinates) to every view, annotated as remote. */
  applyRemote(changes: ChangeSet, workspaceEdit?: boolean): void;
  /** A locally produced batch accepted by the versioned backend. */
  onLocalCommitted?(baseVersion: number, version: number, changes: ChangeSet): void;
  /** The local buffer has no pending edits or resync. */
  onSynced?(): void;
  /** Called after a hard resync discarded local changes the backend never saw. */
  onDiscarded?(reason: unknown): void;
  /** Keep pending changes for a draft that has no file to recover from. */
  keepLocalOnResync?(): boolean;
  /** Non-recoverable transport errors (logged by default). */
  onError?(error: unknown): void;
}

export type Scheduler = (fn: () => void) => void;

/** Next animation frame, or a short timeout when frames are paused (window hidden or occluded). */
export function frameScheduler(fn: () => void, delay = 50): () => void {
  let done = false;
  let frame: number | undefined;
  const cancel = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (frame !== undefined) cancelAnimationFrame(frame);
  };
  const once = () => {
    if (done) return;
    // A paused frame can keep the document alive long after the timeout has flushed it.
    cancel();
    fn();
  };
  const hasFrames = typeof requestAnimationFrame === "function";
  const timer = setTimeout(once, hasFrames ? delay : 0);
  if (hasFrames) frame = requestAnimationFrame(once);
  return cancel;
}

export function toTextChanges(cs: ChangeSet): TextChange[] {
  const out: TextChange[] = [];
  cs.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    out.push({ from: fromA, to: toA, insert: inserted.toString() });
  });
  return out;
}

/** UTF-8 byte length: surrogate pair 4 bytes, lone surrogate 3, 2-byte range 2, ASCII 1. */
export function utf8Length(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

interface RemotePatch {
  workspaceEdit?: boolean;
  baseVersion: number;
  version: number;
  changes: TextChange[];
}

/** How long a rejection waits for the matching `docPatched` before fetching a snapshot. */
const RESYNC_GRACE_MS = 60;
const MAX_REBASES = 5;

export class DocSync {
  serverVersion: number;
  confirmed: Text;
  localText: Text;
  /** Exact UTF-8 byte length of `localText`. */
  utf8Bytes: number;
  inflight: ChangeSet | null = null;
  buffer: ChangeSet | null = null;
  /** Number of local edit requests acked; `saveAndHandOff` compares it to find edits made during a save. */
  acked = 0;
  /** The version of the text that the last change of `localText` was made to; null when it had local edits. */
  changedFrom: number | null = null;

  private inflightBase = 0;
  /** inflight was transformed over a remote patch; its request will be rejected. */
  private inflightStale = false;
  private rebases = 0;
  private pendingRemote: RemotePatch[] = [];
  private flushScheduled = false;
  private resyncing = false;
  private generation = 0;
  private disposed = false;
  private paused = false;
  private idleWaiters: Array<() => void> = [];
  private graceTimer: ReturnType<typeof setTimeout> | undefined;
  private draftRetry: { reason: unknown; resend: boolean } | null = null;
  /** A retry at the same base can race the original request whose reply was lost. */
  private draftEditUncertain = false;

  constructor(
    version: number,
    text: Text | string,
    private transport: SyncTransport,
    private host: SyncHost,
    private schedule: Scheduler = frameScheduler,
  ) {
    this.serverVersion = version;
    this.confirmed = typeof text === "string" ? Text.of(text.split("\n")) : text;
    this.localText = this.confirmed;
    this.utf8Bytes = utf8Length(typeof text === "string" ? text : text.toString());
  }

  get idle(): boolean {
    return !this.inflight && !this.buffer && !this.resyncing;
  }

  /** The version whose text `localText` is; null with local edits. */
  private get textVersion(): number | null {
    return this.inflight || this.buffer ? null : this.serverVersion;
  }

  /** Byte delta of `changes` taking `old` to `next`; null when a change boundary splits a surrogate pair. */
  private byteDelta(old: Text, next: Text, changes: ChangeSet): number | null {
    let delta = 0;
    let split = false;
    const splits = (text: Text, pos: number) => {
      if (pos <= 0 || pos >= text.length) return false;
      const pair = text.sliceString(pos - 1, pos + 1);
      const a = pair.charCodeAt(0);
      const b = pair.charCodeAt(1);
      return a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff;
    };
    changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
      if (split) return;
      if (splits(old, fromA) || splits(old, toA) || splits(next, fromB) || splits(next, toB)) {
        split = true;
        return;
      }
      delta += utf8Length(inserted.toString()) - utf8Length(old.sliceString(fromA, toA));
    });
    return split ? null : delta;
  }

  /** Records a local change (CodeMirror coordinates of the current local text). */
  local(changes: ChangeSet) {
    if (this.disposed || changes.empty) return;
    this.changedFrom = this.textVersion;
    const old = this.localText;
    const next = changes.apply(old);
    const delta = this.byteDelta(old, next, changes);
    this.utf8Bytes = delta === null ? utf8Length(next.toString()) : this.utf8Bytes + delta;
    this.localText = next;
    this.buffer = this.buffer ? this.buffer.compose(changes) : changes;
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      this.schedule(() => {
        this.flushScheduled = false;
        this.flush();
      });
    }
  }

  /** Sends buffered changes now if nothing is in flight. */
  flush() {
    if (this.disposed || this.resyncing || this.paused) return;
    if (this.draftRetry) {
      const retry = this.draftRetry;
      this.draftRetry = null;
      if (retry.resend && !this.inflightStale) this.send();
      else void this.hardResync(retry.reason);
      return;
    }
    if (this.inflight || !this.buffer) return;
    this.inflight = this.buffer;
    this.buffer = null;
    this.inflightStale = false;
    this.send();
  }

  /** Resolves when the current sync attempt settles, including recoverable failures. */
  whenIdle(): Promise<void> {
    this.flush();
    if (this.idle || this.disposed || this.paused) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /** Whether the backend holds the local contents, including edits confirmed by a snapshot. */
  async flushDraft(): Promise<boolean> {
    await this.whenIdle();
    return !this.disposed && this.idle && this.confirmed.eq(this.localText);
  }

  /** Fence replies from the lost connection while the view keeps accepting edits. */
  pause() {
    this.paused = true;
    this.generation++;
    clearTimeout(this.graceTimer);
    this.pendingRemote = [];
    this.resyncing = false;
    this.draftRetry = null;
    this.resolveIdle(true);
  }

  /** A lost reply plus subsequent revisions can hide whether the edit was already applied. */
  canResume(snap: { text: string; version: number }, dirty: boolean) {
    if (snap.text === this.confirmed.toString() || snap.text === this.localText.toString()) return true;
    if (dirty && snap.version < this.serverVersion) return false;
    return (
      !this.inflight ||
      this.inflightStale ||
      snap.version <= this.inflightBase + 1 ||
      this.inflight.apply(this.confirmed).toString() === snap.text
    );
  }

  resume(snap: { text: string; version: number }) {
    if (this.disposed || !this.paused) return;
    this.paused = false;
    if (this.inflight && !this.inflightStale) {
      if (this.inflight.apply(this.confirmed).toString() === snap.text) {
        this.onAck(snap.version);
        return;
      }
      if (snap.version === this.inflightBase && snap.text === this.confirmed.toString()) {
        // Race the original request only with the identical batch, never with later typing.
        this.draftEditUncertain = true;
        this.send();
        return;
      }
    }
    this.rebaseLocal(snap);
    this.flush();
  }

  /** A `docPatched` event for this document. */
  remote(patch: RemotePatch) {
    if (this.disposed || patch.version <= this.serverVersion) return;
    this.pendingRemote.push(patch);
    if (this.paused) return;
    this.drainRemote();
    this.resolveIdle();
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.graceTimer);
    this.resolveIdle(true);
  }

  // -------------------------------------------------------------------------

  private send() {
    const inflight = this.inflight!;
    const base = this.serverVersion;
    const gen = this.generation;
    this.inflightBase = base;
    let changes: TextChange[];
    try {
      changes = toTextChanges(inflight);
    } catch (e) {
      this.hardResync(e);
      return;
    }
    this.transport.edit(base, changes).then(
      (version) => {
        if (gen !== this.generation || this.disposed || this.inflight !== inflight) return;
        this.onAck(version);
      },
      (error) => {
        if (gen !== this.generation || this.disposed) return;
        this.onReject(error);
      },
    );
  }

  private onAck(version: number) {
    const baseVersion = this.serverVersion;
    const committed = this.inflight!;
    this.confirmed = this.inflight!.apply(this.confirmed);
    this.serverVersion = version;
    this.inflight = null;
    this.inflightStale = false;
    this.draftEditUncertain = false;
    this.rebases = 0;
    this.acked++;
    this.host.onLocalCommitted?.(baseVersion, version, committed);
    this.drainRemote();
    this.flush();
    this.resolveIdle();
  }

  private onReject(error: unknown) {
    if (this.draftEditUncertain) {
      void this.hardResync(error);
      return;
    }
    if (!isErrorKind(error, "outOfSync")) {
      this.host.onError?.(error);
      this.hardResync(error);
      return;
    }
    if (++this.rebases > MAX_REBASES) {
      this.hardResync(error);
      return;
    }
    if (this.inflightStale || this.serverVersion !== this.inflightBase) {
      // The patch that beat us has already been applied and our change rebased.
      this.resend();
      return;
    }
    // The patch event hasn't arrived yet: give it a moment, then use a snapshot.
    this.resyncing = true;
    clearTimeout(this.graceTimer);
    this.graceTimer = setTimeout(() => {
      if (this.disposed) return;
      if (this.serverVersion !== this.inflightBase) {
        this.resyncing = false;
        this.resend();
      } else {
        void this.rebaseOnSnapshot();
      }
    }, RESYNC_GRACE_MS);
  }

  private resend() {
    this.resyncing = false;
    this.inflightStale = false;
    if (!this.inflight) {
      this.flush();
      return;
    }
    // Fold any buffered changes into the resend to keep request count low.
    if (this.buffer) {
      this.inflight = this.inflight.compose(this.buffer);
      this.buffer = null;
    }
    this.send();
  }

  private async rebaseOnSnapshot() {
    const gen = this.generation;
    let snap: { text: string; version: number };
    try {
      snap = await this.transport.snapshot();
    } catch (e) {
      if (gen !== this.generation || this.disposed) return;
      this.host.onError?.(e);
      // Keep the edit going: the backend acks it once it caught up, or rejects it again,
      // which retries the snapshot (a hard resync after MAX_REBASES).
      this.resend();
      return;
    }
    if (gen !== this.generation || this.disposed) return;
    if (snap.version > this.serverVersion) {
      const changes = minimalChanges(this.confirmed.toString(), snap.text);
      this.pendingRemote = this.pendingRemote.filter((p) => p.version > snap.version);
      this.applyRemoteNow({ baseVersion: this.serverVersion, version: snap.version, changes });
      this.drainRemote();
    }
    this.resend();
  }

  private drainRemote() {
    for (;;) {
      this.pendingRemote = this.pendingRemote.filter((p) => p.version > this.serverVersion);
      const i = this.pendingRemote.findIndex((p) => p.baseVersion === this.serverVersion);
      if (i < 0) return;
      const [patch] = this.pendingRemote.splice(i, 1);
      this.applyRemoteNow(patch!);
    }
  }

  private applyRemoteNow(patch: RemotePatch) {
    let p: ChangeSet;
    try {
      p = ChangeSet.of(patch.changes, this.confirmed.length);
    } catch (e) {
      this.hardResync(e);
      return;
    }
    this.changedFrom = this.textVersion;
    this.confirmed = p.apply(this.confirmed);
    this.serverVersion = patch.version;
    if (this.inflight) {
      const inflight = this.inflight.map(p, true);
      p = p.map(this.inflight);
      this.inflight = inflight;
      this.inflightStale = true;
    }
    if (this.buffer) {
      const buffer = this.buffer.map(p, true);
      p = p.map(this.buffer);
      this.buffer = buffer;
    }
    if (p.empty) return;
    const old = this.localText;
    const next = p.apply(old);
    const delta = this.byteDelta(old, next, p);
    this.utf8Bytes = delta === null ? utf8Length(next.toString()) : this.utf8Bytes + delta;
    this.localText = next;
    this.host.applyRemote(p, patch.workspaceEdit);
  }

  /** Last resort: adopt the backend text, dropping unacknowledged local changes. */
  private async hardResync(reason: unknown) {
    const gen = ++this.generation;
    this.resyncing = true;
    clearTimeout(this.graceTimer);
    const keepDraft = !!(this.inflight || this.buffer) && (this.draftEditUncertain || this.host.keepLocalOnResync?.());
    if (keepDraft && this.inflight && !isErrorKind(reason, "outOfSync")) this.draftEditUncertain = true;
    let snap: { text: string; version: number };
    try {
      snap = await this.transport.snapshot();
    } catch (e) {
      if (gen !== this.generation || this.disposed) return;
      this.host.onError?.(e);
      if (keepDraft) {
        this.deferDraftRecovery(reason);
        return;
      }
      // Nothing to adopt: keep the local text as pending changes against `confirmed`, so the
      // next flush sends them in the coordinates the backend knows.
      const pending = minimalChanges(this.confirmed.toString(), this.localText.toString());
      this.inflight = null;
      this.buffer = pending.length ? ChangeSet.of(pending, this.confirmed.length) : null;
      this.inflightStale = false;
      this.rebases = 0;
      this.resyncing = false;
      this.resolveIdle(true);
      return;
    }
    if (gen !== this.generation || this.disposed) return;
    if (keepDraft) {
      this.recoverDraft(snap, reason);
      return;
    }
    this.changedFrom = this.textVersion;
    const hadLocal = !!this.inflight || !!this.buffer;
    const local = this.localText.toString();
    this.inflight = null;
    this.buffer = null;
    this.inflightStale = false;
    this.rebases = 0;
    this.pendingRemote = this.pendingRemote.filter((p) => p.version > snap.version);
    this.confirmed = Text.of(snap.text.split("\n"));
    this.utf8Bytes = utf8Length(snap.text);
    this.serverVersion = snap.version;
    const changes = minimalChanges(local, snap.text);
    if (changes.length) {
      const cs = ChangeSet.of(changes, local.length);
      this.localText = this.confirmed;
      this.host.applyRemote(cs);
    }
    this.resyncing = false;
    if (hadLocal) this.host.onDiscarded?.(reason);
    this.drainRemote();
    this.flush();
    this.resolveIdle();
  }

  private recoverDraft(snap: { text: string; version: number }, reason: unknown) {
    if (snap.version < this.serverVersion) {
      this.deferDraftRecovery(reason);
      return;
    }
    const before = this.confirmed.toString();
    if (this.inflight && !this.inflightStale) {
      if (snap.version === this.inflightBase + 1 && snap.text === this.inflight.apply(this.confirmed).toString()) {
        // The snapshot confirms this batch. Its reply may have been lost while we buffered another edit.
        this.resyncing = false;
        this.onAck(snap.version);
        return;
      }
      if (snap.version === this.inflightBase && snap.text === before) {
        // Retry at the same base, keeping later edits separate in case the original request still commits.
        this.deferDraftRecovery(reason, true);
        return;
      }
      if (this.draftEditUncertain && snap.version > this.inflightBase + 1 && snap.text !== this.localText.toString()) {
        // Later changes can hide the effects of the first edit. Keep it pending until its outcome is known.
        this.deferDraftRecovery(reason);
        return;
      }
    }

    this.rebaseLocal(snap);
  }

  private rebaseLocal(snap: { text: string; version: number }) {
    const local = this.localText.toString();
    if (this.inflight) this.buffer = this.buffer ? this.inflight.compose(this.buffer) : this.inflight;
    this.inflight = null;
    this.inflightStale = false;
    this.draftEditUncertain = false;
    this.rebases = 0;
    if (snap.text === local) {
      this.buffer = null;
      this.confirmed = this.localText;
      this.serverVersion = snap.version;
    } else {
      this.applyRemoteNow({
        baseVersion: this.serverVersion,
        version: snap.version,
        changes: minimalChanges(this.confirmed.toString(), snap.text),
      });
    }
    this.drainRemote();
    if (this.buffer?.empty) this.buffer = null;
    this.resyncing = false;
    this.resolveIdle(true);
  }

  private deferDraftRecovery(reason: unknown, resend = false) {
    this.draftRetry = { reason, resend };
    this.resyncing = false;
    this.resolveIdle(true);
  }

  private resolveIdle(force = false) {
    if (!force && !this.idle) return;
    if (this.idle && !this.disposed) this.host.onSynced?.();
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    waiters.forEach((w) => w());
  }
}
