import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, statSync } from 'fs';
import { join, isAbsolute } from 'path';
import { homedir } from 'os';
import { spawnSync } from 'child_process';
import { openCodeConfigFromArgs, hostSummaryPluginDir, prepareHostSummaryLog } from '../../src/opencode/config';

/**
 * 0.10.4 CS1 O8/O9 (docs/development/IMPLEMENTATION-CONVERSATION-SUMMARY-CS1.md): opencode-config declares the
 * host-summary plugin by its FOLDER (OpenCode silently skips a file path, or a package.json with only "main") and turns
 * background compaction off; --no-host-summary and --opencode-v1 write neither key. The folder ships in the package.
 */
const DEEP = 'unsloth/Qwen3.8-Flash-Next-GGUF:Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf';
const ROOT = join(__dirname, '..', '..');

describe('O8 the two keys', () => {
  it('plugins: the folder, the provider\'s own base URL, providerID fabstir, a log file in ~/.fabstir; compaction background false', () => {
    const cfg = JSON.parse(openCodeConfigFromArgs(['--port', '4001'], { FABSTIR_DEEP_MODEL: DEEP }));
    expect(cfg.compaction).toEqual({ background: false });
    expect(cfg.plugins).toHaveLength(1);
    const [p] = cfg.plugins;
    expect(Object.keys(p).sort()).toEqual(['options', 'package']);
    expect(p.options).toEqual({ baseURL: cfg.providers.fabstir.settings.baseURL, providerID: 'fabstir', logFile: join(homedir(), '.fabstir', 'opencode-host-summary.log') });
    expect(p.options.baseURL).toBe('http://127.0.0.1:4001/v1');
    expect(isAbsolute(p.package)).toBe(true);
    expect(p.package).toBe(hostSummaryPluginDir());
  });

  it('the package path is a FOLDER that exists and holds package.json with exports["."] naming a file that exists', () => {
    const dir = hostSummaryPluginDir();
    expect(statSync(dir).isDirectory()).toBe(true);
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    expect(typeof pkg.exports['.']).toBe('string');
    expect(existsSync(join(dir, pkg.exports['.']))).toBe(true);
  });

  it.each([['--no-host-summary'], ['--opencode-v1']])('%s: neither key', (flag) => {
    const cfg = JSON.parse(openCodeConfigFromArgs([flag], { FABSTIR_DEEP_MODEL: DEEP }));
    expect('plugins' in cfg).toBe(false);
    expect('compaction' in cfg).toBe(false);
  });

  it('an unknown flag is still refused, and the message lists --no-host-summary', () => {
    expect(() => openCodeConfigFromArgs(['--nope'], { FABSTIR_DEEP_MODEL: DEEP })).toThrow(/--no-host-summary/);
  });
});

describe('review round 1: the log file\'s folder', () => {
  it('the opencode-config command makes ~/.fabstir (private) before printing; building the config writes nothing', () => {
    const { mkdtempSync } = require('fs');
    const { tmpdir } = require('os');
    const home = mkdtempSync(join(tmpdir(), 'cs1-home-'));
    const cfg = JSON.parse(openCodeConfigFromArgs([], { FABSTIR_DEEP_MODEL: DEEP }, undefined, home));
    expect(cfg.plugins[0].options.logFile).toBe(join(home, '.fabstir', 'opencode-host-summary.log'));
    expect(existsSync(join(home, '.fabstir'))).toBe(false);   // a pure function: no folder made
    prepareHostSummaryLog(home);
    const st = statSync(join(home, '.fabstir'));
    expect(st.isDirectory()).toBe(true);
    expect(st.mode & 0o077).toBe(0);
    const cli = readFileSync(join(ROOT, 'src', 'cli', 'orchestrate.ts'), 'utf8');
    expect(cli).toMatch(/if \(text\.includes\('"plugins"'\)\) prepareHostSummaryLog\(/);
  });
});

describe('O9 the plugin in the package', () => {
  it('the plugin is the kit\'s, unchanged (sha256 of index.mjs and package.json)', () => {
    const { createHash } = require('crypto');
    const sha = (f: string) => createHash('sha256').update(readFileSync(join(ROOT, 'opencode-kit', 'opencode-plugin', f))).digest('hex');
    expect(sha('index.mjs')).toBe(KIT_SHA.index);
    expect(sha('package.json')).toBe(KIT_SHA.pkg);
  });

  it('the package\'s files ship the plugin\'s index.mjs and package.json, and nothing else of its folder', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.files).toEqual(expect.arrayContaining(['opencode-kit/opencode-plugin/index.mjs', 'opencode-kit/opencode-plugin/package.json']));
    expect(pkg.files.filter((f: string) => f.startsWith('opencode-kit'))).toHaveLength(2);
  });

  it('the plugin\'s own tests pass (node --test, its 20 over the seven captured hook inputs)', () => {
    const run = spawnSync(process.execPath, ['--test', 'test/plugin.test.mjs'], { cwd: join(ROOT, 'opencode-kit', 'opencode-plugin'), encoding: 'utf8', timeout: 120_000 });
    expect(run.stdout).toMatch(/# pass 20/);
    expect(run.status).toBe(0);
  });
});

// The kit as received (cs1-opencode-host-summary-plugin.tar.gz, sha256 150e1324…), files hashed on 13 December
const KIT_SHA = { index: '57a9f4003d59fa15261ca477589180f157eb7fef83d5bcedeae7abd84fbf3cc5', pkg: '6f74766ad21910c0049ad1df28226efae66f7674e6d7c7128c8cf2ac8478f58b' };
