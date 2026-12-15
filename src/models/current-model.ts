/** Identity shared by the live context and the RPC get_state response. */
export interface CurrentModel {
  /** Registry key and expected assistant provider/model. */
  key: string;
  /** CLI selector including an optional single-upstream pin. */
  selector: string;
}

export function currentModel(value: unknown): CurrentModel | null {
  if (!value || typeof value !== "object" || !("provider" in value) || !("id" in value)) return null;
  const { provider, id } = value;
  if (typeof provider !== "string" || !provider.trim() || typeof id !== "string" || !id.trim()) return null;
  const key = `${provider}/${id}`;
  // OMP exposes resolved routing on compat. Some serialized models only carry compatConfig.
  for (const compat of ["compat" in value && value.compat, "compatConfig" in value && value.compatConfig]) {
    if (!compat || typeof compat !== "object") continue;
    for (const route of [
      "openRouterRouting" in compat && compat.openRouterRouting,
      "vercelGatewayRouting" in compat && compat.vercelGatewayRouting,
    ]) {
      if (!route || typeof route !== "object" || !("only" in route) || route.only == null) continue;
      const only = route.only;
      // An ambiguous allow-list cannot be expressed by a single CLI selector.
      if (!Array.isArray(only) || only.length !== 1 || typeof only[0] !== "string" || !only[0].trim()) return null;
      return { key, selector: `${key}@${only[0]}` };
    }
  }
  return { key, selector: key };
}
