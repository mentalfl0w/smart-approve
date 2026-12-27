// An absent limit is not evidence that an existing provider cannot accept a
// request. When advertised, use a conservative UTF-8 estimate plus framing.
function fits(model: unknown, input: string, output: number): boolean {
  if (!model || typeof model !== "object") return true;
  const window = "contextWindow" in model ? model.contextWindow : undefined;
  if (typeof window !== "number" || window <= 0) return true;
  return Buffer.byteLength(input, "utf8") + 1024 + output <= window;
}

export function fitsChoiceContext(model: unknown, request: object): boolean {
  return fits(model, JSON.stringify(request), 512);
}

export function fitsModelContext(model: unknown, input: string, outputTokens: number): boolean {
  if (model && typeof model === "object" && "maxTokens" in model && typeof model.maxTokens === "number" &&
      model.maxTokens > 0 && outputTokens > model.maxTokens) return false;
  return fits(model, input, outputTokens);
}
