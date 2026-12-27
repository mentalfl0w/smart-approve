/** Local ordinals only. No journal IDs, private state, or inferred permissions. */
export const compactKinds = ["limit", "change", "request", "context", "discard"] as const;
export type CompactKind = typeof compactKinds[number];
export interface CompactPassage {
  role: "user" | "assistant";
  text: string;
  id?: number;
  continuation?: boolean;
  gapBefore?: boolean;
  gapAfter?: boolean;
}
export interface CompactInput {
  passages: CompactPassage[];
  count: number;
}
