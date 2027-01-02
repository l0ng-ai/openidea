/**
 * A part of an open document shown as one side of a comparison (Compare with Clipboard on a
 * selection): typing in the pane edits the document, and edits made elsewhere show in the pane.
 */
import { ChangeSet, EditorState, Text, Transaction, type ChangeSpec, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { attachDocument, isExternalChange, remoteChange, type DocumentAttachment } from "@/editor/api";

/** The selected range, in the text the document had then. */
export interface FragmentRange {
  from: number;
  to: number;
  document: string;
}

interface Place {
  from: number;
  to: number;
  document: Text;
  text: Text;
  /** An edit replaced text across the range's edge, so where the part is now is unknown; the rest stays as it was. */
  lost: boolean;
}

/** Outlives the pane: a hidden tab unmounts it while the document goes on changing. */
const places = new WeakMap<FragmentRange, Place>();

/** What turned `before` into `after`, as one change. */
function changeBetween(before: Text, after: Text): ChangeSet {
  const a = before.toString();
  const b = after.toString();
  const most = Math.min(a.length, b.length);
  let head = 0;
  while (head < most && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < most - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return ChangeSet.of({ from: head, to: a.length - tail, insert: after.slice(head, b.length - tail) }, a.length);
}

export class Fragment {
  private place: Place;
  private doc: DocumentAttachment | null = null;
  private view: EditorView | null = null;
  private sending = false;
  private readonly stateListeners = new Set<() => void>();
  private readonly changeListeners = new Set<(changes: ChangeSet) => void>();

  constructor(
    range: FragmentRange,
    private readonly onLost: () => void,
  ) {
    let place = places.get(range);
    if (!place) {
      const { from, to } = range;
      const document = Text.of(range.document.split("\n"));
      place = { from, to, document, text: document.slice(from, to), lost: false };
      places.set(range, place);
    }
    this.place = place;
  }

  get text(): Text {
    return this.place.text;
  }

  get readOnly(): boolean {
    return !this.doc || this.doc.readOnly || this.place.lost;
  }

  get lost(): boolean {
    return this.place.lost;
  }

  attach(doc: DocumentAttachment): () => void {
    this.doc = doc;
    const contents = doc.contents();
    if (!contents.eq(this.place.document)) this.follow(changeBetween(this.place.document, contents));
    const stops = [
      doc.subscribeExternalChanges((changes) => {
        if (!this.sending) this.follow(changes);
      }),
      doc.subscribeReadOnly(this.changed),
    ];
    this.changed();
    return () => {
      for (const stop of stops) stop();
      this.doc = null;
      this.changed();
    };
  }

  /** `readOnly` may have changed. */
  subscribe = (listener: () => void) => {
    this.stateListeners.add(listener);
    return () => void this.stateListeners.delete(listener);
  };

  /** Edits made elsewhere, in the part's own offsets. */
  subscribeChanges(listener: (changes: ChangeSet) => void): () => void {
    this.changeListeners.add(listener);
    return () => void this.changeListeners.delete(listener);
  }

  readonly extension: Extension = [
    EditorState.changeFilter.of((tr) => isExternalChange(tr) || !this.readOnly),
    ViewPlugin.define((view) => {
      this.view = view;
      return {
        destroy: () => {
          if (this.view === view) this.view = null;
        },
      };
    }),
    EditorView.updateListener.of((update) => {
      for (const tr of update.transactions) if (tr.docChanged && !isExternalChange(tr)) this.send(tr);
    }),
  ];

  private changed = () => {
    for (const listener of this.stateListeners) listener();
  };

  private send(tr: Transaction) {
    if (!this.doc) return;
    const { place } = this;
    const changes: ChangeSpec[] = [];
    tr.changes.iterChanges((from, to, _fromB, _toB, insert) =>
      changes.push({ from: place.from + from, to: place.from + to, insert }),
    );
    this.sending = true;
    try {
      this.doc.edit(changes, tr.annotation(Transaction.userEvent));
    } finally {
      this.sending = false;
    }
    place.to = place.from + tr.newDoc.length;
    place.text = tr.newDoc;
    place.document = this.doc.contents();
  }

  /** Moves with an edit made elsewhere. Text inserted at an edge belongs to the part. */
  private follow(changes: ChangeSet) {
    const { place } = this;
    if (place.lost) return;
    const { from, to } = place;
    const inner: ChangeSpec[] = [];
    let crosses = false;
    changes.iterChanges((a, b, _fromB, _toB, insert) => {
      if ((a < from && b <= from) || (b > to && a >= to)) return;
      if (a >= from && b <= to) inner.push({ from: a - from, to: b - from, insert });
      else crosses = true;
    });
    if (crosses) {
      place.lost = true;
      this.changed();
      this.onLost();
      return;
    }
    place.document = changes.apply(place.document);
    place.from = changes.mapPos(from, -1);
    place.to = changes.mapPos(to, 1);
    const own = ChangeSet.of(inner, to - from);
    if (own.empty) return;
    place.text = own.apply(place.text);
    this.view?.dispatch({
      changes: own,
      annotations: [remoteChange.of(true), Transaction.addToHistory.of(false)],
    });
    for (const listener of this.changeListeners) listener(own);
  }
}

/** The part of `path` a comparison edits, attached to its document while mounted. */
export function useFragment(path: string, range: FragmentRange | undefined, onLost: () => void) {
  const fragment = useMemo(() => (range ? new Fragment(range, onLost) : null), [range, onLost]);
  useEffect(() => {
    if (!fragment) return;
    let detach: (() => void) | null | undefined;
    void attachDocument(path).then(
      (doc) => {
        if (detach === null) return doc.release();
        const stop = fragment.attach(doc);
        detach = () => {
          stop();
          doc.release();
        };
      },
      () => {},
    );
    return () => {
      detach?.();
      detach = null;
    };
  }, [path, fragment]);
  const status = useSyncExternalStore(fragment?.subscribe ?? noSubscription, () =>
    fragment?.lost ? "lost" : !fragment || fragment.readOnly ? "readOnly" : "editable",
  );
  return { fragment, readOnly: status !== "editable", lost: status === "lost" };
}

const noSubscription = () => () => {};
