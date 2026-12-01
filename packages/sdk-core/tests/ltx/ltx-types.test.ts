// Copyright (c) 2025 Fabstir. SPDX-License-Identifier: BUSL-1.1
// Sub-phase 2.1: LtxJob types + error surface + re-exports.
import 'fake-indexeddb/auto';
import { describe, it, expect } from 'vitest';
import vectors from './vectors.json';
import { LtxError, LTX_ERROR_CODES, JobType } from '../../src';
import type { LtxJob, LtxResult, LtxManifest, LtxBundle } from '../../src';

const CODES = [
  'VALIDATION_FAILED', 'SIDECAR_UNAVAILABLE', 'CAPACITY', 'GENERATION_FAILED', 'TIMEOUT',
  'LTX_BUNDLE_STALE', 'LTX_PREVALIDATION_FAILED', 'LTX_INPUT_BINDING_MISMATCH', 'LTX_PROOF_MISMATCH',
] as const;

describe('ltx.types + errors + exports (SP2.1)', () => {
  it('a job matching vectors.job type-checks; seed is a string (Constraint 9)', () => {
    const job: LtxJob = { ...vectors.job };
    expect(typeof job.seed).toBe('string');
    expect(job.resolution.w).toBe(1280);
  });

  it('LTX_ERROR_CODES exposes every wire + client code (5 + 6; SESSION_JOB_IN_FLIGHT 1.39.14, CONFIDENTIAL_HOST_NOT_ALLOWED 1.39.19)', () => {
    for (const c of CODES) expect(LTX_ERROR_CODES).toContain(c);
    expect(LTX_ERROR_CODES).toContain('SESSION_JOB_IN_FLIGHT');
    expect(LTX_ERROR_CODES.length).toBe(15);   // + REGION_HOST_NOT_ALLOWED (1.39.27), REGION_HOST_LIST_UNAVAILABLE (1.39.37)
    expect(LTX_ERROR_CODES).toContain('REGION_HOST_LIST_UNAVAILABLE');
  });

  it('LtxError carries its code and is an Error', () => {
    const e = new LtxError('boom', 'VALIDATION_FAILED');
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('LtxError');
    expect(e.code).toBe('VALIDATION_FAILED');
  });

  it('JobType values are pinned — including the MODEL_TRAINING = 6 reservation (1.38)', () => {
    // Regression pin: these values are type-load-bearing (LTX rides VIDEO_GENERATION).
    // MODEL_TRAINING is reserved by the 2026-08-22 training-jobs exchange; no behaviour
    // attaches to it until DESIGN-TRAINING-M0-INTERFACE.
    expect(JobType.LLM_INFERENCE).toBe(0);
    expect(JobType.VIDEO_TRANSCODE).toBe(1);
    expect(JobType.AUDIO_TRANSCODE).toBe(2);
    expect(JobType.IMAGE_GENERATION).toBe(3);
    expect(JobType.THREE_D_RENDER).toBe(4);
    expect(JobType.VIDEO_GENERATION).toBe(5);
    expect(JobType.MODEL_TRAINING).toBe(6);
  });

  it('LtxResult/LtxManifest/LtxBundle resolve from ../../src', () => {
    const manifest: LtxManifest = { frameCount: 3, fps: 24, resolution: { w: 1280, h: 720 }, colourEncoding: 'linear-HDR-from-LogC3', frameHashes: [], merkleRoot: '0x' };
    const result: LtxResult = { outputCID: 'u', proofCID: 'u', manifest, frames: [], billing: { unit: 'megapixel-frame', tokens: 1 } };
    const bundle: LtxBundle = { allowListVersion: 1, bundleHash: '0x', templates: [], loras: [], bounds: { frames: { min: 1, max: 257 }, fps: [24], resolutions: [] } };
    expect(result.manifest.frameCount).toBe(3);
    expect(bundle.bounds.frames.max).toBe(257);
  });

  it('M1a: LtxJob.images + bundle v2 fields type-check against the v2 fixture', async () => {
    const v2 = (await import('./bundle-fixture-v2.json')).default;
    const bundle: LtxBundle = v2 as LtxBundle;                       // imageInputs/imageSemantics/imageMaxBytes/imageFormats
    const i2v = bundle.templates.find((t) => t.templateId === 'ltx-i2v-hdr')!;
    expect(i2v.imageInputs).toBe(1);
    expect(i2v.imageSemantics).toEqual(['firstFrame']);
    expect(bundle.templates.find((t) => t.templateId === 'ltx-t2v-hdr')!.imageInputs).toBe(0);
    expect(bundle.bounds.imageMaxBytes).toBe(8388608);
    expect(bundle.bounds.imageFormats).toContain('png');
    const job: LtxJob = { templateId: 'ltx-i2v-hdr', templateHash: '0x', prompt: 'p', seed: '1', frames: 126, fps: 25, resolution: { w: 1280, h: 720 }, lora: 'l', output: 'exr-sequence', images: ['uCid0'] };
    expect(job.images!.length).toBe(1);
  });
});
