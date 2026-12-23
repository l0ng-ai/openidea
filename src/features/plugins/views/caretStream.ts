import { sameCaretSnapshot, type CaretSnapshot } from "./caretGeometry";

/** Preserve a one-shot entry point until its first delivery, even when a
 * second layout pass or a later drag position replaces the queued snapshot. */
function carryOrigin(previous: CaretSnapshot, next: CaretSnapshot) {
  if (
    previous.width !== next.width ||
    previous.height !== next.height ||
    previous.scrollLeft !== next.scrollLeft ||
    previous.scrollTop !== next.scrollTop
  ) {
    return;
  }
  const source = previous.carets.find((r) => r.primary);
  if (undefined === source?.fromX || undefined === source.fromY) {
    return;
  }
  const target = next.carets.find((r) => r.primary);
  if (target && undefined === target.fromX) {
    target.fromX = source.fromX;
    target.fromY = source.fromY;
  }
}

/** A single outstanding message per document. A pending empty snapshot
 * separates gestures so a slow renderer still sees blur or IME preedit. */
export function createCaretStream(
  send: (sequence: number, snapshot: CaretSnapshot) => void,
  painted: (snapshot: CaretSnapshot, ready: boolean) => void,
) {
  let sequence = 0;
  let waiting = false;
  let sent: CaretSnapshot | undefined;
  let latest: CaretSnapshot | undefined;
  let clear: CaretSnapshot | undefined;

  const dispatch = (snapshot: CaretSnapshot) => {
    sent = snapshot;
    waiting = true;
    send(++sequence, snapshot);
  };

  return {
    publish(snapshot: CaretSnapshot) {
      if (waiting && latest && latest !== sent) {
        carryOrigin(latest, snapshot);
      }
      if (latest && sameCaretSnapshot(latest, snapshot)) {
        return false;
      }
      latest = snapshot;
      if (!waiting) {
        dispatch(snapshot);
      } else if (!snapshot.carets.length) {
        clear = snapshot;
      }
      return true;
    },
    acknowledge(reply: number, ready: boolean) {
      if (!sent || reply !== sequence) {
        return;
      }
      waiting = false;
      if (!latest) {
        return;
      }
      if (clear) {
        const reset = clear;
        clear = undefined;
        dispatch(reset);
      } else if (sent !== latest) {
        dispatch(latest);
      } else {
        // Theme changes and the end of an animation can reply to the same
        // sequence again without a new editor transaction.
        painted(sent, ready);
      }
    },
    suspend() {
      latest = clear = undefined;
    },
  };
}
