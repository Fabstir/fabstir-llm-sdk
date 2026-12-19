// CK1 D12: in card mode a host named in the settings is taken as named; its access rule concerns the user's account and
// the payment service checks it (HOST_PRIVATE), never the daemon against its own key.
import { describe, it, expect, vi } from 'vitest';
import { Wallet } from 'ethers';
import { ModelRouter } from '../../src/core/ModelRouter';

vi.mock('@fabstir/sdk-core', () => ({
  hostAdmits: (m: any, account?: string) => !m?.access || m.access.mode === 'public' || (account !== undefined && (m.access.accounts ?? []).includes(account)),
}));

const host = Wallet.createRandom().address;
const MODEL = 'Org/M:m.gguf';
const MODEL_ID = '0x' + 'cd'.repeat(32);
function sdk(info: any) {
  return {
    getModelManager: () => ({ getAvailableModelsWithHosts: async () => [{ model: { huggingfaceRepo: 'Org/M', fileName: 'm.gguf', modelId: MODEL_ID }, hostCount: 1 }] }),
    getHostManager: () => ({ getHostInfo: async () => info, findHostsForModel: async () => [info] }),
    getAccessAccount: () => Wallet.createRandom().address,
  } as any;
}
const privateHost = { isRegistered: true, isActive: true, supportedModels: [MODEL_ID], metadata: { access: { mode: 'private', accounts: [] } } };

describe('CK1 D12: the named host in card mode', () => {
  it('a private named host: refused in delegate mode as before, taken as named in card mode', async () => {
    await expect(new ModelRouter(sdk(privateHost), { deep: MODEL }, { host }).initialize()).rejects.toThrow(/private/);
    await expect(new ModelRouter(sdk(privateHost), { deep: MODEL }, { host, card: true }).initialize()).resolves.toBeUndefined();
  });
  it('the other checks stand in card mode: registered, active, serving the model', async () => {
    await expect(new ModelRouter(sdk({ ...privateHost, isActive: false }), { deep: MODEL }, { host, card: true }).initialize()).rejects.toThrow(/not active/);
    await expect(new ModelRouter(sdk({ ...privateHost, supportedModels: [] }), { deep: MODEL }, { host, card: true }).initialize()).rejects.toThrow(/does not serve/);
  });
});
