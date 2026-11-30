// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

// Load environment variables from .env.test
import { readFileSync } from 'fs';
import { join } from 'path';

try {
  const envPath = join(__dirname, '../../../.env.test');
  const envFile = readFileSync(envPath, 'utf-8');

  envFile.split('\n').forEach(line => {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      const [key, ...valueParts] = trimmed.split('=');
      if (key && valueParts.length > 0) {
        const value = valueParts.join('=').trim();
        // Remove quotes if present
        const cleanValue = value.replace(/^["']|["']$/g, '');
        process.env[key.trim()] = cleanValue;
      }
    }
  });
  console.log('✓ Loaded environment variables from .env.test');
  // The build-time constant the bundles get from scripts/esbuild-define.mjs (1.39.37): tests run the source.
  (globalThis as any).__REGION_HOST_LIST_SIGNER_UK__ = process.env.REGION_HOST_LIST_SIGNER_UK;
} catch (error) {
  console.warn('⚠️  Could not load .env.test:', error);
}

// Unit tests never fetch a region's signed host list from its real URL (1.39.37): the request is refused here, so a
// regional sign-in in a test sees FETCH_FAILED unless the test installs its own directory or its own fetch. The live
// tests (REGION_LIVE=1) fetch for real.
if (process.env.REGION_LIVE !== '1' && typeof globalThis.fetch === 'function') {
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: any) =>
    String(input?.url ?? input).includes('/region-hosts/')
      ? Promise.reject(new Error('unit tests do not fetch the region host list'))
      : realFetch(input, init)) as typeof fetch;
}
