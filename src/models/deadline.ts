/** Bound queueing, setup and work even when a provider ignores cancellation. */
export async function withDeadline<T>(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
  onTimeout?: () => void,
): Promise<T | null> {
  const controller = new AbortController();
  const cancellation = Promise.withResolvers<null>();
  const abort = (): void => {
    if (controller.signal.aborted) return;
    controller.abort();
    cancellation.resolve(null);
  };
  const onParentAbort = (): void => abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = timeoutMs > 0 && !controller.signal.aborted
    ? setTimeout(() => { abort(); onTimeout?.(); }, timeoutMs)
    : undefined;

  try {
    if (controller.signal.aborted) return null;
    const operation = Promise.resolve().then(() => run(controller.signal));
    const result = await Promise.race([operation, cancellation.promise]);
    return controller.signal.aborted ? null : result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
    abort();
  }
}
