/**
 * Document Text Extractors
 * Browser-compatible text extraction for various document formats
 * Max 300 lines
 */

import type { DocumentType, ExtractionResult } from './types.js';
import * as pdfjsLib from 'pdfjs-dist';

// Configure PDF.js worker for browser environment
// Text extraction works without canvas - canvas is only needed for rendering
if (typeof window !== 'undefined' && pdfjsLib.GlobalWorkerOptions) {
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${pdfjsLib.version}/pdf.worker.min.js`;
}

/**
 * Extract text from a file
 *
 * @param file - File to extract text from
 * @param type - Document type
 * @returns Extraction result with text and metadata
 */
export async function extractText(
  file: File,
  type: DocumentType
): Promise<ExtractionResult> {
  const startTime = Date.now();

  // The UI calls this directly (1.39.43): the same file checks as DocumentManager, and a .doc is refused by name
  // whatever type it is passed
  validateFileSize(file);
  if (file.name.split('.').pop()?.toLowerCase() === 'doc') {
    throw new Error(DOC_NOT_SUPPORTED);
  }

  let text: string;

  switch (type) {
    case 'pdf':
      text = await extractFromPDF(file);
      break;
    case 'docx':
      text = await extractFromDOCX(file);
      break;
    case 'txt':
    case 'md':
      text = await extractFromPlainText(file);
      break;
    case 'html':
      text = await extractFromHTML(file);
      break;
    default:
      throw new Error(`Unsupported document type: ${type}`);
  }

  const wordCount = text.split(/\s+/).filter(w => w.length > 0).length;

  return {
    text,
    metadata: {
      extractedAt: Date.now(),
      characterCount: text.length,
      wordCount
    }
  };
}

/** Shown to the user as is (the UI displays it): a Word 97-2003 file, by name or by content. */
const DOC_NOT_SUPPORTED = 'Word 97 to 2003 (.doc) files are not supported; please save as .docx';

/** Compound File Binary signature: how a Word 97-2003 (.doc) file, and a password-protected .docx, start. */
const CFB_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/** One plain sentence for the user (shown as is); the library's own diagnostic is kept on `cause`. */
function docxError(reason: string, cause?: unknown): Error {
  const error: Error & { cause?: unknown } = new Error(`Failed to extract text from DOCX: ${reason}`);
  if (cause !== undefined) error.cause = cause;
  return error;
}

/**
 * Whether a compound file has a directory entry with this name. Entries are 128 bytes, at 128-byte steps after the
 * 512-byte header (true of 512- and 4096-byte sectors alike): a UTF-16LE name, then its byte length (with the NUL) as
 * uint16 at +64. Matching whole entries, never body text, which Word also keeps in UTF-16LE.
 */
function hasDirectoryEntry(bytes: Uint8Array, name: string): boolean {
  const nameBytes = (name.length + 1) * 2;
  for (let at = 512; at + 128 <= bytes.length; at += 128) {
    if (bytes[at + 64] + (bytes[at + 65] << 8) !== nameBytes) continue;
    let same = true;
    for (let i = 0; i < name.length && same; i++) {
      same = bytes[at + 2 * i] === name.charCodeAt(i) && bytes[at + 2 * i + 1] === 0;
    }
    if (same) return true;
  }
  return false;
}

const DAMAGED = 'the file is damaged or is not a Word document';

/**
 * Extract text from a Word (.docx) file with mammoth, in this process: nothing is sent anywhere (1.39.43).
 * mammoth is imported here, on the first Word file, so it adds nothing to a page that never reads one.
 * Its Node build reads `buffer` and its browser build reads `arrayBuffer`; the same bytes go under both.
 * mammoth's extractRawText never opens files or URLs a document links to.
 */
async function extractFromDOCX(file: File): Promise<string> {
  let arrayBuffer: ArrayBuffer;
  try {
    arrayBuffer = await file.arrayBuffer();
  } catch (error) {
    throw docxError('the file could not be read', error);
  }
  const bytes = new Uint8Array(arrayBuffer);
  if (bytes.length >= CFB_SIGNATURE.length && CFB_SIGNATURE.every((b, i) => bytes[i] === b)) {
    // A compound file: Office keeps a password-protected .docx in one, and every Word 97-2003 file is one
    if (hasDirectoryEntry(bytes, 'EncryptedPackage')) {
      throw docxError('the document is password-protected; please remove the password and try again');
    }
    if (hasDirectoryEntry(bytes, 'WordDocument')) throw new Error(DOC_NOT_SUPPORTED);
    throw docxError(DAMAGED);
  }
  // mammoth is CommonJS: an ES module importing it gets `default` (module.exports) and no named exports in webpack,
  // esbuild and Node alike (named exports came back undefined in a browser bundle).
  let extractRawText: typeof import('mammoth').extractRawText;
  try {
    extractRawText = (await import('mammoth')).default.extractRawText;
    if (typeof extractRawText !== 'function') throw new Error('extractRawText is missing');
  } catch (error) {
    throw docxError('the Word reader could not be loaded', error);
  }
  let raw: string;
  try {
    const input = { arrayBuffer, buffer: arrayBuffer } as unknown as Parameters<typeof extractRawText>[0];
    raw = (await extractRawText(input)).value;
  } catch (error) {
    throw docxError(DAMAGED, error);
  }
  const text = sanitizeText(raw);
  if (text.trim() === '') {
    throw docxError('the document contains no text');
  }
  return text;
}

/**
 * Extract text from plain text file
 *
 * @param file - Text file
 * @returns Extracted text
 */
async function extractFromPlainText(file: File): Promise<string> {
  try {
    const text = await file.text();
    return text;
  } catch (error) {
    throw new Error(`Failed to extract text: ${(error as Error).message}`);
  }
}

/**
 * Extract text from HTML file
 *
 * @param file - HTML file
 * @returns Extracted text (HTML tags removed)
 */
async function extractFromHTML(file: File): Promise<string> {
  try {
    const html = await file.text();

    // Remove HTML tags and extract text content
    // Use DOMParser in browser, regex as fallback
    if (typeof DOMParser !== 'undefined') {
      const parser = new DOMParser();
      const doc = parser.parseFromString(html, 'text/html');
      return doc.body.textContent || '';
    } else {
      // Fallback: simple regex-based HTML stripping
      return html
        .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
        .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
  } catch (error) {
    throw new Error(`Failed to extract text from HTML: ${(error as Error).message}`);
  }
}

/**
 * Sanitize text to remove invalid Unicode characters
 * Removes lone surrogates, null bytes, and other problematic characters
 * that cause JSON serialization to fail
 *
 * @param text - Raw text that may contain invalid characters
 * @returns Sanitized text safe for JSON serialization
 */
function sanitizeText(text: string): string {
  // Remove lone surrogates (unpaired high/low surrogates)
  // High surrogates: \uD800-\uDBFF, Low surrogates: \uDC00-\uDFFF
  // A lone surrogate is a high surrogate not followed by a low surrogate,
  // or a low surrogate not preceded by a high surrogate
  let result = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);

    // Check if this is a high surrogate
    if (code >= 0xD800 && code <= 0xDBFF) {
      // Check if next char is a low surrogate
      if (i + 1 < text.length) {
        const nextCode = text.charCodeAt(i + 1);
        if (nextCode >= 0xDC00 && nextCode <= 0xDFFF) {
          // Valid surrogate pair - keep both
          result += text[i] + text[i + 1];
          i++; // Skip the next character
          continue;
        }
      }
      // Lone high surrogate - replace with replacement character
      result += '\uFFFD';
      continue;
    }

    // Check if this is a lone low surrogate
    if (code >= 0xDC00 && code <= 0xDFFF) {
      // Lone low surrogate - replace with replacement character
      result += '\uFFFD';
      continue;
    }

    // Remove null bytes and other control characters (except newline, tab, carriage return)
    if (code === 0 || (code < 32 && code !== 9 && code !== 10 && code !== 13)) {
      continue;
    }

    result += text[i];
  }

  return result;
}

/**
 * Extract text from PDF file using pdfjs-dist
 * Text-only extraction (no canvas required)
 *
 * @param file - PDF file
 * @returns Extracted text from all pages
 */
async function extractFromPDF(file: File): Promise<string> {
  try {
    const arrayBuffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;

    const textParts: string[] = [];

    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const textContent = await page.getTextContent();
      const pageText = textContent.items
        .map((item: any) => item.str)
        .join(' ');
      textParts.push(pageText);
    }

    const rawText = textParts.join('\n\n');

    // Sanitize text to remove invalid Unicode characters
    // PDFs can contain malformed surrogates that break JSON serialization
    return sanitizeText(rawText);
  } catch (error) {
    throw new Error(`Failed to extract text from PDF: ${(error as Error).message}`);
  }
}

/**
 * Detect document type from file name
 *
 * @param fileName - File name with extension
 * @returns Document type
 */
export function detectDocumentType(fileName: string): DocumentType {
  const ext = fileName.split('.').pop()?.toLowerCase();

  switch (ext) {
    case 'txt':
      return 'txt';
    case 'md':
    case 'markdown':
      return 'md';
    case 'html':
    case 'htm':
      return 'html';
    case 'pdf':
      return 'pdf';
    case 'docx':
      return 'docx';
    case 'doc':
      throw new Error(DOC_NOT_SUPPORTED);
    // Image formats (detected for rejection — use sendPromptStreaming with options.images)
    case 'png':
      return 'png';
    case 'jpg':
    case 'jpeg':
      return 'jpeg';
    case 'webp':
      return 'webp';
    case 'gif':
      return 'gif';
    default:
      throw new Error(`Unsupported file format: ${ext}`);
  }
}

/**
 * Check if document type is an image format
 *
 * @param type - Document type to check
 * @returns True if type is an image format (png, jpeg, webp, gif)
 */
export function isImageType(type: DocumentType): boolean {
  return ['png', 'jpeg', 'webp', 'gif'].includes(type);
}

/**
 * Validate file size (max 50MB)
 *
 * @param file - File to validate
 */
export function validateFileSize(file: File): void {
  const MAX_SIZE = 50 * 1024 * 1024; // 50MB

  if (file.size === 0) {
    throw new Error('File is empty');
  }

  if (file.size > MAX_SIZE) {
    throw new Error(`File size exceeds maximum (50MB): ${file.size} bytes`);
  }
}

/**
 * Extract text from ArrayBuffer (for S5-stored documents)
 *
 * @param buffer - ArrayBuffer containing document data
 * @param type - Document type
 * @param fileName - Original file name
 * @returns Extraction result
 */
export async function extractTextFromBuffer(
  buffer: ArrayBuffer,
  type: DocumentType,
  fileName: string
): Promise<ExtractionResult> {
  // Convert ArrayBuffer to File object
  const blob = new Blob([buffer]);
  const file = new File([blob], fileName, {
    type: getMimeType(type)
  });

  return extractText(file, type);
}

/**
 * Get MIME type for document type
 *
 * @param type - Document type
 * @returns MIME type
 */
function getMimeType(type: DocumentType): string {
  switch (type) {
    case 'txt':
      return 'text/plain';
    case 'md':
      return 'text/markdown';
    case 'html':
      return 'text/html';
    case 'pdf':
      return 'application/pdf';
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    default:
      return 'application/octet-stream';
  }
}

/**
 * Cache for extracted text (to avoid re-extraction)
 */
class ExtractionCache {
  private cache = new Map<string, ExtractionResult>();
  private maxSize = 100;

  set(documentId: string, result: ExtractionResult): void {
    // Simple LRU: remove oldest if at max size
    if (this.cache.size >= this.maxSize) {
      const firstKey = this.cache.keys().next().value;
      this.cache.delete(firstKey);
    }
    this.cache.set(documentId, result);
  }

  get(documentId: string): ExtractionResult | undefined {
    return this.cache.get(documentId);
  }

  has(documentId: string): boolean {
    return this.cache.has(documentId);
  }

  clear(): void {
    this.cache.clear();
  }
}

export const extractionCache = new ExtractionCache();
