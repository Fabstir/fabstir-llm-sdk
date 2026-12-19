// CK1 D7: connect and disconnect are commands, handled before the payer / private-key check and before any goal is read.
// An older daemon would have run "connect" as a paid orchestration goal.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const connect = vi.fn(async (_d: any) => 0);
const disconnect = vi.fn(async (_d: any) => 0);
vi.mock('../../src/card/connect', () => ({ runConnect: (d: any) => connect(d), runDisconnect: (d: any) => disconnect(d) }));
const daemon = vi.fn(async (_goal: readonly string[], _env: any) => 7 as number | object);
vi.mock('../../src/card/card-daemon', () => ({ runCardDaemon: (g: any, e: any) => daemon(g, e) }));
const managerBuilt = vi.fn();
vi.mock('../../src/core/OrchestratorManager', () => ({ OrchestratorManager: vi.fn().mockImplementation(() => { managerBuilt(); throw new Error('a goal ran'); }) }));
const sdkBuilt = vi.fn();
vi.mock('@fabstir/sdk-core', () => ({
  FabstirSDKCore: vi.fn().mockImplementation(() => { sdkBuilt(); return {}; }),
  ChainRegistry: { getChain: vi.fn(() => ({ rpcUrl: 'https://rpc.example.com', contracts: {} })) },
  ChainId: { BASE_SEPOLIA: 84532 },
  SDK_CAPABILITIES: { hostEndpointFromRegistry: true },
}));

import { runCLI } from '../../src/cli/orchestrate';

describe('CK1 D7: connect / disconnect dispatch', () => {
  const env = process.env;
  let errs: string[];
  let errSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    connect.mockClear(); disconnect.mockClear(); managerBuilt.mockClear(); sdkBuilt.mockClear(); daemon.mockClear();
    connect.mockResolvedValue(0);
    errs = [];
    errSpy = vi.spyOn(console, 'error').mockImplementation((...a: any[]) => { errs.push(a.join(' ')); });
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`exit ${c}`); }) as any);
    process.exitCode = undefined;
    // Settings an older daemon would have used to run "connect" as a paid goal
    process.env = { FABSTIR_PRIVATE_KEY: '0x' + '1'.repeat(64), FABSTIR_CARD_SERVICE_URL: 'https://fiat.example.net/v1/fiat', HOME: '/home/u' } as any;
  });
  afterEach(() => { process.env = env; errSpy.mockRestore(); exitSpy.mockRestore(); process.exitCode = undefined; });

  it('connect runs the command, never a goal, with no SDK built; its code is the exit code', async () => {
    connect.mockResolvedValue(3);
    await runCLI(['node', 'orchestrate', 'connect']);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(managerBuilt).not.toHaveBeenCalled();
    expect(sdkBuilt).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(3);
  });

  it('disconnect runs its command', async () => {
    await runCLI(['node', 'orchestrate', 'disconnect']);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(connect).not.toHaveBeenCalled();
    expect(managerBuilt).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it('the key path: FABSTIR_CARD_KEY_FILE, else ~/.fabstir/card.key; the label setting is passed', async () => {
    process.env.FABSTIR_DEVICE_LABEL = 'My box';
    await runCLI(['node', 'orchestrate', 'connect']);
    expect(connect.mock.calls[0][0]).toMatchObject({ keyPath: '/home/u/.fabstir/card.key', labelSetting: 'My box' });
    process.env.FABSTIR_CARD_KEY_FILE = '/elsewhere/k';
    await runCLI(['node', 'orchestrate', 'connect']);
    expect(connect.mock.calls[1][0].keyPath).toBe('/elsewhere/k');
  });

  it('without FABSTIR_CARD_SERVICE_URL: refused, never a goal', async () => {
    delete process.env.FABSTIR_CARD_SERVICE_URL;
    await runCLI(['node', 'orchestrate', 'connect']);
    expect(connect).not.toHaveBeenCalled();
    expect(managerBuilt).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/connect needs FABSTIR_CARD_SERVICE_URL/);
  });

  it('a service URL that is not https: refused before anything runs', async () => {
    process.env.FABSTIR_CARD_SERVICE_URL = 'http://fiat.example.net/v1/fiat';
    await runCLI(['node', 'orchestrate', 'disconnect']);
    expect(disconnect).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('words after the command are refused, never read as a goal', async () => {
    await runCLI(['node', 'orchestrate', 'connect', 'and', 'write', 'code']);
    expect(connect).not.toHaveBeenCalled();
    expect(managerBuilt).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('card mode: FABSTIR_CARD_SERVICE_URL runs the card daemon, before the payer check and any goal; its refusal is the exit code', async () => {
    process.env.FABSTIR_PAYER = '0x' + 'a'.repeat(40);
    await runCLI(['node', 'orchestrate']);
    expect(daemon).toHaveBeenCalledTimes(1);
    expect(daemon.mock.calls[0][0]).toEqual([]);
    expect(managerBuilt).not.toHaveBeenCalled();
    expect(sdkBuilt).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(7);
  });

  it('card mode with goal words: the card daemon gets them (and refuses); never a goal run', async () => {
    await runCLI(['node', 'orchestrate', 'write', 'an', 'app']);
    expect(daemon.mock.calls[0][0]).toEqual(['write', 'an', 'app']);
    expect(managerBuilt).not.toHaveBeenCalled();
  });

  it('a running card daemon leaves the exit code alone', async () => {
    daemon.mockResolvedValueOnce({ running: true });
    await runCLI(['node', 'orchestrate']);
    expect(process.exitCode).toBeUndefined();
  });

  it('without FABSTIR_CARD_SERVICE_URL the card daemon never runs', async () => {
    delete process.env.FABSTIR_CARD_SERVICE_URL;
    await runCLI(['node', 'orchestrate', 'a', 'goal']).catch(() => undefined);
    expect(daemon).not.toHaveBeenCalled();
  });

  it('review round 1: an EMPTY FABSTIR_CARD_SERVICE_URL is unset (a compose file passing an unset variable): no card mode', async () => {
    process.env.FABSTIR_CARD_SERVICE_URL = '';
    await runCLI(['node', 'orchestrate', 'a', 'goal']).catch(() => undefined);
    expect(daemon).not.toHaveBeenCalled();
  });

  it('review round 2: an EMPTY FABSTIR_DEVICE_LABEL is unset (the default name), never refused', async () => {
    process.env.FABSTIR_DEVICE_LABEL = '';
    await runCLI(['node', 'orchestrate', 'connect']);
    expect(connect.mock.calls[0][0].labelSetting).toBeUndefined();
  });
});
