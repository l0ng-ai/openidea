/**
 * A weighted LRU whose bookkeeping does not keep editor documents/views alive.
 * WeakMap alone is insufficient: undo history and kept tabs can retain many keys.
 */
export function createPreviewCache<K extends object, V>(budget: number, maxEntries: number) {
  type Entry = { ref: WeakRef<K>; value: V; weight: number };
  const values = new WeakMap<K, Entry>();
  const order = new Map<WeakRef<K>, number>();
  let weight = 0;
  const remove = (ref: WeakRef<K>) => {
    weight -= order.get(ref) ?? 0;
    order.delete(ref);
    const key = ref.deref();
    if (key) values.delete(key);
  };
  return {
    get(key: K): V | undefined {
      const entry = values.get(key);
      if (!entry) return;
      order.delete(entry.ref);
      order.set(entry.ref, entry.weight);
      return entry.value;
    },
    set(key: K, value: V, cost: number): void {
      const previous = values.get(key);
      if (previous) remove(previous.ref);
      if (!Number.isFinite(cost) || cost < 0 || cost > budget) return;
      for (const ref of order.keys()) if (!ref.deref()) remove(ref);
      while (order.size && (weight + cost > budget || order.size >= maxEntries)) {
        remove(order.keys().next().value!);
      }
      const ref = new WeakRef(key);
      values.set(key, { ref, value, weight: cost });
      order.set(ref, cost);
      weight += cost;
    },
    delete(key: K): void {
      const entry = values.get(key);
      if (entry) remove(entry.ref);
    },
  };
}
