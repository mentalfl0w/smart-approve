import { waitForDialog } from "./dialog";

// A session can have several independent model requests, but only one
// visible prompt. A second review of the same grant waits for the first
// to finish before checking memory. Never share an answer or a verdict.
const pending = new WeakMap<object, Map<string, Promise<void>>>();

export const DIALOG = "dialog";

export async function inReviewTurn<T>(
  owner: object,
  key: string,
  signal: AbortSignal | undefined,
  review: () => Promise<T>,
  untilDispatch?: () => Promise<void> | undefined,
): Promise<T> {
  const turns = pending.get(owner) ?? new Map<string, Promise<void>>();
  pending.set(owner, turns);
  const previous = turns.get(key);
  const done = Promise.withResolvers<void>();
  // Cancelling the middle of a queue must not let the tail overtake its head.
  const tail = previous ? previous.then(() => done.promise) : done.promise;
  turns.set(key, tail);
  void tail.then(() => {
    if (turns.get(key) === tail) turns.delete(key);
  });

  try {
    if (previous) await waitForDialog(signal, () => previous);
    // The caller checks cancellation, session and target identity after waiting.
    return await review();
  } finally {
    done.resolve(untilDispatch?.());
  }
}
