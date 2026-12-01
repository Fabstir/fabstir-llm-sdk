// OpenCode configuration for the delegate daemon (orchestrator 0.9.0, IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON C1-C3).
// Prints an opencode.json that points OpenCode at the daemon: base URL, the daemon's own models under their short
// aliases (`deep`, `fast`: A1), readable names, tools and reasoning on. Shapes follow the published schema
// (opencode.ai/config.json, read 2026-11-30): the current `providers` shape by default; the deprecated `provider`
// shape, which OpenCode 1.x reads, with --opencode-v1. No API key: the daemon has no bearer auth (its gate is on chain).
import { ALIAS_NAMES, AliasName, ModelAliases } from '../openai/model-alias';

export interface OpenCodeConfigOptions {
  port: number;
  /** The daemon's host as OpenCode sees it. Default 127.0.0.1 (the daemon's default bind). */
  host?: string;
  /** Full model ids, as FABSTIR_DEEP_MODEL / FABSTIR_FAST_MODEL. At least one. */
  models: ModelAliases;
  /** OpenCode 1.x shape. */
  v1?: boolean;
  /** The host's context window in tokens (`limit.context`). The daemon does not know it offline (0.9.1 M6). */
  context?: number;
  /** The output limit OpenCode sends as max_tokens (`limit.output`). Default DEFAULT_OUTPUT_LIMIT. */
  output?: number;
  /** Where notes go (the CLI: stderr). */
  note?: (message: string) => void;
}

/** The output limit declared by default: the SDK's own default max_tokens from 1.39.40 (owner decision 2026-11-30). */
export const DEFAULT_OUTPUT_LIMIT = 32768;

function wholeNumber(flag: string, v: number | undefined): void {
  if (v !== undefined && (!Number.isInteger(v) || v < 1)) throw new Error(`opencode-config: --${flag} must be a whole number of tokens ≥ 1, got ${v}`);
}

const PROVIDER_ID = 'fabstir';
const DISPLAY = 'Platformless AI';
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;

/** `unsloth/Qwen3.8-Flash-Next-GGUF:file.gguf` → `Qwen3.8 Flash Next`: the repo name, no `-GGUF`, dashes as spaces. */
export function readableModelName(modelId: string): string {
  const repo = modelId.split(':')[0];
  return repo.slice(repo.lastIndexOf('/') + 1).replace(/-GGUF$/i, '').replace(/-/g, ' ');
}

/** The config as pretty JSON text. Refuses a bad port or host, and a daemon with no model configured. */
export function openCodeConfig(opts: OpenCodeConfigOptions): string {
  const { port, models, v1 = false, context } = opts;
  // The default output never exceeds a declared context (a small-context host).
  const output = opts.output ?? (context !== undefined && context > 0 ? Math.min(DEFAULT_OUTPUT_LIMIT, context) : DEFAULT_OUTPUT_LIMIT);
  wholeNumber('context', context);
  wholeNumber('output', output);
  if (context !== undefined && output > context) throw new Error(`opencode-config: --output (${output}) must not exceed --context (${context})`);
  const host = opts.host ?? '127.0.0.1';
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`opencode-config: port must be an integer in 1..65535, got ${port}`);
  if (!HOST_RE.test(host)) throw new Error(`opencode-config: host must be a hostname or IPv4 address, got ${JSON.stringify(host)}`);
  const keys = ALIAS_NAMES.filter((k) => models[k]);
  if (keys.length === 0) throw new Error('opencode-config: set FABSTIR_DEEP_MODEL and/or FABSTIR_FAST_MODEL (the daemon\'s models); there is nothing to configure');

  const baseURL = `http://${host}:${port}/v1`;
  // Limits make OpenCode send its own max_tokens and manage its context (0.9.1 M6). 1.x requires both values.
  const limit = context !== undefined ? { context, output } : v1 ? undefined : { output };
  if (context === undefined) {
    opts.note?.(v1
      ? 'opencode-config: no --context given, so no limit block (OpenCode 1.x needs both); OpenCode will send no max_tokens. Pass --context <the host\'s context window>.'
      : 'opencode-config: no --context given; OpenCode will assume a context window. Pass --context <the host\'s context window> (e.g. 131072).');
  }
  const entry = (k: AliasName) => {
    const name = `${readableModelName(models[k]!)} (${DISPLAY})`;
    const base = v1 ? { name, tool_call: true, reasoning: true } : { name, capabilities: { tools: true, reasoning: { supported: true } } };
    return limit ? { ...base, limit } : base;
  };
  const modelEntries = Object.fromEntries(keys.map((k) => [k, entry(k)]));
  const provider = v1
    ? { npm: '@ai-sdk/openai-compatible', name: DISPLAY, options: { baseURL }, models: modelEntries }
    : {
      name: DISPLAY,
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL },
      // The daemon streams reasoning as reasoning_content (F2b).
      compatibility: { reasoningField: 'reasoning_content' },
      models: modelEntries,
    };
  const config = {
    $schema: 'https://opencode.ai/config.json',
    model: `${PROVIDER_ID}/${keys[0]}`,
    // Never share a session: privacy is the product's point (0.9.1 M7).
    share: 'disabled',
    [v1 ? 'provider' : 'providers']: { [PROVIDER_ID]: provider },
  };
  return JSON.stringify(config, null, 2) + '\n';
}

/**
 * `fabstir-orchestrator opencode-config [--port N] [--host H] [--context N] [--output N] [--opencode-v1]` → the config
 * on stdout, notes via `note` (the CLI: stderr). Port defaults to FABSTIR_OPENAI_PORT (3457); models come from
 * FABSTIR_DEEP_MODEL / FABSTIR_FAST_MODEL, as the daemon reads them.
 */
export function openCodeConfigFromArgs(
  args: readonly string[], env: Record<string, string | undefined>, note?: (message: string) => void,
): string {
  let port = Number(env.FABSTIR_OPENAI_PORT ?? '3457');
  let host: string | undefined;
  let v1 = false;
  let context: number | undefined;
  let output: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => {
      const v = args[++i];
      if (v === undefined) throw new Error(`opencode-config: ${a} needs a value`);
      return v;
    };
    if (a === '--port') port = Number(value());
    else if (a === '--host') host = value();
    else if (a === '--context') context = Number(value());
    else if (a === '--output') output = Number(value());
    else if (a === '--opencode-v1') v1 = true;
    else throw new Error(`opencode-config: unknown argument ${a} (use --port, --host, --context, --output, --opencode-v1)`);
  }
  return openCodeConfig({
    port, host, v1, context, output, note,
    models: { deep: env.FABSTIR_DEEP_MODEL || undefined, fast: env.FABSTIR_FAST_MODEL || undefined },
  });
}
