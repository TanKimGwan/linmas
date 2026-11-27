import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { MCP_RUNTIME_DIRECTORY, MCP_RUNTIME_ENTRIES } from '../core/mcp-runtime.mjs';
import { digestDirectory, updateScopedManifest } from '../core/scoped-skills.mjs';
import { openDirectoryNoFollow, openSafeMutationAnchors, removeSafeLeaf } from '../core/uninstall-skills.mjs';

const NAME = 'linmas';

export function claudeMcpTarget({ scope, root, homedir, env }) {
  const runtimeRoot = path.join(root, '.agents', MCP_RUNTIME_DIRECTORY);
  const configPath = scope === 'project' ? path.join(root, '.mcp.json')
    : path.join(env.CLAUDE_CONFIG_DIR || homedir, '.claude.json');
  return {
    scope, root, runtimeRoot, configPath, env, homedir,
    cliScope: scope === 'project' ? 'project' : 'user',
    server: { type: 'stdio', command: 'node', args: [path.join(runtimeRoot, 'mcp', 'server.mjs'), '--stdio'] }
  };
}

function readEntry(configPath) {
  let fd;
  try {
    const stat = fs.lstatSync(configPath, { bigint: true });
    if (!stat.isFile()) throw new Error();
    fd = fs.openSync(configPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || stat.dev !== opened.dev || stat.ino !== opened.ino) throw new Error();
    const config = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error();
    const servers = config.mcpServers;
    if (servers === undefined) return { exists: false };
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error();
    return { exists: Object.hasOwn(servers, NAME), server: servers[NAME] };
  } catch (error) {
    if (error.code === 'ENOENT' && fd === undefined) return { exists: false };
    throw new Error('Claude MCP configuration could not be read safely.');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function belongsToTarget(record, target) {
  return record.configPath === target.configPath && record.server.args[0] === target.server.args[0];
}

function copyRuntimeEntry(source, destination) {
  const stat = fs.lstatSync(source);
  if (stat.isDirectory()) {
    const input = openDirectoryNoFollow(source);
    try {
      fs.mkdirSync(destination, { mode: 0o700 });
      const output = openDirectoryNoFollow(destination);
      try {
        for (const name of fs.readdirSync(input.path)) {
          copyRuntimeEntry(path.join(input.path, name), path.join(output.path, name));
        }
      } finally { fs.closeSync(output.fd); }
    } finally { fs.closeSync(input.fd); }
    return;
  }
  if (!stat.isFile()) throw new Error('MCP runtime source contains an unsafe entry.');
  const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('MCP runtime source contains an unsafe entry.');
    fs.writeFileSync(destination, fs.readFileSync(fd), { flag: 'wx', mode: stat.mode & 0o777 });
  } finally { fs.closeSync(fd); }
}

export function claudeMcpStatus(target, record) {
  if (!record) return 'no registration recorded';
  if (!belongsToTarget(record, target)) return 'configuration or runtime path changed';
  try {
    const entry = readEntry(target.configPath);
    if (isDeepStrictEqual(entry.server, record.server)) return 'present';
    return entry.exists ? 'name occupied by a different entry' : 'missing';
  } catch {
    return 'could not verify configuration';
  }
}

function copyRuntime(sourceRoot, target, anchor, saveRecord) {
  const managedRoot = path.dirname(target.runtimeRoot);
  const destination = path.join(anchor.parentPath, MCP_RUNTIME_DIRECTORY);
  anchor.assertCurrent();
  fs.mkdirSync(destination, { mode: 0o700 });
  const identity = fs.lstatSync(destination, { bigint: true });
  if (!identity.isDirectory()) throw new Error('MCP runtime changed during creation.');
  try {
    const runtimeAnchor = openSafeMutationAnchors(managedRoot, target.runtimeRoot);
    try {
      if (runtimeAnchor.parentIdentity.dev !== identity.dev || runtimeAnchor.parentIdentity.ino !== identity.ino) throw new Error('MCP runtime changed during creation.');
      for (const entry of MCP_RUNTIME_ENTRIES) {
        runtimeAnchor.assertCurrent();
        copyRuntimeEntry(path.join(sourceRoot, entry), path.join(runtimeAnchor.parentPath, entry));
      }
      const runtime = {
        path: MCP_RUNTIME_DIRECTORY, sha256: digestDirectory(runtimeAnchor.parentPath),
        device: String(identity.dev), inode: String(identity.ino)
      };
      runtimeAnchor.assertCurrent();
      saveRecord(runtime);
    } finally { runtimeAnchor.close(); }
  } catch (error) {
    try { removeSafeLeaf(managedRoot, target.runtimeRoot, identity); }
    catch { throw new Error(`MCP runtime setup failed. Inspect the retained directory at ${target.runtimeRoot}.`); }
    throw error;
  }
}

function managedRuntime(target, record, anchor) {
  const location = path.join(anchor.parentPath, MCP_RUNTIME_DIRECTORY);
  let stat;
  try { stat = fs.lstatSync(location, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isDirectory() || String(stat.dev) !== record.runtime.device || String(stat.ino) !== record.runtime.inode) {
    throw new Error('MCP runtime was replaced. Preserved the directory and its manifest record.');
  }
  const runtimeAnchor = openSafeMutationAnchors(path.dirname(target.runtimeRoot), target.runtimeRoot);
  try {
    if (stat.dev !== runtimeAnchor.parentIdentity.dev || stat.ino !== runtimeAnchor.parentIdentity.ino
      || digestDirectory(runtimeAnchor.parentPath) !== record.runtime.sha256) {
      throw new Error('MCP runtime was modified. Preserved the directory and its manifest record.');
    }
    runtimeAnchor.assertCurrent();
  } finally { runtimeAnchor.close(); }
  return stat;
}

function invoke(target, args, runner = spawnSync) {
  return runner('claude', ['mcp', ...args], {
    cwd: target.root,
    env: { ...target.env, HOME: target.homedir, PATH: target.env.PATH ?? '', PWD: target.root },
    shell: false, stdio: 'ignore', timeout: 10000, killSignal: 'SIGKILL'
  });
}

function addArguments(target, server) {
  return ['add-json', '--scope', target.cliScope, NAME, JSON.stringify(server)];
}

export function manualClaudeMcpCommand(target, quote) {
  const config = target.env.CLAUDE_CONFIG_DIR ? `CLAUDE_CONFIG_DIR=${quote(target.env.CLAUDE_CONFIG_DIR)} ` : '';
  const command = `${config}claude mcp add-json --scope ${target.cliScope} ${NAME} ${quote(JSON.stringify(target.server))}`;
  return target.scope === 'project' ? `cd ${quote(target.root)} && ${command}` : command;
}

export function installClaudeMcp(target, sourceRoot, runner, hasClaudeSkills) {
  return updateScopedManifest(target.root, target.scope, (manifest, save, anchor) => {
    if (!hasClaudeSkills(manifest)) return 'no-skills';
    let record = manifest.claudeMcp;
    if (record && !belongsToTarget(record, target)) return 'configuration-mismatch';
    const before = readEntry(target.configPath);
    if (before.exists && !isDeepStrictEqual(before.server, record?.server)) return record ? 'foreign-runtime-retained' : 'foreign';
    // ponytail: reuse the installed runtime on retry. Add atomic refresh if in-place upgrades are needed.
    if (!record) {
      const server = { ...target.server, env: { LINMAS_MCP_INSTALL_ID: randomUUID() } };
      copyRuntime(sourceRoot, target, anchor, (runtime) => {
        record = { scope: target.cliScope, configPath: target.configPath, server, runtime, registered: false };
        save({ ...manifest, claudeMcp: record });
      });
    } else if (!managedRuntime(target, record, anchor)) {
      throw new Error('Managed MCP runtime is missing. Run uninstall before reinstalling it.');
    }
    if (!before.exists) {
      if (record.registered) {
        record = { ...record, registered: false };
        save({ ...manifest, claudeMcp: record });
      }
      anchor.assertCurrent();
      const result = invoke(target, addArguments(target, record.server), runner);
      const after = readEntry(target.configPath);
      if (!isDeepStrictEqual(after.server, record.server)) {
        if (after.exists) return 'foreign-runtime-retained';
        return result.error?.code === 'ENOENT' ? 'missing-cli' : 'registration-failed';
      }
    }
    if (!record.registered) save({ ...manifest, claudeMcp: { ...record, registered: true } });
    return before.exists ? 'already-registered' : 'registered';
  });
}

export function uninstallClaudeMcp(target, expected, runner, hasClaudeSkills) {
  return updateScopedManifest(target.root, target.scope, (manifest, save, anchor) => {
    const record = manifest.claudeMcp;
    if (!record || hasClaudeSkills(manifest)) return 'unchanged';
    if (!isDeepStrictEqual(record, expected) || !belongsToTarget(record, target)) return 'configuration-mismatch';
    const current = readEntry(target.configPath);
    if (current.exists) {
      // ponytail: Claude CLI removes by name. Use conditional removal if Claude exposes it.
      if (!isDeepStrictEqual(current.server, record.server)) return 'foreign';
      invoke(target, ['remove', '--scope', target.cliScope, NAME], runner);
      const after = readEntry(target.configPath);
      if (after.exists) return isDeepStrictEqual(after.server, record.server) ? 'removal-failed' : 'foreign';
    }
    if (record.registered) save({ ...manifest, claudeMcp: { ...record, registered: false } });
    const identity = managedRuntime(target, record, anchor);
    if (identity) removeSafeLeaf(path.dirname(target.runtimeRoot), target.runtimeRoot, identity);
    const next = { ...manifest };
    delete next.claudeMcp;
    save(next);
    return 'removed';
  });
}
