import { isDeepStrictEqual } from "node:util";
import type { ExtensionCtx, HostRequest, HostResolution, ToolCallEvent, ToolResultEvent } from "../types";
import type { GateAuthorization } from "../tools/gate";
import type { ApprovalCommand } from "./command";
import { sessionIdOf, watchReviewHistory, type SessionLifetimes } from "./session";

type Allowed = Extract<GateAuthorization, { allowed: true }>;
type Review = (signal: AbortSignal, afterSuccess: (save: () => void) => void) => Promise<GateAuthorization>;
type Call = {
  session?: string;
  cwd?: string;
  agent?: string;
  parent?: string;
  tool: string;
  id?: string;
  input: ToolCallEvent["input"];
  decision?: Allowed;
  stale?: () => boolean;
  approvalId?: string;
  dispatched: boolean;
  save?: () => void;
};

function key(ctx: ExtensionCtx, event: ToolCallEvent | ToolResultEvent) {
  return JSON.stringify([sessionIdOf(ctx), ctx.agent?.id, event.parentToolCallId, event.toolName, event.toolCallId]);
}

function matches(call: Call, event: ToolCallEvent | ToolResultEvent, ctx: ExtensionCtx) {
  return call.cwd === ctx.cwd && call.agent === ctx.agent?.id && call.parent === event.parentToolCallId &&
    isDeepStrictEqual(call.input, event.input);
}

const block = (reason: string) => ({ block: true as const, reason });

/** Keep a decision only until its matching execution, cancellation or end of turn. */
export class Dispatch {
  private readonly calls = new Map<string, Call>();

  constructor(private readonly finalCheck: boolean, private readonly command: ApprovalCommand,
    private readonly lifetimes: SessionLifetimes) {}

  async review(event: ToolCallEvent, ctx: ExtensionCtx, review: Review) {
    const session = sessionIdOf(ctx);
    const { toolName, toolCallId } = event;
    const id = key(ctx, event);
    if (this.finalCheck && (!toolCallId || this.calls.has(id))) {
      return block("Smart Approve: missing or duplicate call identity");
    }
    const call: Call = {
      session, tool: toolName, id: toolCallId, cwd: ctx.cwd, agent: ctx.agent?.id,
      parent: event.parentToolCallId, input: structuredClone(event.input), dispatched: false,
    };
    // Even an unflagged operation may wait for host approval or a rewrite.
    const input = this.finalCheck && this.lifetimes.pending(session);
    const changed = input && watchReviewHistory(ctx);
    const controller = new AbortController();
    if (this.finalCheck) this.calls.set(id, call);
    else this.calls.delete(id);
    let keep = false;
    try {
      const decision = await review(controller.signal, save => { if (toolCallId) call.save = save; });
      if (!decision.allowed) return block(decision.result.content[0]?.text || "Blocked by Smart Approve");
      if (ctx.signal?.aborted || session !== sessionIdOf(ctx) || toolCallId !== event.toolCallId ||
          toolName !== event.toolName || !matches(call, event, ctx) || (this.finalCheck && this.calls.get(id) !== call)) {
        return block("Smart Approve review cancelled or input changed");
      }
      call.decision = decision;
      if (!decision.source && input && changed) {
        call.stale = () => {
          try { return input.aborted || changed() || ctx.hasPendingMessages?.() === true; }
          catch { return true; }
        };
      }
      if (this.finalCheck) decision.release?.();
      else {
        const stopped = this.commit(call, toolName, ctx);
        if (stopped) return stopped;
        if (toolCallId && call.save) this.calls.set(id, call);
      }
      keep = !!toolCallId && (this.finalCheck || !!call.save);
    } finally {
      if (!keep && this.calls.get(id) === call) this.calls.delete(id);
      if (!call.dispatched && !keep) controller.abort();
    }
  }

  private commit(call: Call, name: string, ctx: ExtensionCtx) {
    const stopped = call.decision?.commit?.();
    if (stopped) {
      this.command.recordDispatch(ctx, name, "expired");
      return block(stopped.content[0]?.text || "Smart Approve decision expired");
    }
    call.dispatched = true;
  }

  final(event: ToolCallEvent & { masked: boolean }, ctx: ExtensionCtx, enabled: boolean) {
    const id = key(ctx, event);
    const call = this.calls.get(id);
    if (!enabled && !call) return;
    // A placeholder cannot establish that this invocation matches a saved permission.
    const changed = call && (!matches(call, event, ctx) ||
      (event.masked !== false && call.decision?.source === "allowlist"));
    if (!enabled || !call?.decision || call.dispatched || ctx.signal?.aborted || changed || call.stale?.()) {
      if (!call?.dispatched) this.calls.delete(id);
      this.command.recordDispatch(ctx, event.toolName, changed ? "changed" : "expired");
      return block("Smart Approve: final input changed or review unavailable. Submit a fresh call.");
    }
    const stopped = this.commit(call, event.toolName, ctx);
    if (stopped || (!call.decision.source && !call.approvalId)) this.calls.delete(id);
    // Placeholders cannot establish equivalence for a reusable permission.
    if (event.masked !== false) call.save = undefined;
    return stopped;
  }

  requested(event: HostRequest, ctx: ExtensionCtx, relay: boolean) {
    if (!event.approvalId || !event.sessionId || event.sessionId !== sessionIdOf(ctx)) return;
    // Broker notifications omit the parent and agent IDs. Do not guess when
    // two concurrent loops have received the same provider call ID.
    const candidates = [...this.calls.values()].filter(c => c.session === event.sessionId &&
      c.id === event.toolCallId && c.tool === event.toolName);
    if (candidates.length !== 1) return;
    const [call] = candidates;
    if (!call?.decision || call.approvalId || call.dispatched) return;
    call.approvalId = event.approvalId;
    if (!relay || call.decision.source !== "user" || call.parent !== undefined ||
        (event.toolName !== "bash" && event.toolName !== "eval") || !ctx.hasUI ||
        ctx.agent?.kind === "sub" || ctx.agent?.id !== call.agent || ctx.cwd !== call.cwd ||
        ctx.signal?.aborted || !ctx.resolveToolApproval || !ctx.getPendingToolApprovals) return;
    // The local prompt shows the command or cell. Keep OMP's own dialog for
    // calls with extra options such as a different cwd or a background service.
    if (Object.keys(call.input).some(field => call.tool === "bash"
      ? field !== "command" : field !== "code" && field !== "language")) return;
    // The notification is shared with other observers. Check the broker's own
    // snapshot before answering and leave all ambiguous cases to the host.
    const eligible = (request: HostRequest) => request.source === "mode" && request.answerable === true &&
      request.masked === false && request.safetyChecks === false && !request.signal?.aborted &&
      isDeepStrictEqual(request.input, call.input);
    let open: HostRequest[];
    try {
      if (!eligible(event) || ctx.hasPendingMessages?.() !== false || !call.decision.current?.()) return;
      open = ctx.getPendingToolApprovals().filter(item => item.sessionId === event.sessionId &&
        item.toolName === event.toolName && item.toolCallId === event.toolCallId);
    } catch { return; }
    if (open.length === 1 && open[0].approvalId === event.approvalId && eligible(open[0])) {
      ctx.resolveToolApproval(event.approvalId, "once", { reason: "Confirmed by user in Smart Approve" });
    }
  }

  resolved(event: HostResolution, ctx: ExtensionCtx) {
    if (!event.approvalId || event.sessionId !== sessionIdOf(ctx)) return;
    for (const [id, call] of this.calls) {
      if (call.approvalId !== event.approvalId || call.session !== event.sessionId ||
          call.tool !== event.toolName || call.id !== event.toolCallId) continue;
      if (!event.approved) this.calls.delete(id);
      this.command.recordHostDecision(ctx, event.toolName, event.approved, event.by);
      return;
    }
  }

  result(event: ToolResultEvent, ctx: ExtensionCtx) {
    const id = key(ctx, event);
    const call = this.calls.get(id);
    if (!call) return;
    this.calls.delete(id);
    if (!call.dispatched || !matches(call, event, ctx)) return;
    if (event.isError === false) call.save?.();
    if (this.finalCheck && (call.decision?.source || call.approvalId)) {
      this.command.recordDispatch(ctx, event.toolName, event.isError === false ? "success" : "failed");
    }
  }

  clear(session?: string, agent?: string) {
    for (const [id, call] of this.calls) {
      if (call.session === session && (agent === undefined || call.agent === agent)) this.calls.delete(id);
    }
  }
}
