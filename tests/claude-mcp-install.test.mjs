import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { run } from '../bin/linmas.mjs';
import { validateScopedManifest } from '../src/core/manifest.mjs';
import { digestDirectory } from '../src/core/scoped-skills.mjs';

const SKILL = 'linmas-secure-code-reviewer';
const POSIX = { skip: process.platform === 'win32' };
const ABSENT = { status: 1, stdout: '', stderr: 'No MCP server named "linmas". Run `claude mcp add` to add one.\n' };

function fixture(t, scope = 'project', { customConfig = false, homeProject = false, runner, useSpawn = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'linmas-claude-mcp-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const homedir = path.join(base, 'home');
  const cwd = homeProject ? homedir : path.join(base, "project's directory");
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
  if (!homeProject) fs.mkdirSync(cwd);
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
      const action = args[0] === '--version' ? '--version' : args[1];
      const json = args[5];
      if (action !== 'get' || !runner) assert.equal(options.env.CLAUDE_CONFIG_DIR, env.CLAUDE_CONFIG_DIR);
      if (action === '--version') {
        assert.deepEqual(args, ['--version']);
        assert.equal(options.stdio, 'ignore');
      } else if (action === 'get') {
        assert.deepEqual(args, ['mcp', 'get', 'linmas']);
        assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
      } else {
        assert.deepEqual(args.slice(0, 5), ['mcp', action, '--scope', cliScope, 'linmas']);
        assert.equal(options.stdio, 'ignore');
      }
      calls.push(action);
      if (json) payloads.push(json);
      const { mcpServers } = readConfig();
      const name = 'linmas';
      if (runner) return runner(action, json, options);
      if (action === 'get') return Object.hasOwn(mcpServers, name) ? { status: 0, stdout: 'linmas:', stderr: '' } : ABSENT;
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
      readLine: async () => {
        const answer = answers.shift();
        return typeof answer === 'function' ? answer() : answer ?? null;
      },
      stdout: { write: (chunk) => { stdout += chunk; } },
      stderr: { write: (chunk) => { stderr += chunk; } }
    }, dependencies);
    return { code, stdout, stderr };
  }
  const scopeArgs = scope === 'project' ? ['--project', cwd] : ['--global'];
  return {
    base, root, homedir, env, dependencies, cli, calls, payloads, configPath, runtime, serverPath, readConfig, writeConfig, manifestPath, binaryPath,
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
  const optOut = await data.install('--no-mcp', '--yes');
  assert.equal(optOut.code, 0);
  assert.doesNotMatch(optOut.stdout, /Claude Code MCP/);
  const { code, stdout } = await data.cli(['install', SKILL, '--agent', 'claude', '--copy', '--project', data.root], ['no']);
  assert.equal(code, 0);
  assert.match(stdout, /Register the previewed Linmas MCP server/);
  assert.equal(data.manifest().skills.length, 1);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.deepEqual(data.calls, []);
  assert.equal(fs.existsSync(data.runtime), false);
});

for (const [label, selection, binary] of [
  ['one skill', ['--skill', 'secure-code-reviewer'], 'synthetic host executable marker\n'],
  ['all skills', ['--all'], 'synthetic host executable marker\n'],
  ['a missing interpreter', ['--skill', 'secure-code-reviewer'], '#!/nonexistent/linmas-claude-interpreter\n'],
  ['an env shim without its interpreter', ['--skill', 'secure-code-reviewer'], '#!/usr/bin/env definitely-missing-interpreter\n'],
  ['a non-ASCII launcher', ['--skill', 'secure-code-reviewer'], Buffer.from([0xff, 0xfe, 0x0a])]
]) {
  test(`a non-runnable Claude CLI allows skills-only install and uninstall for ${label}`, POSIX, (t) => {
    const data = fixture(t, 'global', { customConfig: true, useSpawn: true });
    const env = { ...data.env, HOME: data.homedir, CODEX_HOME: path.join(data.base, 'codex') };
    fs.mkdirSync(env.CLAUDE_CONFIG_DIR);
    fs.mkdirSync(env.CODEX_HOME);
    fs.writeFileSync(data.binaryPath, binary, { mode: 0o700 });
    const log = path.join(data.base, 'cli-output');
    const cli = (action, ...options) => {
      const fd = fs.openSync(log, 'w');
      let result;
      try {
        result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../bin/linmas.mjs'),
          action, ...selection, '--agent', 'claude', '--agent', 'codex', '--scope', 'global', ...options, '--yes'],
        { cwd: data.root, env, stdio: ['ignore', fd, fd], timeout: 15000 });
      } finally { fs.closeSync(fd); }
      const output = fs.readFileSync(log, 'utf8');
      assert.ifError(result.error);
      assert.equal(result.status, 0, output);
      return output;
    };
    const output = cli('install', '--method', 'copy');
    assert.match(output, /could not be executed/);
    assert.match(output, /MCP was not registered.*Rerun linmas install/);
    assert.doesNotMatch(output, /mcp add-json/);
    assert.deepEqual(data.manifest().skills[0].attachments.map(({ host }) => host).sort(), ['claude', 'codex']);
    assert.equal(data.manifest().claudeMcp, undefined);
    assert.ok(fs.readdirSync(path.dirname(data.runtime)).every((name) => name !== 'linmas-mcp' && !name.startsWith('.linmas-mcp-')));
    assert.equal(fs.existsSync(data.configPath), false);
    cli('uninstall');
    assert.deepEqual(data.manifest().skills, []);
    assert.equal(data.manifest().claudeMcp, undefined);
  });
}

test('missing Claude binary installs skills without copying or recording an MCP runtime', POSIX, async (t) => {
  const data = fixture(t, 'global');
  fs.unlinkSync(data.binaryPath);
  const { code, stderr } = await data.install('--yes');
  assert.equal(code, 0);
  assert.match(stderr, /claude binary.*was not found/);
  assert.match(stderr, /Rerun linmas install after installing Claude Code/);
  assert.equal(data.manifest().skills.length, 1);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.ok(fs.readdirSync(path.dirname(data.runtime)).every((name) => name !== 'linmas-mcp' && !name.startsWith('.linmas-mcp-')));
  assert.equal((await data.uninstall('--yes')).code, 0);
  assert.deepEqual(data.calls, []);
});

test('a missing Claude binary preserves a previously registered runtime and record', POSIX, async (t) => {
  const data = fixture(t, 'global');
  assert.equal((await data.install('--yes')).code, 0);
  const record = data.manifest().claudeMcp;
  assert.equal(record.registered, true);
  fs.unlinkSync(data.binaryPath);
  assert.equal((await data.install('--yes')).code, 0);
  const uninstall = await data.uninstall('--yes');
  assert.equal(uninstall.code, 1);
  assert.match(uninstall.stderr, /MCP is still registered/);
  assert.deepEqual(data.calls, ['add-json']);
  assert.deepEqual(data.readConfig().mcpServers.linmas, record.server);
  assert.deepEqual(data.manifest().claudeMcp, record);
  assert.equal(fs.existsSync(data.serverPath), true);
});

for (const code of ['ENOEXEC', 'EACCES']) {
  test(`an unlaunchable claude (${code}) leaves no first-time MCP state but keeps a registered record`, POSIX, async (t) => {
    let fail = true;
    let data;
    data = fixture(t, 'project', { runner(action, json) {
      if (fail) return { status: null, error: { code } };
      data.writeConfig({ linmas: JSON.parse(json) });
      return { status: 0 };
    } });
    const agents = path.dirname(data.runtime);
    const leftovers = () => fs.readdirSync(agents).filter((name) => name === 'linmas-mcp' || name.startsWith('.linmas-mcp-'));
    const first = await data.install('--yes');
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stderr, /could not be executed, so Claude Code MCP was not registered/);
    assert.equal(data.manifest().claudeMcp, undefined);
    assert.deepEqual(leftovers(), []);
    fail = false;
    assert.equal((await data.install('--yes')).code, 0);
    const record = data.manifest().claudeMcp;
    assert.equal(record.registered, true);
    data.writeConfig({});
    fail = true;
    const retained = await data.install('--yes');
    assert.equal(retained.code, 1);
    assert.match(retained.stderr, /could not verify registration/);
    assert.deepEqual(data.manifest().claudeMcp, { ...record, registered: false, verificationPending: true });
    assert.equal(fs.existsSync(data.serverPath), true);
    for (const name of leftovers()) fs.rmSync(path.join(agents, name), { recursive: true });
    const stale = await data.install('--yes');
    assert.equal(stale.code, 0, stale.stderr);
    assert.equal(data.manifest().claudeMcp, undefined);
    assert.deepEqual(leftovers(), []);
    assert.deepEqual(data.calls, ['add-json', 'add-json', 'add-json', 'add-json']);
  });
}

for (const status of [126, 127]) {
  test(`exit ${status} from claude is a skills-only first install but fails cautiously for a registered record`, POSIX, async (t) => {
    let fail = true;
    let data;
    data = fixture(t, 'project', { runner(action, json) {
      if (fail) return { status };
      data.writeConfig({ linmas: JSON.parse(json) });
      return { status: 0 };
    } });
    const agents = path.dirname(data.runtime);
    const leftovers = () => fs.readdirSync(agents).filter((name) => name === 'linmas-mcp' || name.startsWith('.linmas-mcp-'));
    const first = await data.install('--yes');
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stderr, /could not be executed, so Claude Code MCP was not registered/);
    assert.equal(data.manifest().claudeMcp, undefined);
    assert.deepEqual(leftovers(), []);
    fail = false;
    assert.equal((await data.install('--yes')).code, 0);
    const record = data.manifest().claudeMcp;
    assert.equal(record.registered, true);
    data.writeConfig({});
    fail = true;
    const retained = await data.install('--yes');
    assert.equal(retained.code, 1);
    assert.match(retained.stderr, /MCP was not registered. The runtime and record were retained/);
    assert.deepEqual(data.manifest().claudeMcp, { ...record, registered: false });
    assert.equal(fs.existsSync(data.serverPath), true);
    assert.deepEqual(data.calls, ['add-json', '--version', 'add-json', 'add-json']);
  });
}

test('exit 127 from registration keeps the first-time MCP state when Claude can report its version', POSIX, async (t) => {
  const data = fixture(t, 'project', { runner(action) {
    return { status: action === '--version' ? 0 : 127 };
  } });
  const install = await data.install('--yes');
  assert.equal(install.code, 1);
  assert.match(install.stderr, /MCP was not registered. The runtime and record were retained/);
  assert.equal(data.manifest().claudeMcp.registered, false);
  assert.equal(fs.existsSync(data.serverPath), true);
  assert.deepEqual(data.calls, ['add-json', '--version']);
});

for (const code of ['ENOEXEC', 'EACCES', 'ENOENT']) {
  test(`a spawn failure (${code}) after a failed registration keeps the record and runtime`, POSIX, async (t) => {
    let data;
    data = fixture(t, 'project', { runner() {
      return data.calls.length === 1 ? { status: 1 } : { status: null, error: { code } };
    } });
    const failed = await data.install('--yes');
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /MCP was not registered. The runtime and record were retained/);
    const record = data.manifest().claudeMcp;
    assert.equal(record.registered, false);
    assert.equal(Object.hasOwn(record, 'verificationPending'), false);
    const retry = await data.install('--yes');
    if (code === 'ENOENT') {
      assert.equal(retry.code, 0, retry.stderr);
      assert.match(retry.stderr, /claude binary.*was not found/);
      assert.deepEqual(data.manifest().claudeMcp, record);
    } else {
      assert.equal(retry.code, 1);
      assert.match(retry.stderr, /could not verify registration/);
      assert.deepEqual(data.manifest().claudeMcp, { ...record, verificationPending: true });
    }
    assert.equal(fs.existsSync(data.serverPath), true);
    assert.deepEqual(data.calls, ['add-json', 'add-json']);
  });
}

test('a shebang-less shell wrapper for claude is executed, not treated as missing', POSIX, async (t) => {
  const data = fixture(t, 'global', { useSpawn: true });
  fs.writeFileSync(data.binaryPath, 'exit 3\n', { mode: 0o700 });
  const install = await data.install('--yes');
  assert.equal(install.code, 1);
  assert.match(install.stderr, /MCP was not registered. The runtime and record were retained/);
  assert.equal(data.manifest().claudeMcp.registered, false);
  assert.equal(fs.existsSync(data.serverPath), true);
});

test('a project record proven stale is dropped even when claude is missing', POSIX, async (t) => {
  const data = fixture(t);
  assert.equal((await data.install('--yes')).code, 0);
  assert.equal(data.manifest().claudeMcp.registered, true);
  const agents = path.dirname(data.runtime);
  for (const name of fs.readdirSync(agents)) {
    if (name === 'linmas-mcp' || name.startsWith('.linmas-mcp-')) fs.rmSync(path.join(agents, name), { recursive: true });
  }
  data.writeConfig({});
  fs.unlinkSync(data.binaryPath);
  const install = await data.install('--yes');
  assert.equal(install.code, 0, install.stderr);
  assert.match(install.stderr, /claude binary.*was not found/);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.deepEqual(data.calls, ['add-json']);
});

test('checks an existing unregistered runtime before handling a missing Claude binary', POSIX, async (t) => {
  const data = fixture(t, 'project', { runner: () => ({ status: 1 }) });
  assert.equal((await data.install('--yes')).code, 1);
  const record = data.manifest().claudeMcp;
  assert.equal(record.registered, false);
  assert.equal(Object.hasOwn(record, 'verificationPending'), false);
  fs.unlinkSync(data.binaryPath);
  const intact = await data.install('--yes');
  assert.equal(intact.code, 0, intact.stderr);
  assert.match(intact.stderr, /claude binary.*was not found/);
  fs.unlinkSync(data.runtime);
  const missing = await data.install('--yes');
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /MCP runtime was missing.*To recover MCP/);
  assert.deepEqual(data.manifest().claudeMcp, record);
  assert.deepEqual(data.calls, ['add-json']);
});

test('preserves a foreign linmas entry at install and uninstall', POSIX, async (t) => {
  const data = fixture(t);
  const linmas = { type: 'stdio', command: 'node', args: [data.serverPath, '--stdio'] };
  data.writeConfig({ linmas });
  const install = await data.install('--yes');
  assert.equal(install.code, 1);
  assert.match(install.stderr, /existing linmas entry/);
  assert.match(install.stderr, /Skills are installed. Claude Code MCP setup did not complete/);
  assert.equal(data.manifest().skills.length, 1);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.equal(fs.existsSync(data.runtime), false);
  assert.equal((await data.install('--no-mcp', '--yes')).code, 0);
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
  const { code, stderr } = await data.install('--yes');
  assert.equal(code, 1);
  assert.match(stderr, /MCP was not registered/);
  assert.ok(stderr.includes(`&& '${data.binaryPath}' mcp add-json --scope project linmas `));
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

test('a signaled registration stays pending and a disappearing executable is an optional skip', POSIX, async (t) => {
  let attempts = 0;
  const data = fixture(t, 'project', { runner() {
    return attempts++ === 0 ? { status: null, signal: 'SIGKILL' } : { error: { code: 'ENOENT' } };
  } });
  const interrupted = await data.install('--yes');
  assert.equal(interrupted.code, 1);
  assert.match(interrupted.stderr, /could not verify registration/);
  assert.equal(data.manifest().claudeMcp.verificationPending, true);
  const missing = await data.install('--yes');
  assert.equal(missing.code, 0);
  assert.match(missing.stderr, /claude binary.*was not found/);
  assert.equal(data.manifest().claudeMcp.verificationPending, true);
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
  assert.ok(failed.stderr.includes(`'${data.binaryPath}' mcp remove --scope project linmas`));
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
  const install = await data.install('--yes');
  assert.equal(install.code, 1);
  assert.match(install.stderr, /destination already exists.*keeping the skills/);
  assert.ok((await data.doctor()).stdout.includes(data.base));
  assert.deepEqual(data.calls, []);
  assert.deepEqual(fs.readdirSync(data.homedir), []);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.equal(fs.lstatSync(data.runtime).isSymbolicLink(), true);
  fs.renameSync(data.runtime, path.join(data.base, 'runtime-backup'));
  assert.equal((await data.install('--yes')).code, 0);
  assert.equal(data.manifest().skills.length, 1);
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
    assert.match(result.stderr, /claude binary.*was not found/);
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
    assert.equal(reinstall.code, 1);
    assert.match(reinstall.stderr, new RegExp(`runtime was ${state}.*keeping the skills.*backup location.*mcp remove --scope project linmas`));
    assert.doesNotMatch(reinstall.stderr, /uninstall --all/);
    const originalSkills = data.manifest().skills;
    const backup = path.join(data.base, 'backup');
    const storage = manifest.claudeMcp.runtime.storage;
    fs.mkdirSync(backup);
    fs.renameSync(data.runtime, path.join(backup, 'linmas-mcp'));
    fs.renameSync(path.join(path.dirname(data.runtime), storage), path.join(backup, storage));
    data.writeConfig({});
    const recovered = await data.install('--yes');
    assert.equal(recovered.code, 0, recovered.stderr);
    assert.deepEqual(data.manifest().skills, originalSkills);
    assert.deepEqual(data.calls, ['add-json', 'add-json']);
    assert.equal(fs.existsSync(path.join(backup, storage, 'runtime', 'mcp', 'server.mjs')), true);
    if (state === 'modified') fs.appendFileSync(data.serverPath, '\n// another fixture modification\n');
    else {
      fs.unlinkSync(data.runtime);
      fs.mkdirSync(data.runtime);
      fs.writeFileSync(path.join(data.runtime, 'keep'), 'user data');
    }
    const recoveredRecord = data.manifest().claudeMcp;
    const uninstall = await data.uninstall('--yes');
    assert.equal(uninstall.code, 1);
    assert.match(uninstall.stderr, /backup location.*Then rerun your original linmas install/);
    assert.deepEqual(data.calls, ['add-json', 'add-json']);
    assert.deepEqual(data.readConfig().mcpServers.linmas, recoveredRecord.server);
    assert.deepEqual(data.manifest().claudeMcp, recoveredRecord);
    if (state === 'modified') assert.match(fs.readFileSync(data.serverPath, 'utf8'), /another fixture modification/);
    else assert.equal(fs.readFileSync(path.join(data.runtime, 'keep'), 'utf8'), 'user data');
  });
}

test('doctor shows an absent runtime even while the configuration entry is present', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  fs.rmSync(fs.realpathSync(data.runtime), { recursive: true });
  assert.match((await data.doctor()).stdout, /claude MCP: present, runtime missing/);
  assert.match((await data.install('--yes')).stderr, /MCP runtime was missing/);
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
  const rename = fs.renameSync;
  let switched = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) !== 'linmas-mcp') return rename(from, to);
    assert.equal(path.basename(from), 'publish');
    assert.match(fs.readFileSync(data.serverPath, 'utf8'), /earlier Linmas source/);
    rename(from, to);
    assert.doesNotMatch(fs.readFileSync(data.serverPath, 'utf8'), /earlier Linmas source/);
    switched = true;
  });
  const result = await data.install('--yes');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(switched, true);
  assert.match(result.stdout, /runtime refreshed at the same registered path/);
  assert.match(result.stdout, /Restart Claude Code sessions/);
  assert.doesNotMatch(fs.readFileSync(data.serverPath, 'utf8'), /earlier Linmas source/);
  assert.notEqual(data.manifest().claudeMcp.runtime.sourceSha256, runtime.sourceSha256);
  assert.equal(data.manifest().claudeMcp.runtime.version, runtime.version);
  assert.deepEqual(data.readConfig().mcpServers.linmas, server);
  assert.equal(fs.existsSync(oldStorage), false);
  assert.match((await data.doctor()).stdout, /present, runtime present/);
  assert.deepEqual(data.calls, ['add-json']);
});

test('migrates the original directory-based runtime with MCP-only recovery', POSIX, async (t) => {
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
  const install = await data.install('--yes');
  assert.equal(install.code, 1);
  assert.match(install.stderr, /one-time migration.*keeping the skills/);
  assert.equal(fs.lstatSync(data.runtime).isDirectory(), true);
  fs.renameSync(data.runtime, path.join(data.base, 'old-runtime'));
  data.writeConfig({});
  const retry = await data.install('--yes');
  assert.equal(retry.code, 0, retry.stderr);
  assert.equal(fs.lstatSync(data.runtime).isSymbolicLink(), true);
  assert.deepEqual(data.manifest().skills, manifest.skills);
  assert.deepEqual(data.calls, ['add-json', 'add-json']);
  assert.equal((await data.uninstall('--yes')).code, 0);
});

test('refresh keeps the old link if it cannot save the refresh intent', POSIX, async (t) => {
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
  assert.match((await data.doctor()).stdout, /Unreferenced MCP staging path/);
  assert.deepEqual(data.calls, ['add-json']);
});

test('refresh preserves a replacement of the public link after saving its intent', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const manifest = data.manifest();
  manifest.claudeMcp.runtime.version = '0.0.1';
  fs.writeFileSync(data.manifestPath, JSON.stringify(manifest));
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (path.basename(to) === 'linmas-manifest.json' && data.manifest().claudeMcp.nextRuntime) {
      fs.unlinkSync(data.runtime);
      fs.symlinkSync(data.homedir, data.runtime, 'dir');
    }
  });
  const result = await data.install('--yes');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /runtime was replaced.*keeping the skills/);
  assert.equal(fs.readlinkSync(data.runtime), data.homedir);
  assert.deepEqual(data.readConfig().mcpServers.linmas, manifest.claudeMcp.server);
  assert.deepEqual(data.calls, ['add-json']);
});

for (const interruption of ['before switch', 'after switch']) {
  test(`refresh recovers after interruption ${interruption} without losing the registered path`, POSIX, async (t) => {
    const data = fixture(t);
    await data.install('--yes');
    const manifest = data.manifest();
    manifest.claudeMcp.runtime.version = '0.0.1';
    fs.writeFileSync(data.manifestPath, JSON.stringify(manifest));
    const oldLink = fs.readlinkSync(data.runtime);
    const rename = fs.renameSync;
    const injected = t.mock.method(fs, 'renameSync', (from, to) => {
      if (interruption === 'before switch' && path.basename(to) === 'linmas-mcp') throw new Error('refresh interrupted');
      if (interruption === 'after switch' && path.basename(to) === 'linmas-manifest.json'
        && !JSON.parse(fs.readFileSync(from, 'utf8')).claudeMcp.nextRuntime) throw new Error('refresh interrupted');
      return rename(from, to);
    });
    const first = await data.install('--yes');
    assert.equal(first.code, 1);
    assert.match(first.stderr, /refresh interrupted/);
    const interrupted = data.manifest().claudeMcp;
    assert.ok(interrupted.nextRuntime);
    assert.equal(fs.readlinkSync(data.runtime) === oldLink, interruption === 'before switch');
    assert.equal(fs.existsSync(data.serverPath), true);
    assert.match((await data.doctor()).stdout, /refresh interrupted; rerun linmas install/);
    injected.mock.restore();
    const retry = await data.install('--yes');
    assert.equal(retry.code, 0, retry.stderr);
    assert.match(retry.stdout, /runtime refreshed/);
    assert.deepEqual(data.calls, ['add-json']);
    assert.equal(data.manifest().claudeMcp.nextRuntime, undefined);
    assert.deepEqual(fs.readdirSync(path.dirname(fs.realpathSync(data.runtime))), ['runtime']);
    if (interruption === 'before switch') {
      assert.ok(retry.stderr.includes(interrupted.nextRuntime.storage));
      assert.match((await data.doctor()).stdout, /Unreferenced MCP staging path/);
    } else {
      assert.deepEqual(data.manifest().claudeMcp.runtime, interrupted.nextRuntime);
    }
  });
}

test('failure cleaning the old storage warns and leaves the refreshed runtime valid', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const manifest = data.manifest();
  const oldStorage = path.join(path.dirname(data.runtime), manifest.claudeMcp.runtime.storage);
  manifest.claudeMcp.runtime.version = '0.0.1';
  fs.writeFileSync(data.manifestPath, JSON.stringify(manifest));
  const rmdir = fs.rmdirSync;
  const injected = t.mock.method(fs, 'rmdirSync', (location) => {
    if (path.basename(location).startsWith('.linmas-mcp-cleanup-')) {
      assert.notEqual(data.manifest().claudeMcp.runtime.storage, path.basename(oldStorage));
      throw new Error('injected old cleanup failure');
    }
    return rmdir(location);
  });
  const install = await data.install('--yes');
  assert.equal(install.code, 0, install.stderr);
  assert.match(install.stdout, /runtime refreshed/);
  assert.ok(install.stderr.includes(oldStorage));
  assert.match(install.stderr, /injected old cleanup failure/);
  assert.deepEqual(fs.readdirSync(path.dirname(fs.realpathSync(data.runtime))), ['runtime']);
  assert.equal(fs.existsSync(oldStorage), true);
  const doctor = await data.doctor();
  assert.match(doctor.stdout, /present, runtime present/);
  assert.ok(doctor.stdout.includes(`Unreferenced MCP staging path: ${oldStorage}`));
  injected.mock.restore();
  assert.equal((await data.install('--yes')).code, 0);
});

test('copy failure records no ownership and names the private staging path', POSIX, async (t) => {
  const data = fixture(t);
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (location, flags, ...rest) => {
    if (flags === 'wx' && location.endsWith('/server.mjs')) throw new Error('injected copy failure');
    return open(location, flags, ...rest);
  });
  const install = await data.install('--yes');
  assert.equal(install.code, 1);
  assert.match(install.stderr, /injected copy failure/);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.match((await data.doctor()).stdout, /Unreferenced MCP staging path/);
  assert.equal(fs.existsSync(data.runtime), false);
  assert.deepEqual(data.calls, []);
});

test('rejects and preserves a private, empty replacement staging directory', POSIX, async (t) => {
  const data = fixture(t);
  const mkdtemp = fs.mkdtempSync;
  let replaced;
  t.mock.method(fs, 'mkdtempSync', (prefix) => {
    const stage = mkdtemp(prefix);
    fs.renameSync(stage, stage + '.original');
    fs.mkdirSync(stage, { mode: 0o700 });
    replaced = path.join(path.dirname(data.runtime), path.basename(stage));
    return stage;
  });
  assert.match((await data.install('--yes')).stderr, /staging directory could not be authenticated/);
  assert.deepEqual(fs.readdirSync(replaced), []);
  assert.match((await data.doctor()).stdout, /Unreferenced MCP staging path/);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.deepEqual(data.calls, []);
});

test('exclusive publication preserves a directory created at the destination during copy', POSIX, async (t) => {
  const data = fixture(t);
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (source, destination) => {
    if (path.basename(destination) === 'linmas-mcp') fs.mkdirSync(destination);
    return link(source, destination);
  });
  const { code, stderr } = await data.install('--yes');
  assert.equal(code, 1);
  assert.ok(stderr.includes(data.runtime));
  assert.doesNotMatch(stderr, /\/proc\/self\/fd/);
  assert.equal(fs.lstatSync(data.runtime).isDirectory(), true);
  assert.match((await data.doctor()).stdout, /Unreferenced MCP staging path/);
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
    if (action === 'get') return fs.existsSync(alternatePath) ? { status: 0, stdout: 'linmas:', stderr: '' } : ABSENT;
    assert.equal(action, 'add-json');
    if (fs.existsSync(alternatePath)) return { status: 1 };
    fs.writeFileSync(alternatePath, JSON.stringify({ mcpServers: { linmas: JSON.parse(json) } }));
    return { status: 0 };
  } });
  alternatePath = path.join(data.base, 'alternate-config.json');
  const install = await data.install('--yes');
  assert.equal(install.code, 1);
  assert.match(install.stderr, /could not verify registration/);
  assert.equal(data.manifest().claudeMcp.verificationPending, true);
  assert.match((await data.install('--yes')).stderr, /could not verify registration/);
  const executable = fs.readFileSync(data.binaryPath);
  fs.unlinkSync(data.binaryPath);
  assert.equal((await data.install('--yes')).code, 0);
  assert.equal(data.manifest().claudeMcp.verificationPending, true);
  fs.writeFileSync(data.binaryPath, executable, { mode: 0o700 });
  assert.match((await data.doctor()).stdout, /could not verify configuration, runtime present/);
  const uninstall = await data.uninstall('--yes');
  assert.equal(uninstall.code, 1);
  assert.match(uninstall.stderr, /runtime and record were retained/);
  assert.equal(data.manifest().claudeMcp.registered, false);
  assert.equal(fs.existsSync(data.serverPath), true);
  assert.deepEqual(data.calls, ['add-json', 'add-json', 'get']);
  fs.unlinkSync(alternatePath);
  assert.equal((await data.uninstall('--yes')).code, 0);
  assert.deepEqual(data.calls, ['add-json', 'add-json', 'get', 'get']);
  assert.equal(fs.existsSync(data.serverPath), false);
  assert.equal(data.manifest().claudeMcp, undefined);
});

for (const file of ['.config.json', '.claude-relocated.json']) {
  test(`preserves a legacy record while ${file} still provides the effective entry`, POSIX, async (t) => {
    let data;
    const alternate = () => path.join(path.dirname(data.configPath), file);
    data = fixture(t, 'global', { runner(action, json) {
      if (action === 'get') return ABSENT;
      data.writeConfig({ linmas: JSON.parse(json) });
      return { status: 0 };
    } });
    await data.install('--yes');
    fs.renameSync(data.configPath, alternate());
    const manifest = data.manifest();
    manifest.claudeMcp.registered = false;
    fs.writeFileSync(data.manifestPath, JSON.stringify(manifest));
    const first = await data.uninstall('--yes');
    assert.equal(first.code, 1);
    assert.ok(first.stderr.includes(alternate()));
    assert.match(first.stderr, /still has a linmas entry/);
    assert.deepEqual(data.manifest().claudeMcp, manifest.claudeMcp);
    assert.equal(fs.existsSync(data.serverPath), true);
    assert.deepEqual(data.calls, ['add-json']);
    fs.unlinkSync(alternate());
    assert.equal((await data.uninstall('--yes')).code, 0);
    assert.equal(fs.existsSync(data.runtime), false);
    assert.equal(data.manifest().claudeMcp, undefined);
  });
}

test('checks effective configuration if alternate user config remains after an owned removal', POSIX, async (t) => {
  let data;
  data = fixture(t, 'global', { runner(action, json) {
    if (action === 'add-json') data.writeConfig({ linmas: JSON.parse(json) });
    if (action === 'remove') data.writeConfig({});
    if (action === 'get') return { status: 0, stdout: 'linmas:', stderr: '' };
    return { status: 0 };
  } });
  await data.install('--yes');
  fs.writeFileSync(path.join(data.homedir, '.config.json'), '{}');
  const result = await data.uninstall('--yes');
  assert.equal(result.code, 1);
  assert.equal(fs.existsSync(data.serverPath), true);
  assert.ok(data.manifest().claudeMcp);
  assert.deepEqual(data.calls, ['add-json', 'remove', 'get']);
});

test('install and doctor require effective user registration when a candidate config has no linmas entry', POSIX, async (t) => {
  let activeResult = ABSENT;
  const data = fixture(t, 'global', { runner(action, json) {
    if (action === 'get') return activeResult;
    assert.equal(action, 'add-json');
    data.writeConfig({ linmas: JSON.parse(json) });
    return { status: 0 };
  } });
  fs.writeFileSync(path.join(data.homedir, '.config.json'), '{}');
  const diagnose = /could not verify which configuration Claude Code uses/;
  const first = await data.install('--yes');
  assert.equal(first.code, 1);
  assert.match(first.stderr, diagnose);
  assert.equal(data.manifest().claudeMcp.registered, false);
  assert.equal(data.manifest().claudeMcp.verificationPending, true);

  const userScope = 'User config (available in all your projects)';
  const effective = (scope, serverPath) => ({
    status: 0,
    stdout: `linmas:\n  Scope: ${scope}\n  Status: ✓ Connected\n  Type: stdio\n  Command: node\n  Args: ${serverPath} --stdio\n`
  });
  activeResult = effective(userScope, data.serverPath);
  assert.match((await data.install('--yes')).stdout, /MCP is already registered/);
  assert.match((await data.doctor()).stdout, /claude MCP: present, runtime present/);
  const record = data.manifest().claudeMcp;
  assert.equal(record.registered, true);

  for (const result of [ABSENT, effective(userScope, `${data.serverPath}.backup`), effective('Local config', data.serverPath)]) {
    activeResult = result;
    const install = await data.install('--yes');
    const doctor = await data.doctor();
    assert.equal(install.code, 1);
    assert.match(install.stderr, diagnose);
    assert.doesNotMatch(install.stdout, /MCP is already registered/);
    assert.equal(doctor.code, 0, doctor.stderr);
    assert.match(doctor.stdout, /claude MCP: unverified .*runtime present/);
    assert.match(doctor.stdout, diagnose);
  }
  assert.deepEqual(data.manifest().claudeMcp, record);
  assert.equal(fs.existsSync(data.serverPath), true);
  assert.deepEqual(data.calls, ['add-json', ...Array(9).fill('get')]);
});

test('conflicting user configs block install, doctor confirmation and removal', POSIX, async (t) => {
  const data = fixture(t, 'global', { customConfig: true });
  assert.equal((await data.install('--yes')).code, 0);
  const record = data.manifest().claudeMcp;
  const alternate = path.join(data.homedir, '.config.json');
  const foreign = JSON.stringify({ mcpServers: { linmas: { command: 'other' } } });
  fs.writeFileSync(alternate, foreign);
  const install = await data.install('--yes');
  const doctor = await data.doctor();
  const uninstall = await data.uninstall('--yes');
  assert.deepEqual(data.calls, ['add-json']);
  assert.equal(install.code, 1);
  assert.ok(install.stderr.includes(alternate));
  assert.match(install.stderr, /existing MCP record and any runtime were retained/);
  assert.equal(doctor.code, 0);
  assert.ok(doctor.stdout.includes(alternate));
  assert.match(doctor.stdout, /could not verify which configuration Claude Code uses/);
  assert.doesNotMatch(doctor.stdout, /claude MCP: present/);
  assert.doesNotMatch(doctor.stdout, /retained/);
  assert.match(uninstall.stderr, /The runtime and record were retained/);
  assert.equal(uninstall.code, 1);
  assert.ok(uninstall.stderr.includes(alternate));
  assert.deepEqual(data.readConfig().mcpServers.linmas, record.server);
  assert.equal(fs.readFileSync(alternate, 'utf8'), foreign);
  assert.deepEqual(data.manifest().claudeMcp, record);
  assert.equal(fs.existsSync(data.serverPath), true);
});

for (const missingFile of [false, true]) {
  test(`project uninstall accepts ${missingFile ? 'a missing .mcp.json' : 'an empty mcpServers'} with a user namesake`, POSIX, async (t) => {
    let data;
    data = fixture(t, 'project', { runner(action, json) {
      if (action === 'get') return { status: 0, stdout: 'linmas: (user scope)', stderr: '' };
      assert.equal(action, 'add-json');
      data.writeConfig({ linmas: JSON.parse(json) });
      return { status: 0 };
    } });
    assert.equal((await data.install('--yes')).code, 0);
    if (missingFile) fs.unlinkSync(data.configPath);
    else data.writeConfig({});
    const uninstall = await data.uninstall('--yes');
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.deepEqual(data.calls, ['add-json']);
    assert.equal(data.manifest().claudeMcp, undefined);
    assert.equal(fs.existsSync(data.runtime), false);
  });
}

test('requires an explicit absence result from a spawned CLI before removing a legacy runtime', POSIX, async (t) => {
  const data = fixture(t, 'global', { useSpawn: true });
  fs.writeFileSync(data.binaryPath, '#!/bin/sh\nexit 2\n', { mode: 0o700 });
  const install = await data.install('--yes');
  assert.equal(install.code, 1);
  assert.match(install.stderr, /MCP was not registered. The runtime and record were retained/);
  assert.equal(data.manifest().claudeMcp.registered, false);
  fs.writeFileSync(data.binaryPath, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const first = await data.uninstall('--yes');
  assert.equal(first.code, 1);
  assert.equal(fs.existsSync(data.serverPath), true);
  const expected = ABSENT.stderr.trimEnd();
  fs.writeFileSync(path.join(data.root, 'probe-cwd'), '');
  fs.writeFileSync(data.binaryPath, `#!/bin/sh\n[ "$*" = 'mcp get linmas' ] || exit 98\n[ -f probe-cwd ] || exit 97\nprintf '%s\\n' '${expected}' >&2\nexit 1\n`);
  const retry = await data.uninstall('--yes');
  assert.equal(retry.code, 0, retry.stderr);
  assert.equal(data.manifest().claudeMcp, undefined);
});

test('user absence rejects a listed linmas or nonempty stdout and accepts the approval notice', POSIX, async (t) => {
  let result = { ...ABSENT, stderr: 'No MCP server named "linmas". Configured servers: other, linmas\n' };
  const data = fixture(t, 'global', { runner(action) {
    if (action === 'get') return result;
    assert.equal(action, 'add-json');
    return { status: 0 };
  } });
  assert.equal((await data.install('--yes')).code, 1);
  const record = data.manifest().claudeMcp;
  assert.equal((await data.uninstall('--yes')).code, 1);
  assert.deepEqual(data.manifest().claudeMcp, record);
  assert.equal(fs.existsSync(data.serverPath), true);
  result = { ...ABSENT, stdout: '\n' };
  assert.equal((await data.uninstall('--yes')).code, 1);
  assert.deepEqual(data.manifest().claudeMcp, record);
  result = { ...ABSENT, stderr: 'No MCP server named "linmas". Did you mean "linma"? Run `claude mcp list` to see all.\n'
    + '(.mcp.json servers are awaiting approval — run `claude` in this directory to review them.)\n' };
  const retry = await data.uninstall('--yes');
  assert.equal(retry.code, 0, retry.stderr);
  assert.deepEqual(data.calls, ['add-json', 'get', 'get', 'get']);
  assert.equal(data.manifest().claudeMcp, undefined);
});

test('user absence rejects a suggestion of linmas itself and an unrecognised notice line', POSIX, async (t) => {
  const rejected = [
    'No MCP server named "linmas". Did you mean "linmas"? Run `claude mcp list` to see all.\n',
    'No MCP server named "linmas". Run `claude mcp add` to add one.\nlinmas is configured in another scope.\n'
  ];
  let result;
  const data = fixture(t, 'global', { runner(action) {
    if (action === 'get') return result;
    assert.equal(action, 'add-json');
    return { status: 0 };
  } });
  assert.equal((await data.install('--yes')).code, 1);
  const record = data.manifest().claudeMcp;
  for (const stderr of rejected) {
    result = { ...ABSENT, stderr };
    assert.equal((await data.uninstall('--yes')).code, 1, stderr);
    assert.deepEqual(data.manifest().claudeMcp, record);
    assert.equal(fs.existsSync(data.serverPath), true);
  }
  result = ABSENT;
  assert.equal((await data.uninstall('--yes')).code, 0);
  assert.deepEqual(data.calls, ['add-json', 'get', 'get', 'get']);
});

test('a linmas entry written to another user config during add-json blocks registration', POSIX, async (t) => {
  let data;
  const alternate = () => path.join(data.homedir, '.claude-other.json');
  data = fixture(t, 'global', { runner(action, json) {
    assert.equal(action, 'add-json');
    data.writeConfig({ linmas: JSON.parse(json) });
    fs.writeFileSync(alternate(), JSON.stringify({ mcpServers: { linmas: JSON.parse(json) } }));
    return { status: 0 };
  } });
  const install = await data.install('--yes');
  assert.equal(install.code, 1);
  assert.ok(install.stderr.includes(alternate()));
  assert.match(install.stderr, /still has a linmas entry. The runtime and record were retained/);
  assert.doesNotMatch(install.stdout, /MCP registered/);
  assert.equal(data.manifest().claudeMcp.registered, false);
  assert.equal(fs.existsSync(data.serverPath), true);
});

test('a conflicting user config on a first install reports that nothing was created', POSIX, async (t) => {
  const data = fixture(t, 'global');
  const alternate = path.join(data.homedir, '.config.json');
  fs.writeFileSync(alternate, JSON.stringify({ mcpServers: { linmas: { command: 'other' } } }));
  const install = await data.install('--yes');
  assert.equal(install.code, 1);
  assert.ok(install.stderr.includes(alternate));
  assert.match(install.stderr, /No MCP runtime or record was created/);
  assert.doesNotMatch(install.stderr, /were retained/);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.equal(fs.existsSync(data.runtime), false);
  assert.deepEqual(data.calls, []);
});

test('retries legacy global cleanup with the printed scoped command', POSIX, async (t) => {
  let data;
  let present = true;
  data = fixture(t, 'global', { runner(action) {
    if (action === 'get') return present ? { status: 0, stdout: 'linmas:', stderr: '' } : ABSENT;
    assert.equal(action, 'add-json');
    return { status: 0 };
  } });
  fs.mkdirSync(path.join(data.homedir, '.claude', 'skills'), { recursive: true });
  assert.equal((await data.cli(['install', SKILL], ['yes', 'yes'])).code, 1);
  const failed = await data.cli(['uninstall', SKILL], ['yes']);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /linmas uninstall --skill .* --agent claude --scope global --yes/);
  present = false;
  const retry = await data.cli(['uninstall', '--skill', SKILL, '--agent', 'claude', '--scope', 'global', '--yes']);
  assert.equal(retry.code, 0, retry.stderr);
  assert.equal(data.manifest().claudeMcp, undefined);
});

test('legacy cleanup prints a scoped retry when an alternate config still has linmas', POSIX, async (t) => {
  const data = fixture(t, 'global');
  fs.mkdirSync(path.join(data.homedir, '.claude', 'skills'), { recursive: true });
  assert.equal((await data.cli(['install', SKILL], ['yes', 'yes'])).code, 0);
  const alternate = path.join(data.homedir, '.config.json');
  fs.renameSync(data.configPath, alternate);
  const failed = await data.cli(['uninstall', SKILL], ['yes']);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /still has a linmas entry/);
  assert.match(failed.stderr, /linmas uninstall --skill .* --agent claude --scope global --yes/);
  assert.deepEqual(data.calls, ['add-json']);
  assert.equal(fs.existsSync(data.serverPath), true);
  fs.unlinkSync(alternate);
  const retry = await data.cli(['uninstall', '--skill', SKILL, '--agent', 'claude', '--scope', 'global', '--yes']);
  assert.equal(retry.code, 0, retry.stderr);
});

test('retains the uninstall record during filesystem cleanup and retries leftovers', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const record = data.manifest().claudeMcp;
  const rmdir = fs.rmdirSync;
  const injected = t.mock.method(fs, 'rmdirSync', (location) => {
    if (path.basename(location).startsWith('.linmas-mcp-cleanup-')) {
      assert.deepEqual(data.manifest().claudeMcp, record);
      throw new Error('injected incomplete cleanup');
    }
    return rmdir(location);
  });
  const uninstall = () => data.cli(['uninstall', '--skill', SKILL, '--agent', 'claude', '--project', data.root, '--yes']);
  const failed = await uninstall();
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /injected incomplete cleanup/);
  assert.deepEqual(data.manifest().claudeMcp, record);
  assert.deepEqual(data.readConfig().mcpServers, {});
  injected.mock.restore();
  assert.equal((await uninstall()).code, 0);
  assert.deepEqual(data.calls, ['add-json', 'remove']);
  assert.equal(data.manifest().claudeMcp, undefined);
});

test('rechecks storage identity after moving it aside for rmdir', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const name = data.manifest().claudeMcp.runtime.storage;
  const storage = path.join(path.dirname(data.runtime), name);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(from) === name && path.basename(to).startsWith('.linmas-mcp-cleanup-')) {
      rename(from, storage + '.original');
      fs.mkdirSync(from, { mode: 0o700 });
    }
    return rename(from, to);
  });
  const result = await data.uninstall('--yes');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /storage changed during cleanup/);
  assert.deepEqual(fs.readdirSync(storage), []);
  assert.ok(data.manifest().claudeMcp);
});

test('a moved project recovers after backing up MCP paths and removing its old entry', POSIX, async (t) => {
  let data;
  data = fixture(t, 'project', { runner(action, json) {
    if (action === 'get') return { status: 0, stdout: 'linmas: (user scope)', stderr: '' };
    assert.equal(action, 'add-json');
    data.writeConfig({ linmas: JSON.parse(json) });
    return { status: 0 };
  } });
  await data.install('--yes');
  const manifest = data.manifest();
  const original = path.join(data.base, 'original-checkout');
  fs.mkdirSync(original);
  const recordedConfig = path.join(original, '.mcp.json');
  const record = manifest.claudeMcp;
  record.configPath = recordedConfig;
  record.server.args[0] = path.join(original, '.agents', 'linmas-mcp', 'mcp', 'server.mjs');
  fs.writeFileSync(data.manifestPath, JSON.stringify(manifest));
  data.writeConfig({ linmas: record.server });
  fs.copyFileSync(data.configPath, recordedConfig);
  const doctor = await data.doctor();
  assert.match(doctor.stdout, /configuration or runtime path changed/);
  const install = await data.install('--yes');
  assert.equal(install.code, 1);
  assert.match(install.stderr, /configuration or runtime path changed.*keeping the skills.*mcp remove --scope project linmas/);
  assert.ok(install.stderr.includes(recordedConfig));
  assert.doesNotMatch(install.stderr, /uninstall --all/);
  fs.renameSync(data.runtime, path.join(data.base, 'saved-link'));
  fs.renameSync(path.join(path.dirname(data.runtime), record.runtime.storage), path.join(data.base, 'saved-storage'));
  data.writeConfig({});
  const recovered = await data.install('--yes');
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.deepEqual(data.calls, ['add-json', 'add-json']);
  assert.deepEqual(data.manifest().skills, manifest.skills);
  assert.equal(data.readConfig().mcpServers.linmas.args[0], data.serverPath);
  assert.deepEqual(JSON.parse(fs.readFileSync(recordedConfig, 'utf8')).mcpServers.linmas, record.server);
});

test('a changed global config must stop referring to the shared runtime before reinstall', POSIX, async (t) => {
  let data;
  const checkedConfigDirs = [];
  data = fixture(t, 'global', { runner(action, json, options) {
    if (action === 'get') {
      checkedConfigDirs.push(options.env.CLAUDE_CONFIG_DIR);
      return ABSENT;
    }
    assert.equal(action, 'add-json');
    data.writeConfig({ linmas: JSON.parse(json) });
    return { status: 0 };
  } });
  await data.install('--yes');
  const manifest = data.manifest();
  const original = path.join(data.base, 'original-config');
  fs.mkdirSync(original);
  manifest.claudeMcp.configPath = path.join(original, '.claude.json');
  fs.copyFileSync(data.configPath, manifest.claudeMcp.configPath);
  fs.writeFileSync(data.manifestPath, JSON.stringify(manifest));
  fs.renameSync(data.runtime, path.join(data.base, 'saved-link'));
  fs.renameSync(path.join(path.dirname(data.runtime), manifest.claudeMcp.runtime.storage), path.join(data.base, 'saved-storage'));
  data.writeConfig({});
  const failed = await data.install('--yes');
  assert.equal(failed.code, 1);
  assert.ok(failed.stderr.includes(`CLAUDE_CONFIG_DIR='${original}'`));
  assert.deepEqual(data.manifest().claudeMcp, manifest.claudeMcp);
  fs.writeFileSync(manifest.claudeMcp.configPath, '{}');
  const recovered = await data.install('--yes');
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.deepEqual(checkedConfigDirs, [undefined, undefined, original]);
  assert.deepEqual(data.manifest().skills, manifest.skills);
  assert.equal(data.manifest().claudeMcp.configPath, data.configPath);
});

test('doctor and install guide recovery from an abandoned lock and first publication', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--no-mcp', '--yes');
  const managed = path.dirname(data.runtime);
  const storage = path.join(managed, '.linmas-mcp-crash0');
  const lock = path.join(managed, '.linmas-install.lock');
  fs.mkdirSync(storage);
  fs.symlinkSync('.linmas-mcp-crash0/runtime', data.runtime);
  fs.writeFileSync(lock, '999999999\n', { mode: 0o600 });
  const doctor = await data.doctor();
  assert.ok(doctor.stdout.includes(lock));
  assert.ok(doctor.stdout.includes(storage));
  assert.match(doctor.stdout, /no registration recorded.*keeping the skills/);
  assert.equal((await data.install('--dry-run')).code, 0);
  assert.equal((await data.uninstall('--dry-run')).code, 0);
  assert.equal(fs.readFileSync(lock, 'utf8'), '999999999\n');
  const locked = await data.install('--yes');
  assert.equal(locked.code, 1);
  assert.ok(locked.stderr.includes(lock));
  const lockedUninstall = await data.uninstall('--yes');
  assert.equal(lockedUninstall.code, 1);
  assert.ok(lockedUninstall.stderr.includes(lock));
  fs.renameSync(lock, path.join(data.base, 'saved-lock'));
  const destination = await data.install('--yes');
  assert.equal(destination.code, 1);
  assert.match(destination.stderr, /destination already exists.*backup location/);
  fs.renameSync(data.runtime, path.join(data.base, 'saved-link'));
  fs.renameSync(storage, path.join(data.base, 'saved-storage'));
  assert.equal((await data.install('--yes')).code, 0);
  assert.deepEqual(data.calls, ['add-json']);
});

test('legacy doctor from home skips the project manifest', POSIX, async (t) => {
  const data = fixture(t, 'global');
  await data.install('--yes');
  data.dependencies.cwd = data.homedir;
  const doctor = await data.cli(['doctor']);
  assert.equal(doctor.code, 0, doctor.stderr);
  assert.match(doctor.stdout, /claude MCP \(global\): present, runtime present/);
  assert.doesNotMatch(doctor.stdout, /claude MCP \(project\)/);
});

test('legacy doctor uses the recorded project scope when cwd resolves to home', POSIX, async (t) => {
  const data = fixture(t, 'project', { homeProject: true });
  assert.equal((await data.install('--yes')).code, 0);
  const alias = path.join(data.base, 'alias');
  fs.symlinkSync(data.homedir, alias, 'dir');
  for (const cwd of [data.homedir, alias]) {
    data.dependencies.cwd = cwd;
    const doctor = await data.cli(['doctor']);
    assert.equal(doctor.code, 0, doctor.stderr);
    assert.match(doctor.stdout, /claude MCP \(project\): present, runtime present/);
    assert.doesNotMatch(doctor.stdout, /claude MCP \(global\)/);
  }
});

test('doctor reports a staging scan failure on one line and still reports skills', POSIX, async (t) => {
  const data = fixture(t);
  assert.equal((await data.install('--yes')).code, 0);
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (location, ...args) => {
    if (fs.realpathSync(location) === path.dirname(data.runtime)) throw new Error('injected scan failure\nsecond line');
    return readdir(location, ...args);
  });
  const doctor = await data.doctor();
  assert.equal(doctor.code, 0, doctor.stderr);
  assert.match(doctor.stdout, new RegExp(SKILL));
  assert.equal(doctor.stdout.split('\n').filter((line) => /scan.*injected scan failure.*second line/i.test(line)).length, 1);
});

test('documented source commands preview and install into a separate project', POSIX, async (t) => {
  const data = fixture(t);
  data.dependencies.cwd = path.resolve(import.meta.dirname, '..');
  for (const file of ['README.md', 'USAGE.md', 'PANDUAN-PENGGUNAAN.md']) {
    const doc = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const commands = doc.match(/^node bin\/linmas\.mjs install --skill .* --scope project .* --(?:dry-run|yes)$/gm);
    assert.equal(commands?.length, 2, file);
    for (const [index, command] of commands.entries()) {
      assert.match(command, /--project \/path\/to\/project/, file);
      const result = await data.cli(command.split(' ').slice(2).map((arg) => arg === '/path/to/project' ? data.root : arg));
      assert.equal(result.code, 0, `${file}: ${result.stderr}`);
      assert.match(result.stdout, index === 0 ? /scope project/ : /MCP (?:registered|is already registered)/);
    }
  }
  assert.deepEqual(data.calls, ['add-json']);
});

test('an MCP preview change is nonzero but loss of the last managed skill is a no-op', POSIX, async (t) => {
  const data = fixture(t);
  await data.install('--yes');
  const args = ['install', SKILL, '--agent', 'claude', '--copy', '--project', data.root];
  const changed = await data.cli(args, [() => {
    const manifest = data.manifest();
    manifest.claudeMcp.server.env.LINMAS_MCP_INSTALL_ID = 'c8cc2ec3-ea2a-4a32-bd8a-71b080e8e933';
    fs.writeFileSync(data.manifestPath, JSON.stringify(manifest));
    return 'yes';
  }]);
  assert.equal(changed.code, 1);
  assert.match(changed.stderr, /changed after preview/);
  assert.match(changed.stderr, /Skills are installed/);
  const noSkills = await data.cli(args, [() => {
    const manifest = data.manifest();
    manifest.skills = [];
    fs.writeFileSync(data.manifestPath, JSON.stringify(manifest));
    return 'yes';
  }]);
  assert.equal(noSkills.code, 0);
  assert.match(noSkills.stderr, /no managed Claude skills/);
  assert.deepEqual(data.calls, ['add-json']);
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
