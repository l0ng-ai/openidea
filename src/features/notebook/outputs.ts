import type { NotebookCell, NotebookOutputEvent, NotebookSnapshot } from "@/bindings";
import { stripAnsi } from "@/ui/ansi";

export type JsonObject = Record<string, unknown>;
export function object(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}
/** Notebook keys such as `__proto__` or `constructor` name data, never inherited members. */
export function own(value: unknown, key: string): unknown {
  const record = object(value);
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
export function mimeText(value: unknown): string {
  return typeof value === "string"
    ? value
    : Array.isArray(value)
      ? value.filter((v) => typeof v === "string").join("")
      : "";
}

/** Whether an output block represents stderr or an execution error. */
export function isErrorOutput(value: unknown): boolean {
  const output = object(value);
  return output.output_type === "error" || (output.output_type === "stream" && output.name === "stderr");
}

/** Full error text (traceback lines or `ename: evalue`) before preview truncation. */
export function errorOutputText(value: unknown): string {
  const output = object(value);
  if (Array.isArray(output.traceback) && output.traceback.length > 0) {
    return output.traceback.map(mimeText).join("\n");
  }
  const ename = mimeText(output.ename);
  const evalue = mimeText(output.evalue);
  if (ename && evalue) return `${ename}: ${evalue}`;
  return ename || evalue;
}

/** Plain text copied for one output block, with ANSI escapes removed and without truncation. */
export function outputCopyText(value: unknown): string | null {
  const output = object(value);
  switch (output.output_type) {
    case "stream": {
      const text = stripAnsi(mimeText(output.text));
      return text || null;
    }
    case "error": {
      const text = stripAnsi(errorOutputText(output));
      return text || null;
    }
    case "display_data":
    case "execute_result": {
      const bundle = object(output.data);
      const plain = mimeText(bundle["text/plain"]);
      if (plain) {
        const text = stripAnsi(plain);
        if (text) return text;
      }
      const hasImage =
        !!mimeText(bundle["image/png"]) || !!mimeText(bundle["image/jpeg"]) || !!mimeText(bundle["image/svg+xml"]);
      if (!hasImage) {
        const html = mimeText(bundle["text/html"]);
        if (html) return html;
        const javascript = mimeText(bundle["application/javascript"]) || mimeText(bundle["text/javascript"]);
        if (javascript) return javascript;
      }
      return null;
    }
    default:
      return null;
  }
}

/** Concatenates either the normal outputs or the error outputs of a cell for copying. */
export function cellOutputText(outputs: readonly unknown[], kind: "normal" | "error"): string | null {
  let joined = "";
  for (const value of outputs) {
    if ((kind === "error") !== isErrorOutput(value)) continue;
    const text = outputCopyText(value);
    if (!text) continue;
    if (joined && !joined.endsWith("\n") && !text.startsWith("\n")) joined += "\n";
    joined += text;
  }
  return joined || null;
}

type ReductionState = {
  snapshot: NotebookSnapshot;
  version: number;
  dirty: boolean;
  refresh: boolean;
  applied: boolean;
  cells: NotebookCell[] | null;
  positions: Map<string, number[]> | null;
};

function reductionState(snapshot: NotebookSnapshot): ReductionState {
  return {
    snapshot,
    version: snapshot.version,
    dirty: snapshot.dirty,
    refresh: false,
    applied: false,
    cells: null,
    positions: null,
  };
}

function cellIndices(cells: readonly NotebookCell[]): Map<string, number[]> {
  const indices = new Map<string, number[]>();
  for (let index = 0; index < cells.length; index++) {
    const id = cells[index]!.id;
    const list = indices.get(id);
    if (list) list.push(index);
    else indices.set(id, [index]);
  }
  return indices;
}

function reductionResult(state: ReductionState): { snapshot: NotebookSnapshot; refresh: boolean } {
  if (!state.applied) return { snapshot: state.snapshot, refresh: state.refresh };
  return {
    snapshot: {
      ...state.snapshot,
      cells: state.cells ?? state.snapshot.cells,
      version: state.version,
      dirty: state.dirty,
    },
    refresh: state.refresh,
  };
}

/** Transient protocol state belongs to an execution, never to persisted MIME bundles. */
export class OutputReducer {
  private waiting = new Set<string>();
  private recovering = false;
  reset() {
    this.waiting.clear();
    this.recovering = false;
  }
  /** A lost Channel event can hide a transient wait-clear, not just a byte revision. */
  recover() {
    this.recovering = true;
  }

  reduce(snapshot: NotebookSnapshot, event: NotebookOutputEvent): { snapshot: NotebookSnapshot; refresh: boolean } {
    const state = reductionState(snapshot);
    this.apply(state, event);
    return reductionResult(state);
  }

  /** Folds a frame's events in order, cloning the cell list and snapshot at most once. */
  reduceBatch(
    snapshot: NotebookSnapshot,
    events: readonly NotebookOutputEvent[],
  ): { snapshot: NotebookSnapshot; refresh: boolean } {
    const state = reductionState(snapshot);
    for (const event of events) this.apply(state, event);
    return reductionResult(state);
  }

  /** Applies one event's rules to the running state shared by `reduce` and `reduceBatch`. */
  private apply(state: ReductionState, event: NotebookOutputEvent) {
    if (event.id !== state.snapshot.id) return;
    const content = object(event.content);
    // A source acknowledgement may overtake a transient backend wait-clear.
    if (event.kind === "clear_output" && content.wait === true) this.waiting.add(event.cell);
    if (event.version <= state.version) return;
    const producesOutput = ["stream", "display_data", "execute_result", "error", "update_display_data"].includes(
      event.kind,
    );
    // A full snapshot may already include the output that consumed this clear.
    // Reconcile instead of clearing locally a second time after that snapshot.
    const deferredClear = producesOutput && this.waiting.delete(event.cell);
    const refresh =
      this.recovering ||
      deferredClear ||
      event.kind === "update_display_data" ||
      event.version > state.version + 1 ||
      event.changedCells.some((id) => id !== event.cell);
    // A gap or cross-cell display update needs backend display-id knowledge. Do not
    // advance the local revision until get() has repaired the authoritative state.
    if (refresh) {
      if (event.kind === "clear_output" && content.wait === true) this.waiting.add(event.cell);
      else if (producesOutput || (event.kind === "clear_output" && content.wait !== true))
        this.waiting.delete(event.cell);
      state.refresh = true;
      return;
    }
    state.applied = true;
    state.version = event.version;
    state.dirty = event.dirty;
    const cells = (state.cells ??= state.snapshot.cells.slice());
    const positions = (state.positions ??= cellIndices(state.snapshot.cells));
    for (const index of positions.get(event.cell) ?? []) {
      const cell = cells[index]!;
      let outputs: unknown[] = cell.outputs;
      let executionCount = cell.executionCount;
      let metadata = cell.metadata;
      if (event.kind === "execution_timing") {
        const execution = { ...object(own(metadata, "execution")), [String(content.key)]: content.date };
        metadata = { ...object(metadata), execution } as typeof metadata;
      } else if (event.kind === "clear_output") {
        if (content.wait === true) this.waiting.add(cell.id);
        else {
          this.waiting.delete(cell.id);
          outputs = [];
        }
      } else if (event.kind === "execute_input") {
        executionCount = typeof content.execution_count === "number" ? content.execution_count : null;
      } else if (["stream", "display_data", "execute_result", "error"].includes(event.kind)) {
        // Strip transient from the UI copy too; authoritative persistence is backend-owned.
        const { transient: _transient, ...body } = content;
        const last = object(outputs.at(-1));
        if (event.kind === "stream" && last.output_type === "stream" && last.name === body.name) {
          outputs = [...outputs.slice(0, -1), { ...last, text: mimeText(last.text) + mimeText(body.text) }];
        } else {
          outputs = [...outputs, { ...body, output_type: event.kind }];
        }
      }
      cells[index] = { ...cell, outputs: outputs as typeof cell.outputs, executionCount, metadata };
    }
  }
}
