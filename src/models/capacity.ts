// Pi classifiers omit maxTokens; OMP judge rows can set it to the whole window.
// Both return two constrained choices. Reserve space for their wire envelope and labels.
export function fitsChoiceContext(model: unknown, request: object): boolean {
  if (!model || typeof model !== "object" || !("contextWindow" in model)) return false;
  const window = model.contextWindow;
  return typeof window === "number" && Number.isSafeInteger(window) &&
    Buffer.byteLength(JSON.stringify(request), "utf8") + 1024 + 512 <= window;
}

/** Conservative allowance; host/provider framing and tokenization are not exposed. */
export function fitsModelContext(model: unknown, input: string, outputTokens: number): boolean {
  if (!model || typeof model !== "object" || !("contextWindow" in model) || !("maxTokens" in model)) return false;
  const { contextWindow, maxTokens } = model;
  if (typeof contextWindow !== "number" || !Number.isSafeInteger(contextWindow) || contextWindow <= 0 ||
      typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) || maxTokens <= 0) return false;
  return outputTokens <= maxTokens && Buffer.byteLength(input, "utf8") + 1024 + outputTokens <= contextWindow;
}
