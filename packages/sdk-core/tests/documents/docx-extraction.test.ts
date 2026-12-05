/**
 * Word (.docx) extraction, 1.39.43 (docs/development/IMPLEMENTATION-DOCX-SUPPORT.md §4).
 * REAL mammoth, no mocks: mammoth's Node build reads `buffer`, its browser build reads `arrayBuffer` (plan F5), and a
 * mocked mammoth would hide a wrong input shape. Fixtures: tests/fixtures/docx/make-fixtures.sh.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  extractText,
  extractTextFromBuffer,
  detectDocumentType,
} from '../../src/documents/extractors';
import { DocumentManager } from '../../src/managers/DocumentManager';
import * as root from '../../src/index';

const FIXTURES = join(__dirname, '..', 'fixtures', 'docx');
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DOC_MESSAGE = 'Word 97 to 2003 (.doc) files are not supported; please save as .docx';
const DAMAGED = 'Failed to extract text from DOCX: the file is damaged or is not a Word document';
const PASSWORD =
  'Failed to extract text from DOCX: the document is password-protected; please remove the password and try again';

/** The UI shows messages as is (owner, 2026-12-01): one plain sentence, library detail only on `cause` (plan D13). */
async function failure(file: File, type: 'docx' = 'docx'): Promise<Error & { cause?: unknown }> {
  const err = await extractText(file, type).then(
    () => null,
    (e: Error) => e
  );
  expect(err, 'expected a rejection').toBeInstanceOf(Error);
  expect(err!.message).not.toMatch(/[\n\t]|https?:/);
  return err as Error & { cause?: unknown };
}

function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}
function fixture(name: string, as = name): File {
  return new File([fixtureBytes(name)], as, { type: DOCX_MIME });
}

function expectRichText(text: string): void {
  const order = [
    'Résumé des résultats',
    'Größe, naïve café, Ελληνικά, 日本語 and 🎉 in one paragraph.',
    'First bullet',
    'Second bullet',
    'Step one',
    'Step two',
    'Cell A1',
    'Cell B1',
    'Cell A2',
    'Cell B2',
    'Closing paragraph.',
  ];
  let at = -1;
  for (const piece of order) {
    const next = text.indexOf(piece);
    expect(next, `"${piece}" missing or out of reading order`).toBeGreaterThan(at);
    at = next;
  }
  expect(text).not.toContain('�');
}

describe('DOCX extraction (real mammoth)', () => {
  it('reads headings, lists, a table and non-English text in reading order', async () => {
    const result = await extractText(fixture('rich.docx'), 'docx');
    expectRichText(result.text);
    expect(result.metadata.wordCount).toBeGreaterThan(20);
    expect(result.metadata.characterCount).toBe(result.text.length);
  });

  it('reads through extractTextFromBuffer', async () => {
    const bytes = fixtureBytes('rich.docx');
    const result = await extractTextFromBuffer(bytes.slice().buffer, 'docx', 'rich.docx');
    expectRichText(result.text);
  });

  it('sanitises the text as PDFs are (control characters removed)', async () => {
    const { text } = await extractText(fixture('control.docx'), 'docx');
    expect(text).toContain('BeforeAfter');
    expect(text).not.toMatch(/\u0001/);
  });

  it('never follows links to pictures or pages outside the file', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { text } = await extractText(fixture('external-links.docx'), 'docx');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    expect(text).toContain('Text before the pictures.');
    expect(text).toContain('Linked text');
    expect(text).not.toContain('root:');
  });

  it('refuses a document with no text, plainly', async () => {
    await expect(extractText(fixture('empty.docx'), 'docx')).rejects.toThrow(
      'Failed to extract text from DOCX: the document contains no text'
    );
  });

  it.each([['not-docx.docx'], ['truncated.docx'], ['rtf.docx'], ['bad-xml.docx'], ['other-cfb.docx']])(
    'refuses a damaged or non-Word file (%s) with one plain sentence, detail on cause',
    async (name) => {
      const err = await failure(fixture(name));
      expect(err.message).toBe(DAMAGED);
      if (name !== 'other-cfb.docx') expect(err.cause).toBeInstanceOf(Error);
    }
  );

  it('gives the plain .doc message for Word 97-2003 content passed as docx', async () => {
    expect((await failure(fixture('word97.docx'))).message).toBe(DOC_MESSAGE);
  });

  it('tells a password-protected .docx (a real encrypted file) that it is password-protected, not a .doc', async () => {
    expect((await failure(fixture('encrypted.docx'))).message).toBe(PASSWORD);
  });

  it('reads compound-file stream names from directory entries only, never from body text', async () => {
    expect((await failure(fixture('doc-mentions-encrypted.docx'))).message).toBe(DOC_MESSAGE);
    expect((await failure(fixture('xls-mentions-word.docx'))).message).toBe(DAMAGED);
  });

  it.each([
    ['a real .doc', 'word97.docx', 'docx'],
    ['an RTF saved as .doc', 'rtf.docx', 'docx'],
    ['a .docx renamed .doc', 'rich.docx', 'docx'],
    ['type "doc"', 'word97.docx', 'doc'],
  ])('refuses any file named .doc with the plain message (%s)', async (_label, name, type) => {
    const err = await extractText(fixture(name, 'Old Report.DOC'), type as any).catch((e: Error) => e);
    expect((err as Error).message).toBe(DOC_MESSAGE);
  });

  it('applies the same size checks as DocumentManager when called directly (0 bytes, over 50 MB)', async () => {
    await expect(extractText(new File([], 'x.docx'), 'docx')).rejects.toThrow('File is empty');
    const big = new File([new Uint8Array(50 * 1024 * 1024 + 1)], 'big.docx');
    await expect(extractText(big, 'docx')).rejects.toThrow('File size exceeds maximum (50MB)');
  });

  it('a file the browser cannot read gives a plain message', async () => {
    const file = fixture('rich.docx');
    const cause = new Error('NotReadableError: the file changed after it was picked');
    Object.defineProperty(file, 'arrayBuffer', { value: () => Promise.reject(cause) });
    const err = await failure(file);
    expect(err.message).toBe('Failed to extract text from DOCX: the file could not be read');
    expect(err.cause).toBe(cause);
  });
});

describe('detectDocumentType', () => {
  it.each([['Report.doc'], ['REPORT.DOC'], ['a.b.doc']])('refuses %s with the plain .doc message', (name) => {
    expect(() => detectDocumentType(name)).toThrow(DOC_MESSAGE);
    try {
      detectDocumentType(name);
    } catch (e) {
      expect((e as Error).message).toBe(DOC_MESSAGE);
    }
  });

  it('still reads .docx as docx and other unknowns as unsupported', () => {
    expect(detectDocumentType('Report.DOCX')).toBe('docx');
    expect(() => detectDocumentType('x.odt')).toThrow('Unsupported file format: odt');
  });
});

describe('DocumentManager paths', () => {
  it('uploadDocument (vector database) stores the Word text', async () => {
    const dm = new DocumentManager();
    await dm.initialize();
    const { documentId, metadata } = await dm.uploadDocument(fixture('rich.docx'), 'db-docx');
    expect(metadata.type).toBe('docx');
    expectRichText(await dm.extractText(documentId, 'db-docx'));
  });

  it('processDocument (attach) chunks and embeds the Word text', async () => {
    const embedBatch = async (texts: string[]) => ({
      embeddings: texts.map(() => ({ embedding: [0.1, 0.2] })),
    });
    const dm = new DocumentManager({ embeddingService: { embedBatch } as any });
    const chunks = await dm.processDocument(fixture('rich.docx'));
    expect(chunks.length).toBeGreaterThan(0);
    expectRichText(chunks.map((c) => c.chunk.text).join('\n'));
  });

  it('a 0-byte .docx fails before extraction with "File is empty"', async () => {
    const dm = new DocumentManager();
    await dm.initialize();
    await expect(dm.uploadDocument(new File([], 'x.docx'), 'db')).rejects.toThrow('File is empty');
  });

  it('uploadDocument refuses .doc with the plain message', async () => {
    const dm = new DocumentManager();
    await dm.initialize();
    await expect(dm.uploadDocument(fixture('word97.docx', 'old.doc'), 'db')).rejects.toThrow(DOC_MESSAGE);
  });
});

describe('package root exports (plan D12)', () => {
  it('exports extractText and detectDocumentType for direct use by the UI', () => {
    expect((root as any).extractText).toBe(extractText);
    expect((root as any).detectDocumentType).toBe(detectDocumentType);
  });

  it('advertises Word support as SDK_CAPABILITIES.docxExtraction', () => {
    expect((root as any).SDK_CAPABILITIES.docxExtraction).toBe(true);
  });
});
