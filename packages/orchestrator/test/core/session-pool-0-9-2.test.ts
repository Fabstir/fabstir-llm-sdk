import { describe, it, expect, vi } from 'vitest';
import { SessionPool } from '../../src/core/SessionPool';
import type { OrchestratorConfig, BudgetConfig, SignerLike } from '../../src/types';

/**
 * orchestrator 0.9.2 review round 3 (IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON Addendum 2): a failed allowance read
 * must give its slot back (before, three RPC failures left every later request waiting forever), and delegate mode
 * must not pile up a settlement promise per retired session.
 */

const PAYER = '0x2222222222222222222222222222222222222222';
let allowanceRead: () => Promise<any> = async () => ({ authorized: true, remaining: 10n ** 18n });

function createMockSDK() {
  return {
    getSessionManager: vi.fn().mockReturnValue({
      startSession: vi.fn().mockResolvedValue({ sessionId: 5n, jobId: 5n }),
      sendPromptStreaming: vi.fn().mockResolvedValue('ok'),
      endSession: vi.fn().mockResolvedValue(undefined),
    }),
    getPaymentManager: vi.fn().mockReturnValue({
      completeSessionJob: vi.fn().mockResolvedValue({ success: true }),
      getDelegateAuthorization: vi.fn(() => allowanceRead()),
    }),
    getModelManager: vi.fn().mockReturnValue({}),
    authenticate: vi.fn().mockResolvedValue(undefined),
    authenticateAsDelegate: vi.fn().mockResolvedValue(undefined),
  };
}
vi.mock('@fabstir/sdk-core', () => ({ FabstirSDKCore: vi.fn().mockImplementation(() => createMockSDK()) }));

const budget: BudgetConfig = { maxDepositPerSubTask: '0.001', maxTotalDeposit: '0.01', maxSubTasks: 10 };
function delegatePool(maxConcurrentSessions: number, proofGracePeriodMs = 0) {
  const signer: SignerLike = { getAddress: vi.fn().mockResolvedValue('0xdelegate') };
  const cfg: OrchestratorConfig = { sdk: createMockSDK() as any, chainId: 84532, signer, delegatePayer: PAYER, models: { fast: 'm' }, maxConcurrentSessions, budget, proofGracePeriodMs };
  return new SessionPool(cfg);
}

describe('SessionPool 0.9.2', () => {
  it('a failed allowance read gives its slot back: the next acquire does not wait forever', async () => {
    const pool = delegatePool(1);
    allowanceRead = async () => { throw new Error('rpc down'); };
    await expect(pool.acquire('m', { chainId: 84532, depositAmount: '0.001' })).rejects.toThrow('rpc down');
    allowanceRead = async () => ({ authorized: true, remaining: 10n ** 18n });
    const second = await Promise.race([
      pool.acquire('m', { chainId: 84532, depositAmount: '0.001' }).then(() => 'acquired'),
      new Promise((r) => setTimeout(() => r('waited'), 500)),
    ]);
    expect(second).toBe('acquired');
  });

  it('an allowance read returning garbage gives its slot back too', async () => {
    const pool = delegatePool(1);
    allowanceRead = async () => ({ authorized: true, remaining: 'not a number' });
    await expect(pool.acquire('m', { chainId: 84532, depositAmount: '0.001' })).rejects.toThrow();
    allowanceRead = async () => ({ authorized: true, remaining: 10n ** 18n });
    const second = await Promise.race([
      pool.acquire('m', { chainId: 84532, depositAmount: '0.001' }).then(() => 'acquired'),
      new Promise((r) => setTimeout(() => r('waited'), 500)),
    ]);
    expect(second).toBe('acquired');
  });

  it('delegate mode: a retired session adds no settlement promise (the host settles; nothing to wait for)', async () => {
    const pool = delegatePool(3, 30_000);
    for (let i = 0; i < 3; i++) {
      const { adapter, session } = await pool.acquire('m', { chainId: 84532, depositAmount: '0.001' });
      await pool.release(adapter, session, { retire: true });
    }
    expect((pool as any).pendingSettlements.length).toBe(0);
  });
});
