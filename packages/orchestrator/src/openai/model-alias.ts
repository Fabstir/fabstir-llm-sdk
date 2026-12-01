// Short model names for clients (0.9.0 A1-A2, IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON): `deep` → FABSTIR_DEEP_MODEL,
// `fast` → FABSTIR_FAST_MODEL, each only when configured. Resolved before the queue and the pool, so an alias and its
// full id share one warm, paid session. Registry model ids are always `repo:file`, so they never collide with an alias.

export const ALIAS_NAMES = ['deep', 'fast'] as const;
export type AliasName = (typeof ALIAS_NAMES)[number];
export type ModelAliases = Partial<Record<AliasName, string>>;

/** The full model id for `requested`: the alias's target when it is a configured alias, else `requested` unchanged. */
export function resolveModel<T extends string | undefined>(requested: T, aliases?: ModelAliases): T {
  const target = (ALIAS_NAMES as readonly unknown[]).includes(requested) ? aliases?.[requested as AliasName] : undefined;
  return (target || requested) as T;
}

/** The aliases to list in /v1/models: configured ones whose target is among `available`. */
export function listedAliases(aliases: ModelAliases | undefined, available: readonly string[]): AliasName[] {
  return ALIAS_NAMES.filter((a) => aliases?.[a] && available.includes(aliases[a]!));
}
