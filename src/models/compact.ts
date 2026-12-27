import { createHash } from "node:crypto";
import { compactKinds, type CompactKind, type CompactPassage } from "./compact-types";
import type { ReviewContext } from "./context";

export interface Turn {
  text: string;
  assistant: boolean;
  index: number;
  id?: string;
}

type Fragment = {
  turn: Turn;
  key: string;
  text: string;
  start: number;
  kind?: CompactKind;
  score: number;
};
const binding = (kind?: CompactKind) => kind === "limit" || kind === "change";
const widthFor = (budget: number) => Math.min(640, Math.max(8, Math.floor(budget / 3)));

function split(text: string, width: number) {
  const result: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + width, text.length);
    if (end < text.length) {
      const middle = start + Math.floor(width / 2);
      const stop = text.slice(middle, end).match(/.*(?:[。！？\n]|[.!?]\s)/su)?.[0];
      if (stop) end = middle + stop.length;
      if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    }
    result.push(text.slice(start, end));
    start = end;
  }
  return result;
}

function words(value: string) {
  return new Set(value.toLowerCase().match(/[\p{L}\p{N}]+/gu));
}

/** A session-local search index, not a permission store. A label is meaningful
 * only for the original passage and branch prefix seen by the reviewer. */
export class EvidenceIndex {
  private prepared?: { text: string; width: number; chunks: string[] };
  private readonly labels = new Map<string, { kind: CompactKind; through: string }>();

  prepare(text: string, budget: number) {
    const width = widthFor(budget);
    this.prepared = text.length > width ? { text, width, chunks: split(text, width) } : undefined;
  }

  project(turns: Turn[], subject: string, cap: number): ReviewContext {
    const width = widthFor(cap);
    const query = words(subject);
    const parts: Fragment[] = [];
    let prefix = "";
    const active = new Set<string>();
    for (const turn of turns) {
      prefix = createHash("sha256").update(JSON.stringify([prefix, turn.id, turn.index, turn.assistant, turn.text])).digest("hex");
      active.add(prefix);
      const chunks = this.prepared?.text === turn.text && this.prepared.width === width
        ? this.prepared.chunks : split(turn.text, width);
      let start = 0;
      for (const text of chunks) {
        const key = `${prefix}:${start}:${text.length}`;
        let score = 0;
        for (const word of words(text)) if (query.has(word)) score++;
        parts.push({ turn, key, text, start, score });
        start += text.length;
      }
    }
    for (const part of parts) {
      const label = this.labels.get(part.key);
      if (label && (binding(label.kind) || active.has(label.through))) part.kind = label.kind;
    }
    const newest = turns.at(-1)!;
    const next = parts.find(p => !p.kind && p.turn !== newest && !p.turn.assistant);
    const selected = new Set<Fragment>();
    let remaining = cap, safe = true;
    const keep = (p: Fragment) => {
      if (selected.has(p)) return true;
      if (p.text.length > remaining) return false;
      selected.add(p);
      remaining -= p.text.length;
      return true;
    };
    // Reserve the actual request, not just an earlier grant or a model summary.
    const current = parts.filter(p => p.turn === newest);
    if (newest.text.length <= cap) current.forEach(keep);
    else {
      keep(current.at(-1)!);
      keep(current[0]!);
      safe = false; // a missing part of the current instruction may be a correction
    }
    const groups = new Map<number, Fragment[]>();
    for (const p of parts) {
      const group = groups.get(p.turn.index);
      if (group) group.push(p); else groups.set(p.turn.index, [p]);
    }
    // The target may be in a different fragment of the same instruction.
    // Preserve the limit first, then its entire user/proposal pair before optional text.
    for (const p of parts) if (binding(p.kind) && !keep(p)) safe = false;
    for (const group of groups.values()) {
      if (group.some(p => binding(p.kind))) for (const p of group) if (!keep(p)) safe = false;
    }
    const rank = (p: Fragment) => p.turn.index === newest.index ? 5 : p === next ? 4 :
      !p.kind ? 3 : p.kind === "request" ? 2 : 1;
    const candidates = parts.filter(p => !selected.has(p) && p.kind !== "discard");
    candidates.sort((a, b) => rank(b) - rank(a) || b.score - a.score || b.turn.index - a.turn.index || a.start - b.start);
    for (const p of candidates) {
      if (p.turn.assistant) {
        const group = groups.get(p.turn.index)!;
        if (!group.some(q => !q.turn.assistant && selected.has(q))) {
          const reply = group.find(q => !q.turn.assistant)!;
          if (reply.text.length + p.text.length > remaining) continue;
          keep(reply);
        }
      }
      keep(p);
    }

    const passages: CompactPassage[] = [];
    const pending: Fragment[] = [];
    const dialogue: ReviewContext = [];
    const incomplete: string[] = [];
    for (const group of groups.values()) {
      if (!group.every(p => selected.has(p))) {
        for (const p of group) if (!binding(p.kind)) incomplete.push(p.key);
      }
      if (!group.some(p => selected.has(p))) continue;
      if (!group.some(p => !p.turn.assistant && selected.has(p))) { safe = false; continue; }
      let previous: Fragment | undefined;
      for (const p of group) {
        if (!selected.has(p)) continue;
        const continuation = previous?.turn === p.turn;
        const gapBefore = (continuation && previous ? previous.start + previous.text.length : 0) !== p.start;
        if (continuation && !gapBefore) delete passages.at(-1)!.gapAfter;
        const passage: CompactPassage = { role: p.turn.assistant ? "assistant" : "user", text: p.text };
        if (continuation) passage.continuation = true;
        if (gapBefore) passage.gapBefore = true;
        if (p.start + p.text.length < p.turn.text.length) passage.gapAfter = true;
        if (!p.kind && p.turn !== newest && pending.length < 6) {
          passage.id = pending.length;
          pending.push(p);
        }
        passages.push(passage);
        dialogue.push(p.turn.assistant ? { assistant: p.text } : p.text);
        previous = p;
      }
    }
    const remember = (tags: CompactKind[]) => {
      if (tags.length !== pending.length || !tags.every(tag => compactKinds.includes(tag))) return;
      for (const [i, part] of pending.entries()) {
        const old = this.labels.get(part.key);
        if (binding(old?.kind)) continue;
        this.labels.set(part.key, { kind: tags[i]!, through: prefix });
      }
    };
    return Object.defineProperties(dialogue, {
      compact: { value: { passages, count: pending.length } },
      remember: { value: pending.length ? remember : undefined },
      limitsChanged: { value: () => incomplete.some(key => binding(this.labels.get(key)?.kind)) },
      advisory: { value: safe && current.every(p => selected.has(p)) },
    });
  }
}
