import { checkRegExp } from "./match";

self.onmessage = (event: MessageEvent<{ source: string; flags: string; sample: string }>) => {
  const { source, flags, sample } = event.data;
  // The time limit runs from here, not from the loading of the worker.
  self.postMessage("started");
  self.postMessage(checkRegExp(source, flags, sample));
};
