/** Stands in for Tauri's `Channel`, which needs a Tauri runtime to be created. */
export class TestChannel<T> {
  onmessage: (message: T) => void = () => {};
}
