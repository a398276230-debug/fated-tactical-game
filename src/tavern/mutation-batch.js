// Coalesce synchronous MutationObserver deliveries into one DOM scan per microtask.
export function createMutationBatch(callback, enqueue = queueMicrotask) {
  let queued = false;
  return () => {
    if (queued) return;
    queued = true;
    enqueue(() => {
      queued = false;
      callback();
    });
  };
}
