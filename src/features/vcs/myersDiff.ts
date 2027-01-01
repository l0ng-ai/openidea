/**
 * The shortest diff of two strings, after Myers' O(ND) algorithm, as IntelliJ's merge tool
 * computes it (`Diff.buildChanges`, `MyersLCS`). The diff of `@codemirror/merge` takes
 * shortcuts that are not always the shortest diff: around a stretch of repeated lines it can
 * line up the same text in two ways, depending on edits far away. A merge compares the base
 * with each side, so two sides with the same text there would not have the same changes.
 */

/** A change between `a` and `b`: `a.slice(fromA, toA)` became `b.slice(fromB, toB)`. */
export interface Edit {
  fromA: number;
  toA: number;
  fromB: number;
  toB: number;
}

/**
 * The changes of a shortest diff from `a` to `b`, or `null` when it takes more than
 * `maxCost` insertions and deletions (IntelliJ's `FilesTooBigForDiffException`). The
 * memory grows with the square of the cost.
 */
export function myersDiff(a: string, b: string, maxCost = 2000): Edit[] | null {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  if (!n && !m) return [];
  if (!n || !m) return [{ fromA: start, toA: endA, fromB: start, toB: endB }];

  const limit = Math.min(n + m, maxCost);
  const offset = limit + 1;
  // v[offset + k]: the furthest x reached on diagonal k (x - y = k).
  const v = new Int32Array(2 * limit + 3);
  // The diagonals -d..d of v after each cost d, to walk the path back.
  const trace: Int32Array[] = [];
  for (let d = 0; d <= limit; d++) {
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!);
      let x = down ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a.charCodeAt(start + x) === b.charCodeAt(start + y)) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        trace.push(v.slice(offset - d, offset + d + 1));
        return backtrack(trace, n, m, start);
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
  }
  return null;
}

/** The changes along the path `trace` found to (n, m), shifted by `start`. */
function backtrack(trace: readonly Int32Array[], n: number, m: number, start: number): Edit[] {
  // One insertion or deletion per cost, from the end.
  const steps: Edit[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const prev = trace[d - 1]!;
    const at = (k: number) => prev[k + d - 1]!;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const pk = down ? k + 1 : k - 1;
    const px = at(pk);
    const py = px - pk;
    steps.push(down ? { fromA: px, toA: px, fromB: py, toB: py + 1 } : { fromA: px, toA: px + 1, fromB: py, toB: py });
    x = px;
    y = py;
  }
  const out: Edit[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    const last = out[out.length - 1];
    if (last && last.toA === start + s.fromA && last.toB === start + s.fromB) {
      last.toA = start + s.toA;
      last.toB = start + s.toB;
    } else {
      out.push({ fromA: start + s.fromA, toA: start + s.toA, fromB: start + s.fromB, toB: start + s.toB });
    }
  }
  return out;
}
