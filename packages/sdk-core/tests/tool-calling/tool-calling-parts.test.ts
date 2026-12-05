// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * Tool calling by the node, contract v1 (docs/development/IMPLEMENTATION-TOOL-CALLING-V1.md S3, S4, S8). The pure parts:
 * the four AADs, decryption with an AAD the client builds, the final message and change readers, the payload, the raw
 * text. Checked against the node's own vectors (tests/fixtures/tool-calling-vectors, contract draft 0.9).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { Wallet } from 'ethers';
import { EncryptionManager } from '../../src/managers/EncryptionManager';
import {
  aadChunk, aadResponse, aadParsed, aadMessage, readFinalMessage, readChanges, applyChanges,
  buildToolCallingPayload, chunkRawText,
} from '../../src/utils/tool-calling';
import { SDKError } from '../../src/types';

const DIR = join(__dirname, '../fixtures/tool-calling-vectors');
const json = (f: string) => JSON.parse(readFileSync(join(DIR, f), 'utf8'));
const TEMPLATE = readdirSync(DIR).filter((f) => f.endsWith('.json') && f.includes('--')).map((f) => [f, json(f)] as const);
const LIVE = readdirSync(join(DIR, 'live-qwen4-35b-a3b')).map((f) => [f, json(`live-qwen4-35b-a3b/${f}`)] as const);
const WITH_MESSAGE = [...TEMPLATE, ...LIVE].filter(([, v]) => v.message);
const hexToBytes = (h: string) => new Uint8Array(h.match(/../g)!.map((b) => parseInt(b, 16)));

describe('S3: the four AADs, built by the client', () => {
  const A = json('aads.json');
  const key = hexToBytes(A.session_key_hex);
  const em = new EncryptionManager(Wallet.createRandom() as any);
  const objects = [
    ['chunk', aadChunk(A.chunk_index, A.request_id)],
    ['parsed', aadParsed(A.chunk_index, A.request_id)],
    ['encrypted_response', aadResponse(A.request_id)],
    ['message', aadMessage(A.request_id)],
  ] as const;

  it.each(objects)('%s: the built AAD is the node\'s, and decrypts its object', (name, aad) => {
    expect(aad).toBe(A[name].aad);
    expect(em.decryptWithAad(key, A[name], aad)).toBe(A[name].plaintext);
  });

  it.each(objects)('%s: any other AAD fails, and the frame\'s aadHex is never read', (name, aad) => {
    const other = { ...A[name], aadHex: Buffer.from(aad).toString('hex') };   // even a correct aadHex is ignored
    expect(() => em.decryptWithAad(key, other, aad + 'x')).toThrow();
    expect(() => em.decryptWithAad(key, A[name], aadChunk(A.chunk_index + 1, A.request_id))).toThrow();
    expect(() => em.decryptWithAad(key, A[name], name === 'message' ? aadMessage('req-other') : aadParsed(A.chunk_index, 'req-other'))).toThrow();
  });

  it('the forms cannot collide: index and id are told apart, and the prompt path\'s AADs differ', () => {
    expect(aadChunk(41, '2')).not.toBe(aadChunk(4, '12'));
    expect(aadChunk(4, '1_2')).not.toBe(aadChunk(41, '2'));
    expect(aadChunk(0, 'x')).not.toBe('chunk_0');
    expect(aadResponse('x')).not.toBe('encrypted_response_final');
    expect(aadParsed(0, 'message_x')).not.toBe(aadMessage('x'));
  });
});

describe('S8: the final message and the changes, read strictly', () => {
  it.each(WITH_MESSAGE)('%s: its message is read as sent', (_f, v) => {
    expect(readFinalMessage(JSON.stringify(v.message))).toEqual(v.message);
  });

  it.each(WITH_MESSAGE)('%s: its changes are read, and joined equal the final texts when deltas_match', (_f, v) => {
    const changes = v.changes.list.flatMap((c: any) => readChanges(JSON.stringify([c])));
    const joined = applyChanges(changes);
    if (v.message.deltas_match) {
      expect(joined.content).toBe(v.message.content);
      expect(joined.reasoning).toBe(v.message.reasoning_content);
    }
  });

  it.each([
    ['not JSON', '{'],
    ['not an object', '[]'],
    ['a missing field', JSON.stringify({ role: 'assistant', content: '', reasoning_content: '', tool_calls: [], finish_reason: 'stop', parse: 'ok' })],
    ['content not a string', JSON.stringify({ role: 'assistant', content: null, reasoning_content: '', tool_calls: [], finish_reason: 'stop', parse: 'ok', deltas_match: true })],
    ['tool_calls not an array', JSON.stringify({ role: 'assistant', content: '', reasoning_content: '', tool_calls: {}, finish_reason: 'stop', parse: 'ok', deltas_match: true })],
    ['an unknown parse', JSON.stringify({ role: 'assistant', content: '', reasoning_content: '', tool_calls: [], finish_reason: 'stop', parse: 'maybe', deltas_match: true })],
    ['an unknown finish_reason', JSON.stringify({ role: 'assistant', content: '', reasoning_content: '', tool_calls: [], finish_reason: 'cancelled', parse: 'ok', deltas_match: true })],
    ['a call without a string name', JSON.stringify({ role: 'assistant', content: '', reasoning_content: '', tool_calls: [{ id: 'c', type: 'function', function: { arguments: '{}' } }], finish_reason: 'tool_calls', parse: 'ok', deltas_match: true })],
    ['arguments not a string', JSON.stringify({ role: 'assistant', content: '', reasoning_content: '', tool_calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: {} } }], finish_reason: 'tool_calls', parse: 'ok', deltas_match: true })],
  ])('a message with %s is refused TOOL_CALLING_PROTOCOL_ERROR', (_n, text) => {
    expect(() => readFinalMessage(text)).toThrow(expect.objectContaining({ code: 'TOOL_CALLING_PROTOCOL_ERROR' }));
  });

  it('changes that are not an array of objects are refused TOOL_CALLING_PROTOCOL_ERROR', () => {
    for (const bad of ['{', '{}', '[1]', '[null]', JSON.stringify([{ content_delta: 3 }])]) {
      expect(() => readChanges(bad), bad).toThrow(expect.objectContaining({ code: 'TOOL_CALLING_PROTOCOL_ERROR' }));
    }
  });
});

describe('S4: the payload of a messages request', () => {
  const messages = [{ role: 'user', content: 'Show me src/main.rs.' }];
  const tools = json('qwen4-35b-a3b--single-call.json').request.payload.tools;

  it('carries messages and tools, the sampling fields, and never a prompt', () => {
    const p = buildToolCallingPayload({ messages, tools, toolChoice: 'none', parallelToolCalls: false }, { model: 'm', maxTokens: 512, temperature: 0.2, seed: 7, thinking: 'high' });
    expect(p).toEqual({ messages, tools, tool_choice: 'none', parallel_tool_calls: false, model: 'm', max_tokens: 512, temperature: 0.2, seed: 7, thinking: 'high', stream: true });
    expect('prompt' in p).toBe(false);
  });

  it('leaves out what was not given; maxTokens null means no field', () => {
    expect(buildToolCallingPayload({ messages }, { model: 'm', maxTokens: null })).toEqual({ messages, model: 'm', temperature: 0.7, stream: true });
  });

  it('images keep their message index and their order', () => {
    const images = [{ data: 'aaaa', format: 'png' as const, message: 0 }, { data: 'bbbb', format: 'jpeg' as const }];
    expect(buildToolCallingPayload({ messages, images }, { model: 'm' }).images).toEqual([{ data: 'aaaa', format: 'png', message: 0 }, { data: 'bbbb', format: 'jpeg' }]);
  });

  it.each([
    ['no messages', { messages: [] }],
    ['messages not an array', { messages: 'hi' }],
    ['a message index that is not a whole number', { messages, images: [{ data: 'a', format: 'png', message: 1.5 }] }],
    ['tool_choice other than auto or none', { messages, toolChoice: 'required' }],
  ])('%s is refused INVALID_PARAMETER before anything is sent', (_n, req) => {
    expect(() => buildToolCallingPayload(req as any, { model: 'm' })).toThrow(expect.objectContaining({ code: 'INVALID_PARAMETER' }));
  });
});

describe('S8: the raw text of a chunk', () => {
  it('a piece is its text; the empty last chunk adds nothing', () => {
    expect(chunkRawText('main', { tokens: 1 })).toBe('main');
    expect(chunkRawText('', { tokens: 0, final: true })).toBe('');
  });
  it('the node\'s own "Error: …" last chunk (tokens 0, final) is left out', () => {
    expect(chunkRawText('Error: engine failed', { tokens: 0, final: true })).toBe('');
  });
});

it('SDKError is what the readers throw', () => {
  try { readFinalMessage('{'); } catch (e) { expect(e).toBeInstanceOf(SDKError); }
});

describe('S2: HostManager.getToolCallingSupport', () => {
  it('reads <apiUrl>/v1/version: true, false, absent; in a region an unlisted host is refused and never contacted', async () => {
    const { HostManager } = await import('../../src/managers/HostManager');
    const { RegionPolicy } = await import('../../src/utils/region-policy');
    const { vi } = await import('vitest');
    const HOST = '0x' + '4'.repeat(40);
    const hm = new HostManager(Wallet.createRandom() as any, '0x' + '2'.repeat(40), { isValidModelId: () => true } as any, '0x' + '3'.repeat(40));
    for (const [caps, want] of [[{ toolCalling: true }, 'supported'], [{ toolCalling: false }, 'unsupported'], [{ imageInput: true }, 'unknown']] as const) {
      const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ capabilities: caps }) }));
      vi.stubGlobal('fetch', fetchMock);
      expect(await hm.getToolCallingSupport('https://host2.example.invalid', HOST)).toBe(want);
      expect(fetchMock).toHaveBeenCalledWith('https://host2.example.invalid/v1/version', expect.anything());
    }
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    hm.setRegionPolicy(new RegionPolicy('uk', [{ address: HOST, apiOrigin: 'https://listed.invalid' }]));
    await expect(hm.getToolCallingSupport('https://host2.example.invalid', HOST)).rejects.toMatchObject({ code: 'REGION_HOST_NOT_ALLOWED' });
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
