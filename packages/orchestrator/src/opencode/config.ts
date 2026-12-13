// OpenCode configuration for the delegate daemon (orchestrator 0.9.0, IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON C1-C3).
// Prints an opencode.json that points OpenCode at the daemon: base URL, the daemon's own models under their short
// aliases (`deep`, `fast`: A1), readable names, tools and reasoning on. Shapes follow the published schema
// (opencode.ai/config.json, read 2026-11-30): the current `providers` shape by default; the deprecated `provider`
// shape, which OpenCode 1.x reads, with --opencode-v1. No API key: the daemon has no bearer auth (its gate is on chain).
import { existsSync, mkdirSync, readFileSync, statSync } from 'fs';
import { join, resolve } from 'path';
import { homedir } from 'os';
import { ALIAS_NAMES, AliasName, ModelAliases } from '../openai/model-alias';

/**
 * The host-summary plugin's FOLDER inside the installed orchestrator (0.10.4 CS1 O8/O9): `<package>/opencode-kit/
 * opencode-plugin`, from `dist/opencode/config.js` (or `src/opencode/config.ts` under the tests). OpenCode loads a plugin
 * declared by its folder whose package.json has `exports["."]`; a file path, or a package.json with only "main", is
 * silently skipped. The folder moves with every install: run opencode-config again after an upgrade.
 */
export function hostSummaryPluginDir(): string {
  return resolve(__dirname, '..', '..', 'opencode-kit', 'opencode-plugin');
}

/**
 * Make the folder the host-summary plugin logs to (`<home>/.fabstir`, private), as the opencode-config command does
 * before printing (review round 1): the plugin appends to its log file and creates no folder. A folder that cannot be
 * made only loses the log lines; the plugin works without them.
 */
export function prepareHostSummaryLog(home: string = homedir(), note?: (message: string) => void): void {
  const dir = join(home, '.fabstir');
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (err: any) {
    note?.(`opencode-config: could not create ${dir} (${err?.message ?? err}); the host-summary plugin will write no log`);
  }
}

/** The folder, refused if it is not a plugin OpenCode will load (a missing folder or an export it cannot find). */
function checkedPluginDir(): string {
  const dir = hostSummaryPluginDir();
  let entry: unknown;
  try {
    if (!statSync(dir).isDirectory()) throw new Error('not a folder');
    entry = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))?.exports?.['.'];
  } catch (err: any) {
    throw new Error(`opencode-config: the host-summary plugin folder ${dir} is missing or unreadable (${err?.message ?? err}); reinstall the orchestrator, or pass --no-host-summary`);
  }
  if (typeof entry !== 'string' || !existsSync(join(dir, entry))) {
    throw new Error(`opencode-config: the host-summary plugin at ${dir} has no exports["."] file; reinstall the orchestrator, or pass --no-host-summary`);
  }
  return dir;
}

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
  /** Leave out the host-summary plugin and the compaction key (--no-host-summary; 0.10.4 CS1). */
  noHostSummary?: boolean;
  /** The home folder the plugin's log goes under (`<home>/.fabstir`). Default: the user's. */
  home?: string;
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
  // OpenCode's Compact session written by the host (0.10.4 CS1 O8). Not for OpenCode 1.x (another plugin system).
  // background false: otherwise OpenCode writes a compaction ahead of need and throws it away when none follows; with
  // the host's summary that is a billed turn thrown away, and it pushes the user's conversation out of the host's kept
  // context. It affects compaction only.
  let hostSummary = {};
  if (!v1 && !opts.noHostSummary) {
    const logDir = join(opts.home ?? homedir(), '.fabstir');   // the CLI makes it (prepareHostSummaryLog)
    hostSummary = {
      plugins: [{ package: checkedPluginDir(), options: { baseURL, providerID: PROVIDER_ID, logFile: join(logDir, 'opencode-host-summary.log') } }],
      compaction: { background: false },
    };
  }
  const config = {
    $schema: 'https://opencode.ai/config.json',
    model: `${PROVIDER_ID}/${keys[0]}`,
    // Never share a session: privacy is the product's point (0.9.1 M7).
    share: 'disabled',
    [v1 ? 'provider' : 'providers']: { [PROVIDER_ID]: provider },
    ...hostSummary,
  };
  return JSON.stringify(config, null, 2) + '\n';
}

/**
 * `fabstir-orchestrator opencode-config [--port N] [--host H] [--context N] [--output N] [--opencode-v1]` → the config
 * on stdout, notes via `note` (the CLI: stderr). Port defaults to FABSTIR_OPENAI_PORT (3457); models come from
 * FABSTIR_DEEP_MODEL / FABSTIR_FAST_MODEL, as the daemon reads them.
 */
export function openCodeConfigFromArgs(
  args: readonly string[], env: Record<string, string | undefined>, note?: (message: string) => void, home?: string,
): string {
  let port = Number(env.FABSTIR_OPENAI_PORT ?? '3457');
  let host: string | undefined;
  let v1 = false;
  let context: number | undefined;
  let output: number | undefined;
  let noHostSummary = false;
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
    else if (a === '--no-host-summary') noHostSummary = true;
    else throw new Error(`opencode-config: unknown argument ${a} (use --port, --host, --context, --output, --opencode-v1, --no-host-summary)`);
  }
  return openCodeConfig({
    port, host, v1, context, output, note, noHostSummary, home: home ?? (env.HOME || undefined),   // the env given, as for the rest
    models: { deep: env.FABSTIR_DEEP_MODEL || undefined, fast: env.FABSTIR_FAST_MODEL || undefined },
  });
}
