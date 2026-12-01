// Copyright (c) 2025 Fabstir
// SPDX-License-Identifier: BUSL-1.1

/**
 * T7 (1.39.37, plan H13): the owner's signing tool. It checks every host on-chain, refuses a list not newer than the
 * published one, never takes a key from the command line, and writes only a file the SDK's own verifier accepts.
 * Chain, network, files, clock and prompt are all injected. Keys and addresses are derived, never literal.
 */
import { describe, test, expect, vi } from 'vitest';
import { Wallet, id } from 'ethers';
// @ts-ignore — a plain .mjs script
import { run, buildPayload, chainFaults, DEFAULT_DAYS } from '../../scripts/sign-region-hosts.mjs';
import { parseSignedRegionHosts } from '../../src/config/region-host-list';
import { RegionHostDirectory } from '../../src/utils/region-host-directory';

const signer = new Wallet(id('fabstir-test-region-signer'));
const stranger = new Wallet(id('fabstir-test-other-signer'));
const A = new Wallet(id('fabstir-test-host-a')).address;
const B = new Wallet(id('fabstir-test-host-b')).address;
const HOSTS = [{ address: A, apiOrigin: 'https://a.example' }, { address: B, apiOrigin: 'https://b.example' }];
const LIST_URL = 'https://lists.example/region-hosts/uk.json';
const NOW = 1_800_000_000;
const DAY = 86_400;

function deps(over: Record<string, any> = {}) {
  const files = new Map<string, string>([['hosts.json', JSON.stringify(HOSTS)], ['key.json', 'KEYSTORE']]);
  const log: string[] = [];
  const d: any = {
    verify: parseSignedRegionHosts, signer: signer.address, builtSigner: signer.address, listUrl: LIST_URL,
    chainTime: vi.fn(async () => NOW),
    registry: {
      isActiveNode: vi.fn(async () => true),
      getNodeApiUrl: vi.fn(async (a: string) => `${HOSTS.find((h) => h.address === a)!.apiOrigin}/`),
    },
    readText: (p: string) => { if (!files.has(p)) throw new Error(`no such file: ${p}`); return files.get(p)!; },
    writeText: vi.fn((p: string, t: string) => { files.set(p, t); }),
    exists: (p: string) => files.has(p),
    fetchText: vi.fn(async () => undefined),            // nothing published yet (HTTP 404)
    wallet: {
      fromKey: vi.fn((key: string) => new Wallet(key)),
      fromKeystore: vi.fn(async (json: string, password: string) => { if (json !== 'KEYSTORE' || password !== 'pw') throw new Error('incorrect password'); return signer; }),
      create: vi.fn(() => signer),
    },
    env: {}, now: () => NOW, ask: vi.fn(async () => 'pw'), log: (l: string) => log.push(l),
    ...over,
  };
  return { d, files, log, text: () => log.join('\n') };
}
const publishedFile = (issuedAt: number, by: Wallet = signer) => {
  const payload = buildPayload({ region: 'uk', hosts: HOSTS, issuedAt, days: 30 });
  return JSON.stringify({ payload, signature: by.signMessageSync(payload) });
};

describe('the payload', () => {
  test('one fixed key order, no whitespace, exactly the listed fields of each host', () => {
    const payload = buildPayload({ region: 'uk', hosts: [{ address: A, apiOrigin: 'https://a.example', note: 'dropped' }], issuedAt: NOW, days: 30 });
    expect(payload).toBe(`{"type":"fabstir-region-hosts","version":1,"region":"uk","issuedAt":${NOW},"expiresAt":${NOW + 30 * DAY},"hosts":[{"address":"${A}","apiOrigin":"https://a.example"}]}`);
    expect(DEFAULT_DAYS).toBe(30);   // the owner's choice
  });
});

describe('the chain check', () => {
  test('every host must be an active node registered at exactly its listed origin; reads go one at a time', async () => {
    let inFlight = 0, max = 0;
    const slow = async <T>(v: T) => { inFlight++; max = Math.max(max, inFlight); await new Promise((r) => setTimeout(r, 2)); inFlight--; return v; };
    const registry = {
      isActiveNode: vi.fn((a: string) => slow(a !== B)),
      getNodeApiUrl: vi.fn((_a: string) => slow('https://elsewhere.example/v1')),
    };
    expect(await chainFaults(HOSTS, registry)).toEqual([
      `${A}: registered at https://elsewhere.example/v1, listed at https://a.example`,
      `${B}: not an active node`,
    ]);
    expect(max).toBe(1);
    expect(registry.getNodeApiUrl).toHaveBeenCalledTimes(1);   // not asked for an inactive node
  });
  test('a registered URL with a path or trailing slash matches its origin; one that is not a URL does not', async () => {
    const ok = { isActiveNode: async () => true, getNodeApiUrl: async () => 'https://a.example/api/' };
    expect(await chainFaults([HOSTS[0]], ok)).toEqual([]);
    const bad = { isActiveNode: async () => true, getNodeApiUrl: async () => '' };
    expect(await chainFaults([HOSTS[0]], bad)).toHaveLength(1);
  });
});

describe('sign', () => {
  test('with a keystore: chain-checked, signed, verified by the SDK, written; the file loads in the SDK', async () => {
    const { d, files, text } = deps();
    expect(await run(['sign', 'hosts.json', '--keystore', 'key.json'], d)).toBe(0);
    expect(d.ask).toHaveBeenCalledWith('Password for key.json: ', { show: false });
    expect(d.registry.isActiveNode).toHaveBeenCalledTimes(2);
    const written = files.get('uk.json')!;
    const list = parseSignedRegionHosts(written, { region: 'uk', signer: signer.address });
    expect(list).toMatchObject({ region: 'uk', issuedAt: NOW, expiresAt: NOW + 30 * DAY, hosts: HOSTS });
    expect(text()).toContain(`Upload it to ${LIST_URL}`);
    // The lifetime as signed, even when the clock has moved on since the list was dated (the password took a while).
    const later = deps();
    let tick = 0;
    later.d.now = () => NOW + (tick++ ? 45 : 0);
    expect(await run(['sign', 'hosts.json', '--keystore', 'key.json', '--skip-chain-check'], later.d)).toBe(0);
    expect(later.text()).toMatch(/valid for 30 days, until /);
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000 + 5000);
    const dir = new RegionHostDirectory({ region: 'uk', url: LIST_URL, signer: signer.address, storage: null, fetchText: async () => written });
    expect((await dir.load()).state).toBe('loaded');
    vi.useRealTimers();
  });
  test('--days and --out; the key from REGION_SIGNER_KEY', async () => {
    const { d, files } = deps({ env: { REGION_SIGNER_KEY: signer.privateKey } });
    expect(await run(['sign', 'hosts.json', '--days', '7', '--out', 'out/uk-new.json'], d)).toBe(0);
    expect(d.wallet.fromKey).toHaveBeenCalledWith(signer.privateKey);
    expect(parseSignedRegionHosts(files.get('out/uk-new.json')!, { region: 'uk', signer: signer.address }).expiresAt).toBe(NOW + 7 * DAY);
  });
  test('refused, nothing written: a host the chain disagrees with', async () => {
    const { d, text } = deps();
    d.registry.isActiveNode = vi.fn(async (a: string) => a !== B);
    expect(await run(['sign', 'hosts.json', '--keystore', 'key.json'], d)).toBe(1);
    expect(text()).toContain(`${B}: not an active node`);
    expect(d.writeText).not.toHaveBeenCalled();
    expect(d.ask).not.toHaveBeenCalled();                  // refused before the key is asked for
  });
  test('refused: not newer than the published list (a clock set back); newer is accepted', async () => {
    for (const [publishedAt, code] of [[NOW + 10, 1], [NOW, 1], [NOW - 1, 0]] as const) {
      const { d, text } = deps({ fetchText: vi.fn(async () => publishedFile(publishedAt)) });
      expect(await run(['sign', 'hosts.json', '--keystore', 'key.json'], d)).toBe(code);
      if (code) { expect(text()).toMatch(/not newer than the published one/); expect(d.writeText).not.toHaveBeenCalled(); }
      expect(d.fetchText).toHaveBeenCalledWith(LIST_URL);
    }
  });
  test('refused: the published list cannot be read, or does not verify — unless --skip-published-check', async () => {
    for (const fetchText of [vi.fn(async () => { throw new Error('HTTP 502'); }), vi.fn(async () => publishedFile(NOW - 100, stranger))]) {
      const { d, text } = deps({ fetchText });
      expect(await run(['sign', 'hosts.json', '--keystore', 'key.json'], d)).toBe(1);
      expect(text()).toMatch(/cannot read the published list/);
      expect(d.writeText).not.toHaveBeenCalled();
      const again = deps({ fetchText });
      expect(await run(['sign', 'hosts.json', '--keystore', 'key.json', '--skip-published-check'], again.d)).toBe(0);
    }
  });
  test('refused: a key that is not the region\'s signer — the SDK would refuse the file, so it is never written', async () => {
    const { d, text } = deps({ env: { REGION_SIGNER_KEY: stranger.privateKey } });
    expect(await run(['sign', 'hosts.json'], d)).toBe(1);
    expect(text()).toMatch(/does not pass the SDK's own check.*SIGNATURE/);
    expect(d.writeText).not.toHaveBeenCalled();
  });
  test('refused: a host the SDK would refuse (lower-case address, http origin), even with the chain check skipped', async () => {
    for (const bad of [{ address: A.toLowerCase(), apiOrigin: 'https://a.example' }, { address: A, apiOrigin: 'http://a.example' }]) {
      const { d, files } = deps();
      files.set('hosts.json', JSON.stringify([bad]));
      expect(await run(['sign', 'hosts.json', '--keystore', 'key.json', '--skip-chain-check'], d)).toBe(1);
      expect(d.writeText).not.toHaveBeenCalled();
    }
  });
  test('refused: no key, a wrong password, a missing or malformed hosts file, a bad --days', async () => {
    const none = deps();
    expect(await run(['sign', 'hosts.json'], none.d)).toBe(1);
    expect(none.text()).toMatch(/no key/);
    const wrong = deps({ ask: vi.fn(async () => 'nope') });
    expect(await run(['sign', 'hosts.json', '--keystore', 'key.json'], wrong.d)).toBe(1);
    expect(wrong.text()).toMatch(/key could not be read.*incorrect password/);
    expect(await run(['sign'], deps().d)).toBe(1);
    expect(await run(['sign', 'absent.json', '--keystore', 'key.json'], deps().d)).toBe(1);
    const notArray = deps();
    notArray.files.set('hosts.json', '{"address":"x"}');
    expect(await run(['sign', 'hosts.json', '--keystore', 'key.json'], notArray.d)).toBe(1);
    for (const days of ['0', '1.5', 'many']) expect(await run(['sign', 'hosts.json', '--keystore', 'key.json', '--days', days], deps().d)).toBe(1);
    for (const x of [none, wrong, notArray]) expect(x.d.writeText).not.toHaveBeenCalled();
  });
  test('a key is never read from the command line', async () => {
    const { d, text } = deps();
    expect(await run(['sign', 'hosts.json', '--key', signer.privateKey], d)).toBe(1);
    expect(d.wallet.fromKey).not.toHaveBeenCalled();
    expect(text()).toMatch(/unknown option --key/);
    expect(text()).not.toContain(signer.privateKey);
  });
  test('two steps, for a key kept elsewhere: --prepare writes the payload; --payload with --signature assembles and verifies', async () => {
    const { d, files, text } = deps();
    expect(await run(['sign', 'hosts.json', '--prepare'], d)).toBe(0);
    const payload = files.get('uk.json.payload')!;
    expect(payload).toBe(buildPayload({ region: 'uk', hosts: HOSTS, issuedAt: NOW, days: 30 }));
    expect(files.has('uk.json')).toBe(false);
    expect(text()).toContain(signer.address);
    expect(d.ask).not.toHaveBeenCalled();
    expect(await run(['sign', '--payload', 'uk.json.payload', '--signature', signer.signMessageSync(payload)], d)).toBe(0);
    expect(parseSignedRegionHosts(files.get('uk.json')!, { region: 'uk', signer: signer.address }).hosts).toEqual(HOSTS);
    expect(d.wallet.fromKeystore).not.toHaveBeenCalled();
    const bad = deps();
    bad.files.set('uk.json.payload', payload);
    expect(await run(['sign', '--payload', 'uk.json.payload', '--signature', stranger.signMessageSync(payload)], bad.d)).toBe(1);
    expect(bad.files.has('uk.json')).toBe(false);
  });
});

describe('verify', () => {
  test('a good file or URL: 0, with the hosts and the days left', async () => {
    const { d, files, text } = deps({ fetchText: vi.fn(async () => publishedFile(NOW - 10 * DAY)) });
    files.set('uk.json', publishedFile(NOW - 10 * DAY));
    expect(await run(['verify', 'uk.json'], d)).toBe(0);
    expect(text()).toContain('(20 days left)');
    expect(text()).toContain(A);
    expect(await run(['verify', LIST_URL], d)).toBe(0);
    expect(d.fetchText).toHaveBeenCalledWith(LIST_URL);
  });
  test('--min-days: 1 below it, 0 at it', async () => {
    const { d, files, text } = deps();
    files.set('uk.json', publishedFile(NOW - 10 * DAY));
    expect(await run(['verify', 'uk.json', '--min-days', '21'], d)).toBe(1);
    expect(text()).toMatch(/20 days left, fewer than 21/);
    expect(await run(['verify', 'uk.json', '--min-days', '20'], d)).toBe(0);
  });
  test('1: another signer, an expired list, a host the chain disagrees with, nothing published, no argument', async () => {
    const other = deps();
    other.files.set('uk.json', publishedFile(NOW - 100, stranger));
    expect(await run(['verify', 'uk.json'], other.d)).toBe(1);
    expect(other.text()).toMatch(/SIGNATURE/);
    const expired = deps();
    expired.files.set('uk.json', publishedFile(NOW - 31 * DAY));
    expect(await run(['verify', 'uk.json'], expired.d)).toBe(1);
    expect(expired.text()).toMatch(/expired/);
    const chain = deps();
    chain.files.set('uk.json', publishedFile(NOW - 100));
    chain.d.registry.isActiveNode = vi.fn(async () => false);
    expect(await run(['verify', 'uk.json'], chain.d)).toBe(1);
    expect(chain.text()).toMatch(/not an active node/);
    const nothing = deps();
    expect(await run(['verify', LIST_URL], nothing.d)).toBe(1);   // fetchText → undefined: nothing published
    expect(nothing.text()).toMatch(/nothing is published at /);
    expect(await run(['verify'], deps().d)).toBe(1);
  });
});

describe('new-key', () => {
  test('writes an encrypted keystore and prints the address for .env.test; never overwrites one', async () => {
    const encrypt = vi.fn(async (pw: string) => `ENCRYPTED(${pw})`);
    const { d, files, text } = deps({ wallet: { create: () => ({ address: signer.address, encrypt }) } });
    expect(await run(['new-key', 'signer.json'], d)).toBe(0);
    expect(files.get('signer.json')).toBe('ENCRYPTED(pw)');
    expect(text()).toContain(`REGION_HOST_LIST_SIGNER_UK=${signer.address}`);
    expect(text()).not.toContain(signer.privateKey);
    expect(await run(['new-key', 'signer.json'], d)).toBe(1);
    expect(encrypt).toHaveBeenCalledTimes(1);
  });
  test('refused: passwords that differ or are empty, or no file named', async () => {
    const answers = ['one', 'two'];
    const differ = deps({ ask: vi.fn(async () => answers.shift()) });
    expect(await run(['new-key', 'signer.json'], differ.d)).toBe(1);
    expect(await run(['new-key', 'signer.json'], deps({ ask: vi.fn(async () => '') }).d)).toBe(1);
    expect(await run(['new-key'], deps().d)).toBe(1);
    expect(differ.d.writeText).not.toHaveBeenCalled();
  });
  test('an unknown command is refused', async () => {
    expect(await run(['publish'], deps().d)).toBe(1);
  });
});

describe('review round 1 (finding 11): the tool refuses rather than guesses', () => {
  test('options: an unknown one, the --x=y form, and a missing value are refused before anything is done', async () => {
    for (const argv of [
      ['verify', 'uk.json', '--min-days=7'], ['verify', 'uk.json', '--min-days'], ['verify', 'uk.json', '--min-days', 'seven'],
      ['verify', 'uk.json', '--min-days', '-1'], ['verify', 'uk.json', '--min-days', '1.5'], ['verify', 'uk.json', '--mindays', '7'],
      ['sign', 'hosts.json', '--keystore'], ['sign', 'hosts.json', '--keystore', '--prepare'], ['sign', 'hosts.json', 'extra.json', '--keystore', 'key.json'],
    ]) {
      const x = deps();
      x.files.set('uk.json', publishedFile(NOW - 29 * DAY));     // one day left: the alarm must not be skipped
      expect(await run(argv, x.d), argv.join(' ')).toBe(1);
      expect(x.text(), argv.join(' ')).toMatch(/^Refused: /);
      expect(x.d.writeText).not.toHaveBeenCalled();
    }
    const missing = deps();
    expect(await run(['sign', 'hosts.json', '--keystore', '--prepare'], missing.d)).toBe(1);
    expect(missing.text()).toBe('Refused: --keystore needs a value');     // not taken as a file called --prepare
  });
  test('the two-step path checks the chain too, and takes only a payload the SDK would accept', async () => {
    const prepared = deps();
    expect(await run(['sign', 'hosts.json', '--prepare'], prepared.d)).toBe(0);
    const payload = prepared.files.get('uk.json.payload')!;
    const signature = signer.signMessageSync(payload);
    const inactive = deps();
    inactive.files.set('uk.json.payload', payload);
    inactive.d.registry.isActiveNode = vi.fn(async () => false);
    expect(await run(['sign', '--payload', 'uk.json.payload', '--signature', signature], inactive.d)).toBe(1);
    expect(inactive.text()).toMatch(/not an active node/);
    expect(inactive.files.has('uk.json')).toBe(false);
    expect(await run(['sign', '--payload', 'uk.json.payload', '--signature', signature, '--skip-chain-check'], inactive.d)).toBe(0);
    for (const bad of ['not json', '[]', '{"hosts":"none"}', '{"hosts":[null]}']) {
      const x = deps();
      x.files.set('uk.json.payload', bad);
      expect(await run(['sign', '--payload', 'uk.json.payload', '--signature', signer.signMessageSync(bad)], x.d), bad).toBe(1);
      expect(x.text(), bad).toMatch(/^Refused: /);
      if (bad === '[]' || bad === '{"hosts":"none"}') expect(x.text(), bad).toMatch(/is not a prepared payload/);
      expect(x.files.has('uk.json')).toBe(false);
    }
  });
  test('nothing throws: a null host, a hosts file that is not JSON, a chain read that fails — each is "Refused"', async () => {
    const nullHost = deps();
    nullHost.files.set('hosts.json', '[null]');
    expect(await run(['sign', 'hosts.json', '--keystore', 'key.json'], nullHost.d)).toBe(1);
    expect(nullHost.text()).toMatch(/must be an array of \{ address, apiOrigin \}/);
    const notList = deps();
    notList.files.set('hosts.json', '{"address":"x"}');
    expect(await run(['sign', 'hosts.json', '--keystore', 'key.json'], notList.d)).toBe(1);
    expect(notList.text()).toMatch(/must be an array of \{ address, apiOrigin \}/);
    const rpcDown = deps();
    rpcDown.files.set('uk.json', publishedFile(NOW - 100));
    rpcDown.d.registry.isActiveNode = vi.fn(async () => { throw new Error('rpc down'); });
    expect(await run(['verify', 'uk.json'], rpcDown.d)).toBe(1);
    expect(rpcDown.text()).toMatch(/Refused: .*rpc down/);
    expect(await run(['sign', 'hosts.json', '--keystore', 'key.json'], rpcDown.d)).toBe(1);
    expect(rpcDown.d.writeText).not.toHaveBeenCalled();
  });
  test('the machine clock is checked against the chain before a list is dated (review 2)', async () => {
    for (const [chainNow, code] of [[NOW - 601, 1], [NOW + 601, 1], [NOW - 600, 0], [NOW + 600, 0]] as const) {
      const x = deps({ chainTime: vi.fn(async () => chainNow) });
      expect(await run(['sign', 'hosts.json', '--keystore', 'key.json'], x.d), String(chainNow)).toBe(code);
      if (code) { expect(x.text()).toMatch(/clock/); expect(x.d.writeText).not.toHaveBeenCalled(); expect(x.d.ask).not.toHaveBeenCalled(); }
    }
    const skipped = deps({ chainTime: vi.fn(async () => NOW - 5000) });
    expect(await run(['sign', 'hosts.json', '--keystore', 'key.json', '--skip-chain-check'], skipped.d)).toBe(0);
    expect(skipped.d.chainTime).not.toHaveBeenCalled();
  });
  test('a prepared payload dated ahead of the clock, or in milliseconds, is refused at assembly', async () => {
    for (const issuedAt of [NOW + 601, NOW * 1000]) {
      const x = deps();
      const payload = buildPayload({ region: 'uk', hosts: HOSTS, issuedAt, days: 30 });
      x.files.set('uk.json.payload', payload);
      expect(await run(['sign', '--payload', 'uk.json.payload', '--signature', signer.signMessageSync(payload)], x.d)).toBe(1);
      expect(x.text()).toMatch(/issued .* ahead/);
      expect(x.files.has('uk.json')).toBe(false);
    }
  });
  test('the address in .env.test must be the one the built SDK carries, for sign and for verify', async () => {
    const stale = deps({ builtSigner: stranger.address });
    stale.files.set('uk.json', publishedFile(NOW - 100));
    expect(await run(['sign', 'hosts.json', '--keystore', 'key.json'], stale.d)).toBe(1);
    expect(stale.text()).toMatch(/rebuild sdk-core/);
    expect(await run(['verify', 'uk.json'], stale.d)).toBe(1);
    expect(stale.d.writeText).not.toHaveBeenCalled();
    expect(stale.d.ask).not.toHaveBeenCalled();
    const newKey = deps({ builtSigner: undefined, signer: undefined, wallet: { create: () => ({ address: signer.address, encrypt: async () => 'E' }) } });
    expect(await run(['new-key', 'signer.json'], newKey.d)).toBe(0);    // making the key needs no built SDK
  });
});

describe('review round 2 (finding 4): verify judges a list as the SDK will', () => {
  test('a list dated more than a day ahead fails verify, whatever its days left; sign refuses to write one', async () => {
    const ahead = deps();
    ahead.files.set('uk.json', publishedFile(NOW + 400 * DAY));
    expect(await run(['verify', 'uk.json', '--min-days', '7'], ahead.d)).toBe(1);
    expect(ahead.text()).toMatch(/ISSUED_AHEAD/);
    const ok = deps();
    ok.files.set('uk.json', publishedFile(NOW + DAY));           // a day ahead exactly: clocks differ
    expect(await run(['verify', 'uk.json'], ok.d)).toBe(0);
    // The tool passes its own clock to the verifier for every file it checks.
    const seen: any[] = [];
    const spying = deps({ verify: (text: string, expect: any) => { seen.push(expect); return parseSignedRegionHosts(text, expect); } });
    expect(await run(['sign', 'hosts.json', '--keystore', 'key.json'], spying.d)).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((e) => e.now === NOW)).toBe(true);
  });
});

describe('file modes: only the keystore is private', () => {
  test('new-key writes the keystore as a secret; the signed list and the prepared payload are public files', async () => {
    const key = deps({ wallet: { create: () => ({ address: signer.address, encrypt: async () => 'E' }) } });
    expect(await run(['new-key', 'signer.json'], key.d)).toBe(0);
    expect(key.d.writeText.mock.calls).toEqual([['signer.json', 'E', { secret: true }]]);
    const list = deps();
    expect(await run(['sign', 'hosts.json', '--keystore', 'key.json'], list.d)).toBe(0);
    expect(list.d.writeText.mock.calls.map((c: any[]) => c[2])).toEqual([undefined]);   // another process (the uploader) must be able to read it
    const prepared = deps();
    expect(await run(['sign', 'hosts.json', '--prepare'], prepared.d)).toBe(0);
    expect(prepared.d.writeText.mock.calls.map((c: any[]) => c[2])).toEqual([undefined]);
  });
});

describe('--show-password: typing in the open, for when hidden typing goes wrong', () => {
  test('sign and new-key ask in the open only when told to', async () => {
    const shown = deps();
    expect(await run(['sign', 'hosts.json', '--keystore', 'key.json', '--show-password'], shown.d)).toBe(0);
    expect(shown.d.ask).toHaveBeenCalledWith('Password for key.json: ', { show: true });
    const key = deps({ wallet: { create: () => ({ address: signer.address, encrypt: async () => 'E' }) } });
    expect(await run(['new-key', 'signer.json', '--show-password'], key.d)).toBe(0);
    expect(key.d.ask.mock.calls).toEqual([['Password for the new keystore: ', { show: true }], ['Again: ', { show: true }]]);
    const hidden = deps({ wallet: { create: () => ({ address: signer.address, encrypt: async () => 'E' }) } });
    expect(await run(['new-key', 'signer2.json'], hidden.d)).toBe(0);
    expect(hidden.d.ask.mock.calls.every((c: any[]) => c[1].show === false)).toBe(true);
  });
  test('a wrong password says what to try next', async () => {
    const wrong = deps({ ask: vi.fn(async () => 'nope') });
    expect(await run(['sign', 'hosts.json', '--keystore', 'key.json'], wrong.d)).toBe(1);
    expect(wrong.text()).toMatch(/--show-password/);
  });
});
