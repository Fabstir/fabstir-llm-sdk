/**
 * If the Word reader cannot be loaded (for example a lazy chunk that fails to fetch), the error says so; it never
 * tells the user their file is damaged (plan D4, 1.39.43).
 */
import { describe, it, expect, vi } from 'vitest';

const mode = vi.hoisted(() => ({ value: 'throw' as 'throw' | 'shapeless' }));

vi.mock('mammoth', () => {
  if (mode.value === 'throw') throw new Error('chunk mammoth failed to load');
  return { default: {} }; // a module without extractRawText (wrong interop or a broken copy)
});

describe('mammoth fails to load', () => {
  it('a module without extractRawText is reported as the reader, not the file', async () => {
    vi.resetModules();
    mode.value = 'shapeless';
    const { extractText } = await import('../../src/documents/extractors');
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
    const err = await extractText(new File([bytes], 'a.docx'), 'docx').catch((e: Error) => e);
    expect((err as Error).message).toBe('Failed to extract text from DOCX: the Word reader could not be loaded');
    vi.resetModules();
    mode.value = 'throw';
  });

  it('reports the reader, not the file', async () => {
    const { extractText } = await import('../../src/documents/extractors');
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
    const err = await extractText(new File([bytes], 'a.docx'), 'docx').catch((e: Error) => e);
    expect((err as Error).message).toBe('Failed to extract text from DOCX: the Word reader could not be loaded');
    expect((err as Error).message).not.toContain('damaged');
    expect((err as any).cause).toBeInstanceOf(Error);
  });
});
