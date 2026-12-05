/**
 * mammoth loads only when a Word file is extracted, and gets one input that both of its builds read
 * (plan D1, D7; owner addendum 2026-12-01). The mock records when the module is first loaded.
 */
import { describe, it, expect, vi } from 'vitest';

const loaded = vi.hoisted(() => ({ count: 0, inputs: [] as any[] }));

vi.mock('mammoth', () => {
  loaded.count += 1;
  // mammoth is CommonJS: an ES module that imports it gets only `default` (= module.exports) in webpack, esbuild and
  // Node — no named exports. The 1.39.43 browser check caught the SDK destructuring a named export that is not there.
  return {
    default: {
      extractRawText: vi.fn(async (input: any) => {
        loaded.inputs.push(input);
        return { value: 'Hello from Word', messages: [] };
      }),
    },
  };
});

describe('mammoth is loaded on demand', () => {
  it('importing the extractors and reading a .txt file does not load mammoth', async () => {
    const { extractText } = await import('../../src/documents/extractors');
    await extractText(new File(['plain'], 'a.txt'), 'txt');
    expect(loaded.count).toBe(0);
  });

  it('the first .docx loads it, with the same bytes under arrayBuffer (browser) and buffer (Node)', async () => {
    const { extractText } = await import('../../src/documents/extractors');
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
    const { text } = await extractText(new File([bytes], 'a.docx'), 'docx');
    expect(text).toBe('Hello from Word');
    expect(loaded.count).toBe(1);
    const input = loaded.inputs[0];
    expect(input.arrayBuffer).toBeInstanceOf(ArrayBuffer);
    expect(input.buffer).toBe(input.arrayBuffer);
    expect(Array.from(new Uint8Array(input.arrayBuffer))).toEqual(Array.from(bytes));
  });
});

describe('mammoth stays out of the SDK bundles (plan D7)', () => {
  it('build:esm and build:cjs mark mammoth external, so the UI bundler can split it into a lazy chunk', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
    expect(pkg.scripts['build:esm']).toContain('--external:mammoth ');
    expect(pkg.scripts['build:cjs']).toContain('--external:mammoth ');
    expect(pkg.dependencies.mammoth).toMatch(/^\^1\.1[1-9]\./); // 1.11+: external file access off by default
  });
});
