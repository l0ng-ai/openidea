type AnyFunction = (...args: never[]) => unknown;
type Lazy<F> = F extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;

/**
 * `name` of a module that loads on the first call: an action, menu or command names the behaviour,
 * and its dialogs and logic stay out of start-up. Calls run in order, also those made while the
 * module loads. A failed load rejects that call and is tried again by the next one.
 *
 * For what a call does, not for what it returns synchronously: a predicate, a React hook or a store
 * other start-up code reads belongs in a small module imported directly.
 */
export function lazyFunction<K extends string, M extends Record<K, AnyFunction>>(
  load: () => Promise<M>,
  name: K,
): Lazy<M[K]> {
  let pending: Promise<M> | null = null;
  const call = async (...args: never[]) => {
    pending ??= load().catch((error: unknown) => {
      pending = null;
      throw error;
    });
    const module = await pending;
    return await module[name](...args);
  };
  return call as Lazy<M[K]>;
}
