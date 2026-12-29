import type { ExtensionCtx, SessionMessage } from "../types";
import { taskDirective, userText, type TaskDirective } from "../approval/task-limits";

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

function leafOf(ctx: ExtensionCtx): string | null | undefined {
  try {
    const sm = ctx.sessionManager;
    const leaf = sm?.getLeafId?.();
    if (sm?.getEntry && (leaf === null || (typeof leaf === "string" && leaf))) return leaf;
  } catch { /* No verifiable branch. */ }
}

function appendedUser(
  ctx: ExtensionCtx, previous: string | null, leaf: string | null, visit?: (message: SessionMessage) => void,
  expected?: string,
): boolean {
  const sm = ctx.sessionManager;
  // A positive continuity check requires an intact anchor. A restrictive
  // scan still needs to see newly delivered stops after an anchor is pruned.
  if (!sm?.getEntry || (!visit && previous && sm.getEntry(previous)?.id !== previous)) throw new Error();
  let cursor = leaf;
  const seen = new Set<string>();
  let linked = false;
  while (cursor !== previous) {
    if (cursor === null && visit) break;
    if (!cursor || seen.has(cursor)) throw new Error();
    seen.add(cursor);
    const entry = sm.getEntry(cursor);
    if (!entry || entry.id !== cursor) throw new Error();
    cursor = entry.parentId;
    // OMP inserts metadata and a prelude before the first user message.
    // These entries only link the chain. They never satisfy an input.
    if (entry.type === "custom" || entry.type === "custom_message") continue;
    if (entry.type !== "message" || !entry.message?.role) {
      if (visit) continue;
      throw new Error();
    }
    if (entry.message.role === "user") {
      if (expected !== undefined && (linked || userText(entry.message, expected.length) !== expected)) throw new Error();
      linked = true;
      visit?.(entry.message);
    }
  }
  return linked;
}

// Each in-flight decision has its own cursor, even when no input hook ran.
// Hosts without branch access still have cancellation and queue checks.
export function watchReviewHistory(ctx: ExtensionCtx, requireBranch = false, anchor?: string): () => boolean {
  let previous = anchor ?? leafOf(ctx);
  return () => {
    if (previous === undefined) return requireBranch;
    const leaf = leafOf(ctx);
    if (leaf === previous) {
      if (!requireBranch) return false;
      try { return !leaf || ctx.sessionManager?.getEntry?.(leaf)?.id !== leaf; }
      catch { return true; }
    }
    try {
      if (leaf === undefined || appendedUser(ctx, previous, leaf)) return true;
      previous = leaf;
      return false;
    } catch {
      return true;
    }
  };
}

/** An approval belongs to both the current call and the current session. */
export function reviewSignal(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const active = [...new Set(signals.filter((s): s is AbortSignal => !!s))];
  return active.length > 1 ? AbortSignal.any(active) : active[0];
}

// A live ceiling can only restrict the ordinary gate. Linked children
// see the same object so only one dispatch can consume it.
export type RestartDialog = { owner: AbortSignal; host: Pick<ExtensionCtx, "hasUI" | "ui">; asked: boolean };
export type RestartUse = { command: string; child: boolean; spent: boolean; dialog?: RestartDialog };
type TaskRead = { id: string; target: string; max: number; live: () => boolean; command?: string; cwd: string; model: string };
type TaskLimits = Pick<TaskDirective, "script" | "traceSeconds"> &
  { max: number; delegateLogsOnly?: boolean; restart?: string; once?: RestartUse };

function restrict(state: TaskLimits, limit?: TaskDirective): void {
  if (limit?.logs === "delegate-logs") state.delegateLogsOnly = true;
  if (typeof limit?.logs === "number") state.max = Math.min(state.max, limit.logs);
  if (limit?.restart === "deny") state.restart = "deny";
  if (typeof limit?.restart === "object") state.restart ??= limit.restart.command;
  if (limit?.script === "deny") state.script = "deny";
  if (limit?.script === "verify") state.script ??= "verify";
  if (limit?.traceSeconds !== undefined) state.traceSeconds = Math.min(state.traceSeconds ?? Infinity, limit.traceSeconds);
}

// OMP rebinds the extension factory for each subagent. Only share a live
// restriction, never a permission, a transcript or an approval decision.
type RootLimits = { read?: () => (TaskLimits & { signal: AbortSignal; parentRead?: TaskRead }) | undefined };
const taskRoots = new WeakMap<object, RootLimits>();

/** A dialog or model answer cannot authorize work after its session ends. */
export class SessionLifetimes {
  private readonly active = new Map<string | undefined, AbortController>();
  private readonly parents = new Map<string, RootLimits>();

  private readonly taskLimits = new Map<string, TaskLimits & { leaf?: string | null }>();

  private readonly turns = new Map<string | undefined, {
    pending: AbortController;
    leaf?: string | null;
    ready: boolean;
    pendingLimit?: TaskDirective;
    taskRead?: TaskRead | null;
    carryText?: string;
    // Hold only until the live delivery and the active branch agree.
    input?: string;
    delivered?: boolean;
    delegate?: string;
    restart?: { text: string; use: RestartUse };
  }>();

  constructor(private readonly expire?: (id: string, keep?: string) => void) {}

  canDelegateRead(ctx: ExtensionCtx): boolean {
    const turn = this.turns.get(sessionIdOf(ctx));
    return !!turn?.delegate && !turn.pendingLimit && this.workflowReady(ctx);
  }

  // Reference the original confirmation only. Multiple scopes are ambiguous.
  bindRead(id: string, read: TaskRead | null): void {
    const turn = this.turns.get(id);
    if (turn?.ready) turn.taskRead = turn.taskRead === undefined ? read : null;
  }

  linkTask(ctx: ExtensionCtx): void {
    const id = sessionIdOf(ctx);
    if (!id || !ctx.agent) return;
    let key: object | undefined;
    try { key = ctx.sessionManager?.getArtifactManager?.(); } catch { return; }
    if (!key || typeof key !== "object") return;
    if (ctx.agent.kind === "sub") {
      const root = taskRoots.get(key);
      if (root) this.parents.set(id, root);
    } else if (ctx.agent.kind === "main") {
      const root: RootLimits = { read: () => {
        if (taskRoots.get(key) !== root || sessionIdOf(ctx) !== id) return;
        try {
          if (ctx.hasPendingMessages?.()) {
            if (this.turns.get(id)?.taskRead) this.invalidateTurn(id);
            return;
          }
        } catch {
          if (this.turns.get(id)?.taskRead) this.invalidateTurn(id);
          return;
        }
        const read = this.turns.get(id)?.taskRead;
        const parentRead = read?.command && read.live() && this.workflowReady(ctx) ? read : undefined;
        return { ...this.localLimits(ctx), signal: this.pending(id), parentRead };
      } };
      taskRoots.set(key, root);
      this.signal(id).addEventListener("abort", () => {
        // A late child must not silently switch to a new root or lose a cap.
        delete root.read;
      }, { once: true });
    }
  }

  linked(ctx: ExtensionCtx): boolean {
    const id = sessionIdOf(ctx);
    return !!id && this.parents.has(id);
  }

  taskGuard(ctx: ExtensionCtx): (TaskLimits & { signal?: AbortSignal; parentRead?: TaskRead }) | undefined {
    const id = sessionIdOf(ctx);
    const root = id && this.parents.get(id);
    const local = this.localLimits(ctx);
    if (!root) return local;
    const parent = root.read?.();
    if (!parent) return;
    // A child cannot opt itself into a delegation or relax a local stop.
    const combined = { ...parent, max: Math.min(parent.max, local.max) };
    restrict(combined, { script: local.script, traceSeconds: local.traceSeconds });
    if (local.restart) return { ...combined, restart: "deny", once: undefined };
    return combined;
  }

  pending(id?: string): AbortSignal {
    if (!this.turns.has(id)) this.turns.set(id, { pending: new AbortController(), ready: false });
    return this.turns.get(id)!.pending.signal;
  }

  input(ctx: ExtensionCtx, event?: unknown, trackInput = false): void {
    const id = sessionIdOf(ctx);
    const old = this.turns.get(id);
    // An input may be withdrawn or coalesced. Never count expected deliveries.
    const pendingLimit = event && typeof event === "object" && "text" in event &&
      (!("source" in event) || event.source !== "extension")
      ? taskDirective({ role: "user", content: event.text }) : undefined;
    let restart, input: string | undefined;
    let taskRead: TaskRead | undefined, carryText: string | undefined, delegate: string | undefined;
    if (event && typeof event === "object" && "source" in event &&
        (event.source === "interactive" || event.source === "rpc") &&
        "text" in event && typeof event.text === "string" &&
        (!("images" in event) || !event.images || (Array.isArray(event.images) && !event.images.length))) {
      if (trackInput) input = event.text;
      // logLimit accepts a leading clause for stops. Inheritance requires a
      // standalone reduction or an explicit repeat of the current target and cap.
      const max = pendingLimit?.logs;
      const single = !/[.!。！；;，\r\n]/u.test(event.text.trim().replace(/[.!。！]$/u, ""));
      if (single && max === "delegate-logs") delegate = event.text;
      const read = old?.taskRead;
      if (old?.ready && read) {
        const repeat = pendingLimit?.continueRead;
        const same = repeat && repeat.target === read.target && repeat.lines === read.max &&
          read.max <= this.localLimits(ctx).max;
        const lower = single && typeof max === "number" && max > 0 && max < read.max &&
          max < this.localLimits(ctx).max;
        if ((same || lower) && read.live() && this.workflowReady(ctx)) {
          taskRead = { ...read, max: lower ? max : read.max, command: undefined };
          carryText = event.text;
        }
      }
      if (typeof pendingLimit?.restart === "object") {
        restart = { text: event.text, use: { command: pendingLimit.restart.command, child: false, spent: false } };
      } else if (pendingLimit?.restart === "delegate" && old?.restart && !old.pendingLimit &&
          !old.restart.use.child && !old.restart.use.spent && this.workflowReady(ctx)) {
        // Only the immediately preceding live ceiling can be delegated.
        restart = { text: event.text, use: old.restart.use };
        if (ctx.agent?.kind === "main" && ctx.hasUI) {
          restart.use.dialog = { owner: this.signal(id), host: { hasUI: true, ui: ctx.ui }, asked: false };
        }
      }
    }
    this.turns.set(id, { pending: new AbortController(), leaf: leafOf(ctx), ready: false, pendingLimit, restart, taskRead, carryText, delegate, input });
    if (id) this.expire?.(id, taskRead?.id);
    old?.pending.abort();
  }

  /** A saved range may be reviewed only against a delivered, user-originated input. */
  canRecheck(ctx: ExtensionCtx): boolean {
    return this.workflowReady(ctx) && this.turns.get(sessionIdOf(ctx))?.delivered === true;
  }

  /** Only traverse entries appended since the last check. A rewind, compaction
   * or unexpected user message invalidates the turn, even without an input event. */
  workflowReady(ctx: ExtensionCtx): boolean {
    const id = sessionIdOf(ctx);
    const turn = id && this.turns.get(id);
    if (!this.expire || !id || !turn || turn.leaf === undefined) return false;
    const leaf = leafOf(ctx);
    try {
      if (leaf === undefined) throw new Error();
      // The host owns queue state. A missing signal cannot establish an empty queue.
      if (ctx.hasPendingMessages?.() !== false) {
        if (turn.ready || turn.taskRead) this.invalidateTurn(id);
        return false;
      }
      if (turn.carryText && turn.pendingLimit) return false;
      const linked = appendedUser(ctx, turn.leaf, leaf, undefined, !turn.ready ? turn.carryText ?? turn.delegate ?? turn.restart?.text ??
        (turn.delivered ? turn.input : undefined) : undefined);
      if (linked) turn.input = undefined;
      if (turn.ready && linked) throw new Error();
      turn.leaf = leaf;
      turn.ready ||= linked;
      return turn.ready;
    } catch {
      this.invalidateTurn(id);
      return false;
    }
  }

  signal(id?: string): AbortSignal {
    const controller = this.active.get(id) ?? new AbortController();
    this.active.set(id, controller);
    return controller.signal;
  }

  // Events and history are complementary. Pi may deliver before appending
  // the entry, and SDK users may append without an input event. Keep only
  // a cursor and the strictest limits. A rewind must not undo an observed stop.
  private localLimits(ctx: ExtensionCtx): TaskLimits {
    const id = sessionIdOf(ctx);
    const state = (id && this.taskLimits.get(id)) || { max: Infinity };
    const leaf = leafOf(ctx);
    if (leaf !== undefined && state.leaf !== leaf) {
      try {
        appendedUser(ctx, state.leaf ?? null, leaf, message => {
          restrict(state, taskDirective(message));
        });
        state.leaf = leaf;
      } catch { /* Never advance past an unreadable entry. Retry on the next check. */ }
      if (id) this.taskLimits.set(id, state);
    }
    // Input freezes reuse before delivery. An undelivered, withdrawn input
    // never writes the session cap and a fresh input replaces it.
    const turn = this.turns.get(id);
    // History can force a fresh decision, never mint or replenish a use.
    // A positive match also needs live input, delivery and branch continuity.
    const once = turn?.restart && !turn.pendingLimit && this.workflowReady(ctx) ? turn.restart.use : undefined;
    if (once) state.restart = once.command;
    const { max, delegateLogsOnly, restart, script, traceSeconds } = state;
    const effective: TaskLimits = { max, delegateLogsOnly, restart, script, traceSeconds, once };
    restrict(effective, turn?.pendingLimit);
    if (typeof turn?.pendingLimit?.restart === "object") effective.restart = "deny";
    return effective;
  }

  // SDK calls can deliver a user message without a preceding input event.
  // Cancel older work, but do not turn delivery itself into a new permission.
  delivered(id?: string, message?: SessionMessage): void {
    const limit = message && taskDirective(message);
    if (id && limit !== undefined) {
      const state = this.taskLimits.get(id) ?? { max: Infinity };
      restrict(state, limit);
      this.taskLimits.set(id, state);
    }
    const turn = this.turns.get(id);
    if (!turn || turn.ready) return this.invalidateTurn(id);
    turn.delivered = !!turn.input && !!message && userText(message, turn.input.length) === turn.input;
    if (!turn.delivered) turn.input = undefined;
    if (!message || !turn.pendingLimit || userText(message) !== turn.delegate) turn.delegate = undefined;
    if (turn.carryText && (!message || !turn.pendingLimit || userText(message) !== turn.carryText ||
        (limit?.continueRead?.lines ?? limit?.logs) !== turn.taskRead?.max)) return this.invalidateTurn(id);
    if (!message || !turn.pendingLimit || !turn.restart || userText(message) !== turn.restart.text ||
        (typeof limit?.restart !== "object" && limit?.restart !== "delegate")) turn.restart = undefined;
    else if (limit.restart === "delegate") turn.restart.use.child = true;
    turn.pendingLimit = undefined;
    const old = turn.pending;
    turn.pending = new AbortController();
    old.abort();
  }

  invalidateTurn(id?: string): void {
    const turn = this.turns.get(id);
    this.turns.delete(id);
    if (id) this.expire?.(id);
    turn?.pending.abort();
  }

  end(id?: string): void {
    if (id) {
      this.parents.delete(id);
      this.taskLimits.delete(id);
    }
    this.invalidateTurn(id);
    this.active.get(id)?.abort();
    this.active.delete(id);
  }
}
