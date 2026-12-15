import type { ExtensionCtx } from "../types";

/** Public session id, when the host exposes a stable one. */
export function sessionIdOf(
  ctx: Pick<ExtensionCtx, "sessionManager"> | undefined,
): string | undefined {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.trim() ? id.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** An approval belongs to both the current call and the current session. */
export function reviewSignal(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const active = [...new Set(signals.filter((s): s is AbortSignal => !!s))];
  return active.length > 1 ? AbortSignal.any(active) : active[0];
}

/** A dialog or model answer cannot authorize work after its session ends. */
export class SessionLifetimes {
  private readonly active = new Map<string | undefined, AbortController>();

  signal(id?: string): AbortSignal {
    const controller = this.active.get(id) ?? new AbortController();
    this.active.set(id, controller);
    return controller.signal;
  }

  end(id?: string): void {
    this.active.get(id)?.abort();
    this.active.delete(id);
  }
}
