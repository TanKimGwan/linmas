import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { run } from '../bin/linmas.mjs';

const SKILL = 'linmas-secure-code-reviewer';
const POSIX = { skip: process.platform === 'win32' };

function fixture(t, scope = 'project', { customConfig = false, runner } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'linmas-claude-mcp-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const homedir = path.join(base, 'home');
  const cwd = path.join(base, "project's directory");
  const env = customConfig ? { CLAUDE_CONFIG_DIR: path.join(base, 'config') } : {};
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
  const readConfig = () => fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : { mcpServers: {} };
  const writeConfig = (mcpServers) => fs.writeFileSync(configPath, JSON.stringify({ mcpServers }));
  const dependencies = {
    homedir, cwd, env,
    claudeRunner(binary, args, options) {
      assert.equal(binary, 'claude');
      assert.equal(options.shell, false);
      assert.equal(options.cwd, root);
      assert.equal(options.env.HOME, homedir);
      assert.equal(options.env.CLAUDE_CONFIG_DIR, env.CLAUDE_CONFIG_DIR);
      const [mcp, action, flag, selectedScope, name, json] = args;
      assert.deepEqual([mcp, flag, selectedScope, name], ['mcp', '--scope', cliScope, 'linmas']);
      calls.push(action);
      if (runner) return runner(action);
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
  async function cli(args, answers = []) {
    let stdout = '';
    let stderr = '';
    const code = await run(['node', 'linmas', ...args], {
      isInteractive: answers.length > 0,
      readLine: async () => answers.shift() ?? null,
      stdout: { write: (chunk) => { stdout += chunk; } },
      stderr: { write: (chunk) => { stderr += chunk; } }
    }, dependencies);
    assert.equal(code, 0, stderr);
    return { stdout, stderr };
  }
  const scopeArgs = scope === 'project' ? ['--project', cwd] : ['--global'];
  return {
    root, homedir, cli, calls, configPath, runtime, serverPath, readConfig, writeConfig,
    manifest: () => JSON.parse(fs.readFileSync(manifestPath, 'utf8')),
    install: (...args) => cli(['install', SKILL, '--agent', 'claude', '--copy', ...scopeArgs, ...args]),
    uninstall: (...args) => cli(['uninstall', '--all', '--agent', 'claude', ...scopeArgs, ...args]),
    doctor: () => cli(['doctor', ...scopeArgs])
  };
}

for (const scope of ['global', 'project']) {
  test(`registers and uninstalls a managed Claude MCP runtime in ${scope} scope`, POSIX, async (t) => {
    const data = fixture(t, scope, { customConfig: scope === 'global' });
    const { stdout } = await data.install('--yes');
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
    assert.match(stdout, /MCP .*scope .*command node, args.*--stdio[\s\S]+MCP registered/);
    assert.match((await data.doctor()).stdout, /claude MCP: present/);
    await data.install('--yes');
    await data.uninstall('--dry-run');
    assert.deepEqual(data.calls, ['add-json']);
    const other = { type: 'stdio', command: 'other', args: [] };
    data.writeConfig({ ...data.readConfig().mcpServers, other });
    await data.uninstall('--yes');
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

test('missing Claude binary keeps the runtime and shows an exact manual command', POSIX, async (t) => {
  const data = fixture(t, 'project', { runner: () => ({ error: { code: 'ENOENT' } }) });
  const { stderr } = await data.install('--yes');
  assert.match(stderr, /MCP was not registered because the claude binary was not found/);
  assert.match(stderr, /^cd '.*' && claude mcp add-json --scope project linmas /m);
  assert.ok(stderr.includes("'\\''"));
  assert.equal(data.manifest().claudeMcp.registered, false);
  assert.equal(fs.existsSync(data.serverPath), true);
  assert.match((await data.doctor()).stdout, /claude MCP: missing/);
  await data.uninstall('--yes');
  assert.deepEqual(data.calls, ['add-json']);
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
  assert.match((await data.uninstall('--yes')).stderr, /Preserved the foreign linmas entry/);
  assert.deepEqual(data.calls, ['add-json']);
  assert.deepEqual(data.readConfig().mcpServers, { linmas });
  assert.equal(fs.existsSync(data.serverPath), true);
});

test('a failed registration keeps accurate state and retries with the same runtime', POSIX, async (t) => {
  let data;
  data = fixture(t, 'project', { runner() {
    if (data.calls.length === 1) return { status: 1 };
    data.writeConfig({ linmas: data.manifest().claudeMcp.server });
    return { status: 0 };
  } });
  assert.match((await data.install('--yes')).stderr, /MCP was not registered/);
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
  assert.match((await data.uninstall('--yes')).stderr, /MCP is still registered/);
  assert.equal(data.manifest().claudeMcp.registered, true);
  assert.equal(fs.existsSync(data.serverPath), true);
  await data.uninstall('--yes');
  assert.deepEqual(data.calls, ['add-json', 'remove', 'remove']);
  assert.equal(data.manifest().claudeMcp, undefined);
  assert.equal(fs.existsSync(data.runtime), false);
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
