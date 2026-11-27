import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { run } from '../bin/linmas.mjs';
import { validateScopedManifest } from '../src/core/manifest.mjs';
import { digestDirectory } from '../src/core/scoped-skills.mjs';

const SKILL = 'linmas-secure-code-reviewer';
const POSIX = { skip: process.platform === 'win32' };

function fixture(t, scope = 'project', { customConfig = false, runner, useSpawn = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'linmas-claude-mcp-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const homedir = path.join(base, 'home');
  const cwd = path.join(base, "project's directory");
  const env = customConfig ? { CLAUDE_CONFIG_DIR: path.join(base, 'config') } : {};
  env.PATH = path.join(base, 'bin');
  fs.mkdirSync(env.PATH);
  const binaryPath = path.join(env.PATH, 'claude');
  fs.writeFileSync(binaryPath, '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  const root = scope === 'project' ? cwd : homedir;
  const cliScope = scope === 'project' ? 'project' : 'user';
  const configPath = scope === 'project' ? path.join(cwd, '.mcp.json')
    : path.join(env.CLAUDE_CONFIG_DIR || homedir, '.claude.json');
  const runtime = path.join(root, '.agents', 'linmas-mcp');
  const serverPath = path.join(runtime, 'mcp', 'server.mjs');
  const manifestPath = path.join(root, '.agents', 'linmas-manifest.json');
  fs.mkdirSync(homedir);
  fs.mkdirSync(cwd);
  const calls = [];
  const payloads = [];
  const readConfig = () => fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : { mcpServers: {} };
  const writeConfig = (mcpServers) => fs.writeFileSync(configPath, JSON.stringify({ mcpServers }));
  const dependencies = {
    homedir, cwd, env,
    claudeRunner(binary, args, options) {
      assert.equal(binary, binaryPath);
      assert.equal(options.shell, false);
      assert.equal(options.cwd, root);
      assert.equal(options.env.HOME, homedir);
      assert.equal(options.env.CLAUDE_CONFIG_DIR, env.CLAUDE_CONFIG_DIR);
      const [mcp, action, flag, selectedScope, name, json] = args;
      assert.deepEqual([mcp, flag, selectedScope, name], ['mcp', '--scope', cliScope, 'linmas']);
      calls.push(action);
      if (json) payloads.push(json);
      if (runner) return runner(action, json);
      const { mcpServers } = readConfig();
      if (action === 'add-json') {
        assert.equal(Object.hasOwn(mcpServers, name), false);
        mcpServers[name] = JSON.parse(json);
      } else {
        assert.equal(action, 'remove');
        assert.equal(json, undefined);
        delete mcpServers[name];
      }
      writeConfig(mcpServers);
      return { status: 0 };
    }
  };
  if (useSpawn) delete dependencies.claudeRunner;
  async function cli(args, answers = []) {
    let stdout = '';
    let stderr = '';
    const code = await run(['node', 'linmas', ...args], {
      isInteractive: answers.length > 0,
      readLine: async () => answers.shift() ?? null,
      stdout: { write: (chunk) => { stdout += chunk; } },
      stderr: { write: (chunk) => { stderr += chunk; } }
    }, dependencies);
    return { code, stdout, stderr };
  }
  const scopeArgs = scope === 'project' ? ['--project', cwd] : ['--global'];
  return {
    base, root, homedir, env, cli, calls, payloads, configPath, runtime, serverPath, readConfig, writeConfig, manifestPath, binaryPath,
    manifest: () => JSON.parse(fs.readFileSync(manifestPath, 'utf8')),
    install: (...args) => cli(['install', SKILL, '--agent', 'claude', '--copy', ...scopeArgs, ...args]),
    uninstall: (...args) => cli(['uninstall', '--all', '--agent', 'claude', ...scopeArgs, ...args]),
    doctor: () => cli(['doctor', ...scopeArgs])
  };
}

for (const scope of ['global', 'project']) {
  test(`registers and uninstalls a managed Claude MCP runtime in ${scope} scope`, POSIX, async (t) => {
    const data = fixture(t, scope, { customConfig: scope === 'global' });
    const { code, stdout, stderr } = await data.install('--yes');
    assert.equal(code, 0, stderr);
    const { claudeMcp } = data.manifest();
    assert.equal(claudeMcp.registered, true);
    assert.equal(claudeMcp.configPath, data.configPath);
    assert.equal(claudeMcp.scope, scope === 'global' ? 'user' : 'project');
    assert.equal(claudeMcp.runtime.path, 'linmas-mcp');
    assert.match(claudeMcp.runtime.sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(claudeMcp.server, data.readConfig().mcpServers.linmas);
    assert.equal(claudeMcp.server.command, 'node');
    assert.deepEqual(claudeMcp.server.args, [data.serverPath, '--stdio']);
    for (const file of ['mcp/server.mjs', 'src/core/version.mjs', 'policies', 'package.json']) {
      assert.equal(fs.existsSync(path.join(data.runtime, file)), true);
    }
    assert.equal(stdout.match(/Claude Code MCP .*scope \w+, (\{.*\})/)[1], data.payloads[0]);
    assert.match(stdout, /MCP registered/);
    assert.match((await data.doctor()).stdout, /claude MCP: present, runtime present/);
    await data.install('--yes');
    await data.uninstall('--dry-run');
    assert.deepEqual(data.calls, ['add-json']);
    const other = { type: 'stdio', command: 'other', args: [] };
    data.writeConfig({ ...data.readConfig().mcpServers, other });
    assert.equal((await data.uninstall('--yes')).code, 0);
    assert.deepEqual(data.calls, ['add-json', 'remove']);
    assert.deepEqual(data.readConfig().mcpServers, { other });
    assert.equal(data.manifest().claudeMcp, undefined);
    assert.equal(fs.existsSync(data.runtime), false);
  });
}

test('Claude MCP dry-run previews without invoking Claude or copying the runtime', async (t) => {
  const data = fixture(t);
  const { stdout } = await data.install('--dry-run');
  assert.match(stdout, /MCP .*scope project.*--stdio/);
  assert.deepEqual(fs.readdirSync(data.root), []);
  assert.deepEqual(data.calls, []);
});

test('Claude MCP opt-out and declined confirmation both install only skills', POSIX, async (t) => {
  const data = fixture(t);
  assert.doesNotMatch((await data.install('--no-mcp', '--yes')).stdout, /Claude Code MCP/);
  const { stdout } = await data.cli(['install', SKILL, '--agent', 'claude', '--copy', '--project', data.root], ['no']);
  assert.match(stdout, /Register the previewed Linmas MCP server/);
  assert.equal(data.manifest().skills.length, 1);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.deepEqual(data.calls, []);
  assert.equal(fs.existsSync(data.runtime), false);
});

test('missing Claude binary keeps the runtime and asks to rerun install', POSIX, async (t) => {
  const data = fixture(t);
  fs.unlinkSync(data.binaryPath);
  const { code, stderr } = await data.install('--yes');
  assert.equal(code, 0);
  assert.match(stderr, /MCP was not registered because the claude binary was not found/);
  assert.match(stderr, /Rerun linmas install after installing Claude Code/);
  assert.equal(data.manifest().skills.length, 1);
  assert.equal(data.manifest().claudeMcp.registered, false);
  assert.equal(fs.existsSync(data.serverPath), true);
  assert.match((await data.doctor()).stdout, /claude MCP: missing/);
  await data.uninstall('--yes');
  assert.deepEqual(data.calls, []);
  assert.equal(fs.existsSync(data.runtime), false);
});

test('preserves a foreign linmas entry at install and uninstall', POSIX, async (t) => {
  const data = fixture(t);
  const linmas = { type: 'stdio', command: 'node', args: [data.serverPath, '--stdio'] };
  data.writeConfig({ linmas });
  assert.match((await data.install('--yes')).stderr, /existing linmas entry/);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.equal(fs.existsSync(data.runtime), false);
  await data.uninstall('--yes');
  assert.deepEqual(data.readConfig().mcpServers, { linmas });
  assert.deepEqual(data.calls, []);
});

test('a manually replaced entry and its referenced runtime survive uninstall', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const { env, ...linmas } = data.readConfig().mcpServers.linmas;
  assert.ok(env.LINMAS_MCP_INSTALL_ID);
  data.writeConfig({ linmas });
  assert.match((await data.doctor()).stdout, /name occupied by a different entry/);
  const result = await data.uninstall('--yes');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Preserved the foreign linmas entry/);
  assert.deepEqual(data.calls, ['add-json']);
  assert.deepEqual(data.readConfig().mcpServers, { linmas });
  assert.equal(fs.existsSync(data.serverPath), true);
});

test('a failed registration keeps accurate state and retries with the same runtime', POSIX, async (t) => {
  let data;
  data = fixture(t, 'project', { runner(action, json) {
    if (data.calls.length === 1) return { status: 1, stderr: 'private error detail' };
    data.writeConfig({ linmas: JSON.parse(json) });
    return { status: 0 };
  } });
  const { stderr } = await data.install('--yes');
  assert.match(stderr, /MCP was not registered/);
  assert.match(stderr, /^cd '.*' && claude mcp add-json --scope project linmas /m);
  assert.ok(stderr.includes("'\\''"));
  assert.doesNotMatch(stderr, /private error detail/);
  const { claudeMcp: pending } = data.manifest();
  assert.equal(pending.registered, false);
  assert.equal(fs.existsSync(data.serverPath), true);
  assert.equal(fs.existsSync(data.configPath), false);
  await data.install('--yes');
  assert.deepEqual(data.manifest().claudeMcp, { ...pending, registered: true });
  assert.deepEqual(data.calls, ['add-json', 'add-json']);
});

test('removal failure keeps the registration record and a retry can clean it up', POSIX, async (t) => {
  let data;
  data = fixture(t, 'project', { runner(action) {
    if (action === 'add-json') data.writeConfig({ linmas: data.manifest().claudeMcp.server });
    else if (data.calls.length === 2) return { status: 1 };
    else data.writeConfig({});
    return { status: 0 };
  } });
  await data.install('--yes');
  const failed = await data.uninstall('--yes');
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /MCP is still registered/);
  assert.match(failed.stderr, /claude mcp remove --scope project linmas/);
  assert.equal(data.manifest().claudeMcp.registered, true);
  assert.equal(fs.existsSync(data.serverPath), true);
  await data.uninstall('--yes');
  assert.deepEqual(data.calls, ['add-json', 'remove', 'remove']);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.equal(fs.existsSync(data.runtime), false);
});

test('a Claude removal exception is nonzero and retains the record and runtime', POSIX, async (t) => {
  let data;
  data = fixture(t, 'project', { runner(action, json) {
    if (action === 'remove') throw new Error('private runner detail');
    data.writeConfig({ linmas: JSON.parse(json) });
    return { status: 0 };
  } });
  await data.install('--yes');
  const record = data.manifest().claudeMcp;
  const result = await data.uninstall('--yes');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /removal was interrupted/);
  assert.doesNotMatch(result.stderr, /private runner detail/);
  assert.deepEqual(data.manifest().claudeMcp, record);
  assert.deepEqual(data.readConfig().mcpServers.linmas, record.server);
  assert.equal(fs.existsSync(data.serverPath), true);
});

test('MCP is shared until the last Claude skill is uninstalled', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const second = 'linmas-security-operations-lead';
  await data.cli(['install', second, '--agent', 'claude', '--copy', '--project', data.root, '--no-mcp', '--yes']);
  await data.cli(['uninstall', SKILL, '--agent', 'claude', '--project', data.root, '--yes']);
  assert.deepEqual(data.calls, ['add-json']);
  assert.equal(data.manifest().claudeMcp.registered, true);
  await data.uninstall('--yes');
  assert.deepEqual(data.calls, ['add-json', 'remove']);
});

test('a symlink at the runtime destination is preserved and never used', POSIX, async (t) => {
  const data = fixture(t);
  fs.mkdirSync(path.dirname(data.runtime));
  fs.symlinkSync(data.homedir, data.runtime, 'dir');
  assert.match((await data.install('--yes')).stderr, /Could not complete Claude Code MCP setup/);
  assert.deepEqual(data.calls, []);
  assert.deepEqual(fs.readdirSync(data.homedir), []);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.equal(fs.lstatSync(data.runtime).isSymbolicLink(), true);
});

test('legacy Claude install and uninstall offer the user-scoped registration', POSIX, async (t) => {
  const data = fixture(t, 'global');
  fs.mkdirSync(path.join(data.homedir, '.claude', 'skills'), { recursive: true });
  const { stdout } = await data.cli(['install', SKILL], ['yes', 'yes']);
  assert.match(stdout, /MCP .*scope user/);
  assert.equal(data.manifest().claudeMcp.registered, true);
  await data.cli(['uninstall', SKILL], ['yes']);
  assert.deepEqual(data.calls, ['add-json', 'remove']);
  assert.equal(data.manifest().claudeMcp, undefined);
});

test('relative and empty PATH entries never run a project-local claude', POSIX, async (t) => {
  const data = fixture(t, 'project', { useSpawn: true });
  fs.writeFileSync(path.join(data.root, 'claude'), '#!/bin/sh\n: > claude-was-run\n', { mode: 0o700 });
  for (const value of [undefined, '', '.', ':.']) {
    if (value === undefined) delete data.env.PATH;
    else data.env.PATH = value;
    const result = await data.install('--yes');
    assert.equal(result.code, 0);
    assert.match(result.stderr, /claude binary was not found/);
  }
  assert.equal(fs.existsSync(path.join(data.root, 'claude-was-run')), false);
});

test('registration rejects unexpected manifest payload fields and invalid install IDs', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const manifest = data.manifest();
  for (const change of [
    (server) => { server.url = 'unexpected'; },
    (server) => { server.env.EXTRA = 'unexpected'; },
    (server) => { server.env.LINMAS_MCP_INSTALL_ID = '-'.repeat(36); }
  ]) {
    const altered = structuredClone(manifest);
    change(altered.claudeMcp.server);
    assert.throws(() => validateScopedManifest(altered, 'project'), /Manifest Claude MCP entry is invalid/);
    fs.writeFileSync(data.manifestPath, JSON.stringify(altered));
    assert.equal((await data.install('--yes')).code, 1);
  }
  assert.deepEqual(data.calls, ['add-json']);
});

test('re-registers a disappeared entry with the original previewed payload', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const installed = data.manifest().claudeMcp;
  fs.unlinkSync(data.configPath);
  const { stdout } = await data.install('--yes');
  assert.match(stdout, /MCP registered/);
  assert.deepEqual(data.calls, ['add-json', 'add-json']);
  assert.equal(data.payloads[0], data.payloads[1]);
  assert.deepEqual(data.manifest().claudeMcp, installed);
});

test('reconciles an owned entry after the final manifest save failed', POSIX, async (t) => {
  const data = fixture(t);
  const rename = fs.renameSync;
  const injected = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'linmas-manifest.json'
      && JSON.parse(fs.readFileSync(from, 'utf8')).claudeMcp?.registered) throw new Error('injected save failure');
    return rename(from, to);
  });
  assert.match((await data.install('--yes')).stderr, /injected save failure/);
  assert.equal(data.manifest().claudeMcp.registered, false);
  assert.deepEqual(data.readConfig().mcpServers.linmas, data.manifest().claudeMcp.server);
  injected.mock.restore();
  assert.match((await data.install('--yes')).stdout, /already registered/);
  assert.equal(data.manifest().claudeMcp.registered, true);
  assert.equal(data.manifest().claudeMcp.verificationPending, undefined);
  assert.deepEqual(data.calls, ['add-json']);
});

for (const state of ['modified', 'replaced']) {
  test(`preserves a ${state} runtime before refresh and before removal`, POSIX, async (t) => {
    const data = fixture(t);
    await data.install('--yes');
    const manifest = data.manifest();
    manifest.claudeMcp.runtime.sourceSha256 = '0'.repeat(64);
    fs.writeFileSync(data.manifestPath, JSON.stringify(manifest));
    if (state === 'modified') fs.appendFileSync(data.serverPath, '\n// fixture modification\n');
    else {
      fs.renameSync(data.runtime, path.join(path.dirname(data.runtime), 'old-runtime'));
      fs.mkdirSync(data.runtime);
      fs.writeFileSync(path.join(data.runtime, 'keep'), 'user data');
    }
    assert.match((await data.doctor()).stdout, new RegExp(`present, runtime ${state}`));
    const reinstall = await data.install('--yes');
    assert.match(reinstall.stderr, new RegExp(`runtime was ${state}.*Move .* to a backup location.*linmas uninstall --all`));
    const uninstall = await data.uninstall('--yes');
    assert.equal(uninstall.code, 1);
    assert.match(uninstall.stderr, /Move .* to a backup location.*then rerun your original install/);
    assert.deepEqual(data.calls, ['add-json']);
    assert.deepEqual(data.readConfig().mcpServers.linmas, manifest.claudeMcp.server);
    assert.deepEqual(data.manifest().claudeMcp, manifest.claudeMcp);
    if (state === 'modified') assert.match(fs.readFileSync(data.serverPath, 'utf8'), /fixture modification/);
    else assert.equal(fs.readFileSync(path.join(data.runtime, 'keep'), 'utf8'), 'user data');
    const backup = path.join(data.base, 'backup');
    const storage = manifest.claudeMcp.runtime.storage;
    fs.mkdirSync(backup);
    fs.renameSync(data.runtime, path.join(backup, 'linmas-mcp'));
    fs.renameSync(path.join(path.dirname(data.runtime), storage), path.join(backup, storage));
    assert.equal((await data.uninstall('--yes')).code, 0);
    assert.equal(data.manifest().claudeMcp, undefined);
    assert.deepEqual(data.calls, ['add-json', 'remove']);
    assert.equal(fs.existsSync(path.join(backup, storage, 'runtime', 'mcp', 'server.mjs')), true);
  });
}

test('doctor shows an absent runtime even while the configuration entry is present', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  fs.rmSync(fs.realpathSync(data.runtime), { recursive: true });
  assert.match((await data.doctor()).stdout, /claude MCP: present, runtime missing/);
  assert.match((await data.install('--yes')).stderr, /Managed MCP runtime is missing/);
  assert.equal((await data.uninstall('--yes')).code, 0);
  assert.deepEqual(data.calls, ['add-json', 'remove']);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.throws(() => fs.lstatSync(data.runtime), { code: 'ENOENT' });
});

test('an unlinked runtime leaves a verifiable backing copy for clean uninstall', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const storage = path.dirname(fs.realpathSync(data.runtime));
  fs.unlinkSync(data.runtime);
  assert.match((await data.doctor()).stdout, /present, runtime missing/);
  assert.equal((await data.uninstall('--yes')).code, 0);
  assert.equal(fs.existsSync(storage), false);
  assert.deepEqual(data.calls, ['add-json', 'remove']);
});

test('refreshes stale content at the same registered path without re-registering', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const manifest = data.manifest();
  const { runtime, server } = manifest.claudeMcp;
  const oldStorage = path.join(path.dirname(data.runtime), runtime.storage);
  fs.appendFileSync(data.serverPath, '\n// earlier Linmas source\n');
  runtime.sha256 = runtime.sourceSha256 = digestDirectory(data.runtime);
  fs.writeFileSync(data.manifestPath, JSON.stringify(manifest));
  assert.match((await data.doctor()).stdout, /present, runtime stale/);
  assert.match((await data.install('--dry-run')).stdout, /refresh runtime if owned and unmodified/);
  assert.match(fs.readFileSync(data.serverPath, 'utf8'), /earlier Linmas source/);
  const result = await data.install('--yes');
  assert.match(result.stdout, /runtime refreshed at the same registered path/);
  assert.doesNotMatch(fs.readFileSync(data.serverPath, 'utf8'), /earlier Linmas source/);
  assert.notEqual(data.manifest().claudeMcp.runtime.sourceSha256, runtime.sourceSha256);
  assert.equal(data.manifest().claudeMcp.runtime.version, runtime.version);
  assert.deepEqual(data.readConfig().mcpServers.linmas, server);
  assert.equal(fs.existsSync(oldStorage), false);
  assert.match((await data.doctor()).stdout, /present, runtime present/);
  assert.deepEqual(data.calls, ['add-json']);
});

test('upgrades the original directory-based runtime without metadata', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const manifest = data.manifest();
  const { runtime } = manifest.claudeMcp;
  const oldPayload = fs.realpathSync(data.runtime);
  fs.unlinkSync(data.runtime);
  fs.renameSync(oldPayload, data.runtime);
  fs.rmdirSync(path.dirname(oldPayload));
  manifest.claudeMcp.runtime = {
    path: runtime.path, sha256: runtime.sha256, device: runtime.device, inode: runtime.inode
  };
  fs.writeFileSync(data.manifestPath, JSON.stringify(manifest));
  assert.match((await data.doctor()).stdout, /present, runtime stale/);
  assert.match((await data.install('--yes')).stdout, /runtime refreshed/);
  assert.deepEqual(data.calls, ['add-json']);
  assert.equal((await data.uninstall('--yes')).code, 0);
});

test('refresh rolls back the link when installing the new manifest fails', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const manifest = data.manifest();
  manifest.claudeMcp.runtime.version = '0.0.1';
  fs.writeFileSync(data.manifestPath, JSON.stringify(manifest));
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'linmas-manifest.json') throw new Error('injected refresh save failure');
    return rename(from, to);
  });
  assert.match((await data.install('--yes')).stderr, /injected refresh save failure/);
  assert.deepEqual(data.manifest(), manifest);
  assert.match((await data.doctor()).stdout, /present, runtime stale/);
  assert.deepEqual(fs.readdirSync(path.dirname(data.runtime)).sort(),
    [manifest.claudeMcp.runtime.storage, 'linmas-manifest.json', 'linmas-mcp']);
  assert.deepEqual(data.calls, ['add-json']);
});

test('copy failure cleans private staging without publishing or calling Claude', POSIX, async (t) => {
  const data = fixture(t);
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (location, flags, ...rest) => {
    if (flags === 'wx' && location.endsWith('/server.mjs')) throw new Error('injected copy failure');
    return open(location, flags, ...rest);
  });
  assert.match((await data.install('--yes')).stderr, /injected copy failure/);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.deepEqual(fs.readdirSync(path.dirname(data.runtime)), ['linmas-manifest.json']);
  assert.deepEqual(data.calls, []);
});

test('preserves a replacement staging directory before its identity is bound', POSIX, async (t) => {
  const data = fixture(t);
  const mkdtemp = fs.mkdtempSync;
  let replaced;
  t.mock.method(fs, 'mkdtempSync', (prefix) => {
    const stage = mkdtemp(prefix);
    fs.renameSync(stage, stage + '.original');
    fs.mkdirSync(stage, { mode: 0o700 });
    fs.writeFileSync(path.join(stage, 'keep'), 'user data');
    replaced = path.join(path.dirname(data.runtime), path.basename(stage));
    return stage;
  });
  assert.match((await data.install('--yes')).stderr, /staging directory could not be authenticated/);
  assert.equal(fs.readFileSync(path.join(replaced, 'keep'), 'utf8'), 'user data');
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.deepEqual(data.calls, []);
});

test('exclusive publication preserves a directory created at the destination during copy', POSIX, async (t) => {
  const data = fixture(t);
  const symlink = fs.symlinkSync;
  t.mock.method(fs, 'symlinkSync', (source, destination, type) => {
    if (path.basename(destination) === 'linmas-mcp') fs.mkdirSync(destination);
    return symlink(source, destination, type);
  });
  const { stderr } = await data.install('--yes');
  assert.ok(stderr.includes(data.runtime));
  assert.doesNotMatch(stderr, /\/proc\/self\/fd/);
  assert.equal(fs.lstatSync(data.runtime).isDirectory(), true);
  assert.deepEqual(fs.readdirSync(path.dirname(data.runtime)).sort(), ['linmas-manifest.json', 'linmas-mcp']);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.deepEqual(data.calls, []);
});

test('unreadable Claude configuration preserves the entry, record and runtime', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (location, flags, ...rest) => {
    if (location === data.configPath && typeof flags === 'number') throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
    return open(location, flags, ...rest);
  });
  assert.match((await data.install('--yes')).stderr, /configuration could not be read safely/);
  assert.match((await data.doctor()).stdout, /could not verify configuration, runtime present/);
  const uninstall = await data.uninstall('--yes');
  assert.equal(uninstall.code, 1);
  assert.match(uninstall.stderr, /configuration could not be read safely/);
  assert.deepEqual(data.calls, ['add-json']);
  assert.equal(data.manifest().claudeMcp.registered, true);
  assert.equal(fs.existsSync(data.serverPath), true);
});

test('rechecks the configuration entry after runtime and executable checks', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const access = fs.accessSync;
  const foreign = { type: 'stdio', command: 'other', args: [] };
  t.mock.method(fs, 'accessSync', (location, ...rest) => {
    if (location === data.binaryPath) data.writeConfig({ linmas: foreign });
    return access(location, ...rest);
  });
  const result = await data.uninstall('--yes');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Preserved the foreign linmas entry/);
  assert.deepEqual(data.calls, ['add-json']);
  assert.deepEqual(data.readConfig().mcpServers.linmas, foreign);
  assert.equal(fs.existsSync(data.serverPath), true);
});

test('an unverified successful add keeps the record and runtime on later uninstall', POSIX, async (t) => {
  let alternatePath;
  const data = fixture(t, 'global', { runner(action, json) {
    assert.equal(action, 'add-json');
    if (fs.existsSync(alternatePath)) return { status: 1 };
    fs.writeFileSync(alternatePath, JSON.stringify({ mcpServers: { linmas: JSON.parse(json) } }));
    return { status: 0 };
  } });
  alternatePath = path.join(data.base, 'alternate-config.json');
  assert.match((await data.install('--yes')).stderr, /could not verify registration/);
  assert.equal(data.manifest().claudeMcp.verificationPending, true);
  assert.match((await data.install('--yes')).stderr, /could not verify registration/);
  assert.match((await data.doctor()).stdout, /could not verify configuration, runtime present/);
  const uninstall = await data.uninstall('--yes');
  assert.equal(uninstall.code, 1);
  assert.match(uninstall.stderr, /runtime and record were retained/);
  assert.equal(data.manifest().claudeMcp.registered, false);
  assert.equal(fs.existsSync(data.serverPath), true);
  assert.deepEqual(data.calls, ['add-json', 'add-json']);
});

test('legacy uninstall still removes valid skills with a corrupt scoped manifest', POSIX, async (t) => {
  const data = fixture(t, 'global');
  const skills = path.join(data.homedir, '.claude', 'skills');
  fs.mkdirSync(skills, { recursive: true });
  await data.cli(['install', SKILL], ['yes', 'yes']);
  fs.writeFileSync(data.manifestPath, '{corrupt');
  const result = await data.cli(['uninstall', SKILL], ['yes']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /ownership metadata.*cleanup skipped/);
  assert.equal(fs.existsSync(path.join(skills, SKILL)), false);
  assert.deepEqual(data.calls, ['add-json']);
  assert.equal(fs.existsSync(data.serverPath), true);
  assert.equal(fs.readFileSync(data.manifestPath, 'utf8'), '{corrupt');
});

test('scoped global uninstall still removes valid skills with a corrupt legacy manifest', POSIX, async (t) => {
  const data = fixture(t, 'global');
  await data.install('--yes');
  const config = path.join(data.homedir, '.claude');
  fs.writeFileSync(path.join(config, 'linmas-manifest.json'), '{corrupt');
  const result = await data.uninstall('--yes');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /ownership metadata.*cleanup skipped/);
  assert.equal(fs.existsSync(path.join(config, 'skills', SKILL)), false);
  assert.deepEqual(data.calls, ['add-json']);
  assert.equal(fs.existsSync(data.serverPath), true);
  assert.equal(data.manifest().claudeMcp.registered, true);
});

test('copied runtime handles initialize and tools/list over stdio', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' }
  ];
  const input = path.join(data.base, 'requests.jsonl');
  const output = path.join(data.base, 'responses.jsonl');
  fs.writeFileSync(input, requests.map((request) => JSON.stringify(request)).join('\n') + '\n');
  const stdin = fs.openSync(input, 'r');
  const stdout = fs.openSync(output, 'wx');
  const child = spawn(process.execPath, [data.serverPath, '--stdio'], {
    cwd: data.root, env: { HOME: data.homedir }, stdio: [stdin, stdout, 'inherit'], timeout: 10000
  });
  fs.closeSync(stdin);
  fs.closeSync(stdout);
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  const responses = new Map(fs.readFileSync(output, 'utf8').trim().split('\n').map((line) => {
    const response = JSON.parse(line);
    return [response.id, response.result];
  }));
  assert.equal(responses.get(1).serverInfo.name, 'linmas');
  assert.equal(new Set(responses.get(2).tools.map((tool) => tool.name)).size, 7);
});
