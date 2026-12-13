import { describe, it, expect, vi } from 'vitest';
import { openCodeConfig, openCodeConfigFromArgs, readableModelName } from '../../src/opencode/config';

/**
 * 0.9.0 C1-C3 (IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON): `fabstir-orchestrator opencode-config` prints an
 * opencode.json for the daemon. Shapes from the published schema (opencode.ai/config.json, fetched 2026-11-30): the
 * current `providers` shape by default, the deprecated `provider` shape (OpenCode 1.x) with --opencode-v1.
 */

const DEEP = 'unsloth/Qwen3.8-Flash-Next-GGUF:Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf';
const FAST = 'TheBloke/TinyLlama-1.1B-Chat-v1.0-GGUF:tinyllama-1.1b-chat-v1.0.Q4_K_M.gguf';

describe('C1 — the current OpenCode shape', () => {
  it('deep set, defaults: base URL on loopback port 3457, default model fabstir/deep, readable name', () => {
    const cfg = JSON.parse(openCodeConfigFromArgs([], { FABSTIR_DEEP_MODEL: DEEP }));
    // 0.10.4 CS1 O8: the host-summary plugin and compaction keys are checked in opencode-host-summary.test.ts
    delete cfg.plugins; delete cfg.compaction;
    expect(cfg).toEqual({
      $schema: 'https://opencode.ai/config.json',
      model: 'fabstir/deep',
      share: 'disabled',
      providers: {
        fabstir: {
          name: 'Platformless AI',
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL: 'http://127.0.0.1:3457/v1' },
          compatibility: { reasoningField: 'reasoning_content' },
          models: {
            deep: { name: 'Qwen3.8 Flash Next (Platformless AI)', capabilities: { tools: true, reasoning: { supported: true } }, limit: { output: 32768 } },
          },
        },
      },
    });
  });

  it('the output is pretty JSON ending in a newline, and carries no key', () => {
    const text = openCodeConfigFromArgs([], { FABSTIR_DEEP_MODEL: DEEP });
    expect(text.endsWith('}\n')).toBe(true);
    expect(text).toContain('\n  "providers": {');
    expect(text.toLowerCase()).not.toContain('apikey');
  });
});

describe('C2/C3 — flags, env and both models', () => {
  it('--port, --host and FABSTIR_OPENAI_PORT are applied', () => {
    const viaFlags = JSON.parse(openCodeConfigFromArgs(['--port', '23457', '--host', 'host.openshell.internal'], { FABSTIR_DEEP_MODEL: DEEP }));
    expect(viaFlags.providers.fabstir.settings.baseURL).toBe('http://host.openshell.internal:23457/v1');
    const viaEnv = JSON.parse(openCodeConfigFromArgs([], { FABSTIR_DEEP_MODEL: DEEP, FABSTIR_OPENAI_PORT: '4000' }));
    expect(viaEnv.providers.fabstir.settings.baseURL).toBe('http://127.0.0.1:4000/v1');
  });

  it('deep and fast both set: both listed, deep is the default; fast alone is the default when deep is unset', () => {
    const both = JSON.parse(openCodeConfigFromArgs([], { FABSTIR_DEEP_MODEL: DEEP, FABSTIR_FAST_MODEL: FAST }));
    expect(Object.keys(both.providers.fabstir.models)).toEqual(['deep', 'fast']);
    expect(both.providers.fabstir.models.fast.name).toBe('TinyLlama 1.1B Chat v1.0 (Platformless AI)');
    expect(both.model).toBe('fabstir/deep');
    const fast = JSON.parse(openCodeConfigFromArgs([], { FABSTIR_FAST_MODEL: FAST }));
    expect(Object.keys(fast.providers.fabstir.models)).toEqual(['fast']);
    expect(fast.model).toBe('fabstir/fast');
  });

  it('readable names come from the repo name', () => {
    expect(readableModelName(DEEP)).toBe('Qwen3.8 Flash Next');
    expect(readableModelName('CohereForAI/TinyVicuna-1B-32k-GGUF:tiny-vicuna-1b.q4_k_m.gguf')).toBe('TinyVicuna 1B 32k');
    expect(readableModelName('plain-model')).toBe('plain model');
  });
});

describe('C4-C6 — refusals', () => {
  it('C4: no model configured is refused (no fallback)', () => {
    expect(() => openCodeConfigFromArgs([], {})).toThrow(/FABSTIR_DEEP_MODEL|FABSTIR_FAST_MODEL/);
  });

  it('C6: a bad port, host or flag is refused', () => {
    const env = { FABSTIR_DEEP_MODEL: DEEP };
    expect(() => openCodeConfigFromArgs(['--port', '0'], env)).toThrow(/port/);
    expect(() => openCodeConfigFromArgs(['--port', 'x'], env)).toThrow(/port/);
    expect(() => openCodeConfigFromArgs(['--host', 'bad host/'], env)).toThrow(/host/);
    expect(() => openCodeConfigFromArgs(['--host'], env)).toThrow(/needs a value/);
    expect(() => openCodeConfigFromArgs(['--images'], env)).toThrow(/unknown argument/);
    expect(() => openCodeConfig({ port: 3457, models: {} })).toThrow();
  });
});

describe('C5 — the OpenCode 1.x shape', () => {
  it('--opencode-v1 prints the deprecated provider shape', () => {
    const cfg = JSON.parse(openCodeConfigFromArgs(['--opencode-v1', '--context', '131072'], { FABSTIR_DEEP_MODEL: DEEP, FABSTIR_FAST_MODEL: FAST }));
    expect(cfg).toEqual({
      $schema: 'https://opencode.ai/config.json',
      model: 'fabstir/deep',
      share: 'disabled',
      provider: {
        fabstir: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Platformless AI',
          options: { baseURL: 'http://127.0.0.1:3457/v1' },
          models: {
            deep: { name: 'Qwen3.8 Flash Next (Platformless AI)', tool_call: true, reasoning: true, limit: { context: 131072, output: 32768 } },
            fast: { name: 'TinyLlama 1.1B Chat v1.0 (Platformless AI)', tool_call: true, reasoning: true, limit: { context: 131072, output: 32768 } },
          },
        },
      },
    });
  });
});

describe('M6 — model limits', () => {
  it('2.x: output 32768 by default; --output and --context are applied', () => {
    const cfg = JSON.parse(openCodeConfigFromArgs(['--context', '131072', '--output', '16000'], { FABSTIR_DEEP_MODEL: DEEP }));
    expect(cfg.providers.fabstir.models.deep.limit).toEqual({ context: 131072, output: 16000 });
  });

  it('1.x needs both: without --context there is no limit block, and a note says why', () => {
    const notes: string[] = [];
    const cfg = JSON.parse(openCodeConfigFromArgs(['--opencode-v1'], { FABSTIR_DEEP_MODEL: DEEP }, (m) => notes.push(m)));
    expect(cfg.provider.fabstir.models.deep.limit).toBeUndefined();
    expect(notes.join(' ')).toMatch(/--context/);
    const quiet: string[] = [];
    openCodeConfigFromArgs(['--context', '131072'], { FABSTIR_DEEP_MODEL: DEEP }, (m) => quiet.push(m));
    expect(quiet).toEqual([]);
  });

  it('2.x without --context also notes that OpenCode will assume a window', () => {
    const notes: string[] = [];
    openCodeConfigFromArgs([], { FABSTIR_DEEP_MODEL: DEEP }, (m) => notes.push(m));
    expect(notes.join(' ')).toMatch(/--context/);
  });

  it('a context below 32768 lowers the default output to it', () => {
    const cfg = JSON.parse(openCodeConfigFromArgs(['--context', '16384'], { FABSTIR_DEEP_MODEL: DEEP }));
    expect(cfg.providers.fabstir.models.deep.limit).toEqual({ context: 16384, output: 16384 });
  });

  it('bad limits are refused', () => {
    const env = { FABSTIR_DEEP_MODEL: DEEP };
    for (const args of [['--context', '0'], ['--output', 'x'], ['--output', '-1'], ['--context', '1.5'], ['--context', '1000', '--output', '2000']]) {
      expect(() => openCodeConfigFromArgs(args, env)).toThrow(/opencode-config: --(context|output) /);
    }
  });
});

describe('C7 — fabstir-orchestrator opencode-config', () => {
  it('prints and returns before any key, SDK or network use; a refusal exits 1', async () => {
    const { runCLI } = await import('../../src/cli/orchestrate');
    const env = process.env;
    // HOME: a folder of the test's own; the command makes <HOME>/.fabstir for the host-summary plugin's log (0.10.4)
    const home = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'c7-home-'));
    process.env = { FABSTIR_DEEP_MODEL: DEEP, HOME: home } as any; // no FABSTIR_PRIVATE_KEY / FABSTIR_PAYER
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    try {
      await runCLI(['node', 'orchestrate', 'opencode-config', '--port', '23457']);
      const printed = JSON.parse(out.mock.calls.map((c) => c[0]).join(''));
      expect(printed.providers.fabstir.settings.baseURL).toBe('http://127.0.0.1:23457/v1');
      expect(require('fs').statSync(require('path').join(home, '.fabstir')).isDirectory()).toBe(true);   // made by the command
      expect(exit).not.toHaveBeenCalled();
      process.env = {} as any;
      await runCLI(['node', 'orchestrate', 'opencode-config']);
      expect(exit).toHaveBeenCalledWith(1);
      expect(err.mock.calls.join(' ')).toMatch(/FABSTIR_DEEP_MODEL/);
    } finally {
      process.env = env;
      out.mockRestore(); err.mockRestore(); exit.mockRestore();
    }
  });
});
