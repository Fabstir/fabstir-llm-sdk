/**
 * 0.10.3 P3 (docs/development/IMPLEMENTATION-RUNNING-LIST-1-39-52.md, node dev items 1 and 3(b)): the daemon's start
 * check. A host named in FABSTIR_HOST is checked directly (registered, serves the model, its access rule admits the
 * session's depositor = the payer); the filtered model list is not what decides. Without a pinned host the filtered
 * list decides as before, and a model left with no host because of private hosts says so, naming the account.
 */
import { describe, it, expect, vi } from 'vitest';
import { ModelRouter } from '../../src/core/ModelRouter';

const DEEP = 'DeepRepo/DeepModel-GGUF:deep.gguf';
const DEEP_ID = '0x' + 'bb'.repeat(32);
const WORKSTATION = '0x' + '45'.repeat(20);
const PAYER = '0x' + 'f3'.repeat(20);
const OTHER = '0x' + '99'.repeat(20);

function sdk(opts: { hostCount?: number; pinned?: any; unfiltered?: any[]; account?: string } = {}) {
  const hostManager = {
    getHostInfo: vi.fn(async (address: string) => {
      if (opts.pinned === 'missing') throw new Error(`Host ${address} not registered`);
      return { address, isRegistered: true, isActive: true, supportedModels: [DEEP_ID], metadata: {}, ...opts.pinned };
    }),
    findHostsForModel: vi.fn(async () => opts.unfiltered ?? []),
  };
  return {
    getModelManager: () => ({
      getAvailableModelsWithHosts: vi.fn(async () => [
        { model: { huggingfaceRepo: 'DeepRepo/DeepModel-GGUF', fileName: 'deep.gguf', modelId: DEEP_ID }, hostCount: opts.hostCount ?? 0 },
      ]),
    }),
    getHostManager: () => hostManager,
    getAccessAccount: () => opts.account ?? PAYER,
    hostManager,
  } as any;
}

describe('a pinned host (FABSTIR_HOST)', () => {
  it('a private host that lists the payer: starts, although the filtered count is 0 (the node dev\'s case)', async () => {
    const s = sdk({ hostCount: 0, pinned: { metadata: { access: { mode: 'private', accounts: [PAYER.toUpperCase().replace('0X', '0x')] } } } });
    await expect(new ModelRouter(s, { deep: DEEP }, { host: WORKSTATION }).initialize()).resolves.toBeUndefined();
    expect(s.hostManager.getHostInfo).toHaveBeenCalledWith(WORKSTATION);
  });

  it('a public host that serves the model: starts', async () => {
    await expect(new ModelRouter(sdk({ hostCount: 0 }), { deep: DEEP }, { host: WORKSTATION }).initialize()).resolves.toBeUndefined();
  });

  it('a private host that does not list the payer: refuses to start, naming the host and the account', async () => {
    const s = sdk({ hostCount: 3, pinned: { metadata: { access: { mode: 'private', accounts: [OTHER] } } } });
    const err: any = await new ModelRouter(s, { deep: DEEP }, { host: WORKSTATION }).initialize().catch((e: any) => e);
    expect(err.message).toContain(WORKSTATION);
    expect(err.message).toContain(PAYER);
    expect(err.message).toMatch(/private/);
    expect(err.message).not.toMatch(/has no available hosts/);
  });

  it('a host that does not serve the configured model: refuses, naming both', async () => {
    const err: any = await new ModelRouter(sdk({ pinned: { supportedModels: ['0x' + 'cc'.repeat(32)] } }), { deep: DEEP }, { host: WORKSTATION }).initialize().catch((e: any) => e);
    expect(err.message).toContain(WORKSTATION);
    expect(err.message).toContain(DEEP);
  });

  it('a host that is not registered: refuses with the registry\'s reason', async () => {
    await expect(new ModelRouter(sdk({ pinned: 'missing' }), { deep: DEEP }, { host: WORKSTATION }).initialize()).rejects.toThrow(/not registered/);
  });

  it('review: the registry answers isRegistered false (it does not throw): refused as not registered, not as "does not serve"', async () => {
    const err: any = await new ModelRouter(sdk({ pinned: { isRegistered: false, isActive: false, supportedModels: [] } }), { deep: DEEP }, { host: WORKSTATION }).initialize().catch((e: any) => e);
    expect(err.message).toMatch(/not registered/);
    expect(err.message).toContain(WORKSTATION);
  });

  it('review: a registered host that is not active: refused', async () => {
    const err: any = await new ModelRouter(sdk({ pinned: { isRegistered: true, isActive: false } }), { deep: DEEP }, { host: WORKSTATION }).initialize().catch((e: any) => e);
    expect(err.message).toMatch(/not active/);
  });

  it('a model that is not in the approved list at all: refuses as before', async () => {
    await expect(new ModelRouter(sdk(), { deep: 'Nope/Nope-GGUF:nope.gguf' }, { host: WORKSTATION }).initialize()).rejects.toThrow(/Nope/);
  });
});

describe('no pinned host', () => {
  it('a model whose only hosts are private to others: the message says so and names the account', async () => {
    const s = sdk({ hostCount: 0, unfiltered: [{ address: WORKSTATION, metadata: { access: { mode: 'private', accounts: [OTHER] } } }] });
    const err: any = await new ModelRouter(s, { deep: DEEP }).initialize().catch((e: any) => e);
    expect(err.message).toMatch(/has no available hosts/);
    expect(err.message).toMatch(/private/);
    expect(err.message).toContain(PAYER);
  });

  it('no host at all: the message as before', async () => {
    const err: any = await new ModelRouter(sdk({ hostCount: 0 }), { deep: DEEP }).initialize().catch((e: any) => e);
    expect(err.message).toBe(`Configured deep model "${DEEP}" has no available hosts`);
  });

  it('available: starts, and never reads a host', async () => {
    const s = sdk({ hostCount: 2 });
    await new ModelRouter(s, { deep: DEEP }).initialize();
    expect(s.hostManager.getHostInfo).not.toHaveBeenCalled();
    expect(s.hostManager.findHostsForModel).not.toHaveBeenCalled();
  });
});
