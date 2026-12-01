// Opt-in raw trace (0.9.0 X1, IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON): FABSTIR_OPENAI_TRACE=<dir> writes each
// completion's generated text exactly as the node sent it (before think splitting or tool parsing) to its own file,
// mode 0600, named by time. A completion that fails mid-stream is traced with what arrived. Prompts are never
// written. Unset → no file I/O. A trace that cannot be written is logged and never changes the reply.
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';

export function writeTrace(dir: string | undefined, rawText: string): void {
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}.txt`);
    writeFileSync(file, rawText, { mode: 0o600 });
  } catch (err: any) {
    console.error(`FABSTIR_OPENAI_TRACE: could not write a trace to ${dir}: ${err?.message ?? err}`);
  }
}

/** Wrap a token callback so a failed stream can still be traced with what arrived. */
export function tapTokens(dir: string | undefined, onToken?: (t: string) => void): { onToken?: (t: string) => void; seen(): string } {
  if (!dir || !onToken) return { onToken, seen: () => '' };
  let raw = '';
  return { onToken: (t) => { raw += t; onToken(t); }, seen: () => raw };
}
