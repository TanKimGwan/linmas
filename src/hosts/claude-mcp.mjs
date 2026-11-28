import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { resolveThroughSymlinks } from '../core/fs-utils.mjs';
import { MCP_RUNTIME_DIRECTORY, MCP_RUNTIME_ENTRIES } from '../core/mcp-runtime.mjs';
import { digestDirectory, updateScopedManifest } from '../core/scoped-skills.mjs';
import { openDirectoryNoFollow, openSafeMutationAnchors, removeSafeLeaf } from '../core/uninstall-skills.mjs';
import { loadLinmasVersion } from '../core/version.mjs';

const NAME = 'linmas';
const USER_CONFIG_UNVERIFIED = 'could not verify which configuration Claude Code uses';

export function claudeMcpTarget({ scope, root, homedir, env }) {
  const runtimeRoot = path.join(root, '.agents', MCP_RUNTIME_DIRECTORY);
  const configPath = scope === 'project' ? path.join(root, '.mcp.json')
    : path.join(env.CLAUDE_CONFIG_DIR || homedir, '.claude.json');
  return {
    scope, root, runtimeRoot, configPath, env, homedir,
    cliScope: scope === 'project' ? 'project' : 'user',
    serverPath: path.join(runtimeRoot, 'mcp', 'server.mjs')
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
    throw new Error(`Claude MCP configuration could not be read safely at ${configPath}.`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function belongsToTarget(record, target) {
  return record.configPath === target.configPath && record.server.args[0] === target.serverPath;
}

function serverFor(target, installId) {
  return { type: 'stdio', command: 'node', args: [target.serverPath, '--stdio'], env: { LINMAS_MCP_INSTALL_ID: installId } };
}

export function serializeClaudeMcpServer(server) {
  // Keep the exact CLI argument safe to render in a terminal, including paths containing Unicode controls.
  return JSON.stringify(server).replace(/[\u007f-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function packagedRuntime(sourceRoot) {
  return {
    version: loadLinmasVersion(path.join(sourceRoot, 'package.json')),
    sourceSha256: digestDirectory(sourceRoot, MCP_RUNTIME_ENTRIES)
  };
}

function isStale(runtime, source) {
  return runtime.version !== source.version || runtime.sourceSha256 !== source.sourceSha256;
}

export function planClaudeMcpInstall(target, sourceRoot, record) {
  const source = packagedRuntime(sourceRoot);
  return {
    source,
    server: serverFor(target, record?.server.env.LINMAS_MCP_INSTALL_ID ?? randomUUID()),
    refresh: Boolean(record && belongsToTarget(record, target) && isStale(record.runtime, source))
  };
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
    const output = fs.openSync(destination, 'wx', 0o600);
    try {
      fs.writeFileSync(output, fs.readFileSync(fd));
      fs.fchmodSync(output, 0o600 | (stat.mode & 0o111));
    } finally { fs.closeSync(output); }
  } finally { fs.closeSync(fd); }
}

export function claudeMcpStatus(target, record, sourceRoot, runner) {
  if (!record) return lstatMaybe(target.runtimeRoot)
    ? `no registration recorded. ${claudeMcpRecovery(target)}` : 'no registration recorded';
  if (!belongsToTarget(record, target)) return `configuration or runtime path changed. ${claudeMcpRecovery(target, record)}`;
  let configuration;
  try {
    const entry = readEntry(target.configPath);
    configuration = isDeepStrictEqual(entry.server, record.server) ? 'present'
      : entry.exists ? 'name occupied by a different entry'
      : record.verificationPending ? 'could not verify configuration' : 'missing';
  } catch {
    configuration = 'could not verify configuration';
  }
  let hasAlternate;
  try { hasAlternate = checkAlternateUserConfigs(target, null); }
  catch (error) { configuration = `unverified (${error.message})`; }
  let runtime;
  let runtimeUsable = false;
  try {
    const managedRoot = path.dirname(target.runtimeRoot);
    const anchor = openSafeMutationAnchors(managedRoot, managedRoot);
    try {
      const descriptor = activeRuntime(record, anchor);
      const installed = managedRuntime(target, descriptor, anchor);
      runtimeUsable = Boolean(installed?.published && installed.identity);
      if (!runtimeUsable) runtime = 'missing';
      else runtime = isStale(descriptor, packagedRuntime(sourceRoot)) ? 'stale' : 'present';
      if (record.nextRuntime) runtime += ' (refresh interrupted; rerun linmas install)';
    } finally { anchor.close(); }
  } catch (error) {
    runtime = error.runtimeState ?? 'could not verify';
  }
  // Claude's get can start the stdio server, so check the runtime before probing.
  if (hasAlternate && configuration === 'present'
    && !(runtimeUsable && confirmsUserRegistration(target, findClaude(target), runner))) {
    configuration = `unverified (${USER_CONFIG_UNVERIFIED})`;
  }
  return `${configuration}, runtime ${runtime}`;
}

export function claudeMcpLeftovers(target, record) {
  const managedRoot = path.dirname(target.runtimeRoot);
  if (!lstatMaybe(managedRoot)) return [];
  const anchor = openSafeMutationAnchors(managedRoot, managedRoot);
  try {
    anchor.assertCurrent();
    return fs.readdirSync(anchor.parentPath).sort().flatMap((name) => {
      const location = path.join(managedRoot, name);
      if (name === '.linmas-install.lock') {
        return [`Scope lock at ${location}. If no Linmas installer or uninstaller is running in this scope, move the lock aside before retrying.`];
      }
      if (!name.startsWith('.linmas-mcp-') || [record?.runtime.storage, record?.nextRuntime?.storage].includes(name)) return [];
      return [`Unreferenced MCP staging path: ${location}. Verify it is unused, then move it to a backup location.`];
    });
  } finally { anchor.close(); }
}

function lstatMaybe(location) {
  try { return fs.lstatSync(location, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function sameNode(left, right) {
  return left && right && left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function storagePaths(target, record) {
  return [record?.runtime.storage, record?.nextRuntime?.storage].filter(Boolean)
    .map((name) => path.join(path.dirname(target.runtimeRoot), name));
}

function originalConfigTarget(target, record) {
  if (target.scope !== 'global' || target.serverPath !== record.server.args[0] || target.configPath === record.configPath
    || path.basename(record.configPath) !== '.claude.json') return null;
  const env = { ...target.env, CLAUDE_CONFIG_DIR: path.dirname(record.configPath) };
  return { ...target, configPath: record.configPath, env };
}

function claudeMcpRecovery(target, record) {
  const locations = [target.runtimeRoot, ...storagePaths(target, record)].map(shellQuote).join(', ');
  const original = record && originalConfigTarget(target, record);
  const remove = `/absolute/path/to/claude mcp remove --scope ${target.cliScope} ${NAME}`;
  const command = claudeMcpDiagnosticCommand(target) ?? `cd ${shellQuote(target.root)} && ${remove}`;
  const originalCommand = original && (claudeMcpDiagnosticCommand(original)
    ?? `CLAUDE_CONFIG_DIR=${shellQuote(original.env.CLAUDE_CONFIG_DIR)} ${remove}`);
  const mismatch = record && !belongsToTarget(record, target)
    ? ` Recorded configuration: ${record.configPath}. Recorded server: ${record.server.args[0]}.` : '';
  return `To recover MCP while keeping the skills, move ${locations} to a backup location if present. If the linmas entry is yours, run ${command} to remove it.${original ? ` Use ${originalCommand} for the recorded configuration.` : ''}${mismatch} Then rerun your original linmas install with the same scope.`;
}

function runtimeError(target, state, record) {
  const error = new Error(`MCP runtime was ${state}. ${claudeMcpRecovery(target, record)}`);
  error.runtimeState = state;
  return error;
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function storageLink(storage) {
  return path.join(storage, 'runtime');
}

function matchesLink(location, link, runtime) {
  return link?.isSymbolicLink() && String(link.ino) === runtime.linkInode
    && String(link.birthtimeNs) === runtime.linkBirthtimeNs && fs.readlinkSync(location) === storageLink(runtime.storage);
}

function activeRuntime(record, anchor) {
  const location = path.join(anchor.parentPath, MCP_RUNTIME_DIRECTORY);
  return record.nextRuntime && matchesLink(location, lstatMaybe(location), record.nextRuntime) ? record.nextRuntime : record.runtime;
}

function managedRuntime(target, runtime, anchor, { backingOnly = false } = {}) {
  const location = path.join(anchor.parentPath, MCP_RUNTIME_DIRECTORY);
  anchor.assertCurrent();
  const published = backingOnly ? null : lstatMaybe(location);
  if (!published && !runtime.storage) return null;
  const fail = (state) => {
    const error = new Error(`MCP runtime was ${state}.`);
    error.runtimeState = state;
    return error;
  };
  let storage;
  let directory = location;
  try {
    if (runtime.storage) {
      const storagePath = path.join(anchor.parentPath, runtime.storage);
      storage = lstatMaybe(storagePath);
      if ((published && !matchesLink(location, published, runtime))
        || (storage && (!storage.isDirectory() || String(storage.dev) !== runtime.storageDevice
          || String(storage.ino) !== runtime.storageInode || String(storage.birthtimeNs) !== runtime.storageBirthtimeNs))) throw fail('replaced');
      if (!storage) return published ? { published } : null;
      if (fs.readdirSync(storagePath).some((name) => name !== 'runtime')) throw fail('modified');
      directory = path.join(storagePath, 'runtime');
    }
    const identity = lstatMaybe(directory);
    if (!identity && runtime.storage) return { published, storage };
    if (!identity?.isDirectory() || String(identity.dev) !== runtime.device || String(identity.ino) !== runtime.inode
      || (runtime.storage && String(identity.birthtimeNs) !== runtime.birthtimeNs)) throw fail('replaced');
    const input = openDirectoryNoFollow(directory);
    try {
      if (!sameNode(identity, input.identity)) throw fail('replaced');
      let digest;
      try { digest = digestDirectory(input.path); } catch { throw fail('modified'); }
      if (digest !== runtime.sha256) throw fail('modified');
    } finally { fs.closeSync(input.fd); }
    anchor.assertCurrent();
    const current = backingOnly ? null : lstatMaybe(location);
    if (((published || current) && !sameNode(published, current)) || !sameNode(identity, lstatMaybe(directory))
      || (storage && !sameNode(storage, lstatMaybe(path.join(anchor.parentPath, runtime.storage))))) throw fail('replaced');
    return { published, storage, identity };
  } catch (error) {
    if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code)) throw fail('replaced');
    throw error;
  }
}

function removeStorage(managedRoot, storagePath, expected, runtimeIdentity) {
  const anchor = openSafeMutationAnchors(managedRoot, storagePath);
  try {
    if (!sameNode(expected, anchor.parentIdentity)) throw new Error(`MCP runtime storage changed: ${storagePath}`);
    if (runtimeIdentity) removeSafeLeaf(managedRoot, path.join(storagePath, 'runtime'), runtimeIdentity);
    anchor.assertCurrent();
    const location = path.join(anchor.rootPath, path.basename(storagePath));
    const name = `.linmas-mcp-cleanup-${randomUUID()}`;
    const quarantine = path.join(anchor.rootPath, name);
    if (!sameNode(expected, lstatMaybe(location)) || lstatMaybe(quarantine)) {
      throw new Error(`MCP runtime storage changed: ${storagePath}`);
    }
    fs.renameSync(location, quarantine);
    try {
      if (!sameNode(expected, lstatMaybe(quarantine))) throw new Error('MCP runtime storage changed during cleanup.');
      fs.rmdirSync(quarantine);
    } catch (error) {
      try {
        if (lstatMaybe(quarantine) && !lstatMaybe(location)) fs.renameSync(quarantine, location);
      } catch {
        throw new Error(`MCP cleanup retained data at ${path.join(managedRoot, name)}.`, { cause: error });
      }
      throw error;
    }
  } finally { anchor.close(); }
}

function removeOldStorage(target, runtime, old, warn) {
  const managedRoot = path.dirname(target.runtimeRoot);
  const location = path.join(managedRoot, runtime.storage);
  try {
    if (old?.storage) removeStorage(managedRoot, location, old.storage, old.identity);
  } catch (error) { warn(location, error.message); }
}

function reconcileRuntime(target, record, anchor, saveRecord, warn) {
  if (!record.nextRuntime) return;
  const { nextRuntime, ...previous } = record;
  const runtime = activeRuntime(record, anchor);
  const active = managedRuntime(target, runtime, anchor);
  if (!active?.published || !active.identity) return;
  saveRecord({ ...previous, runtime });
  if (runtime === nextRuntime) {
    try {
      const old = managedRuntime(target, previous.runtime, anchor, { backingOnly: true });
      removeOldStorage(target, previous.runtime, old, warn);
    } catch (error) { warn(storagePaths(target, previous)[0], error.message); }
  } else {
    warn(storagePaths(target, { runtime: nextRuntime })[0], 'Interrupted refresh staging. Verify it is unused before moving it to a backup location.');
  }
}

function copyRuntime(sourceRoot, target, anchor, source, previous, saveRecord, warn) {
  const managedRoot = path.dirname(target.runtimeRoot);
  const destination = path.join(anchor.parentPath, MCP_RUNTIME_DIRECTORY);
  anchor.assertCurrent();
  if (!previous && lstatMaybe(destination)) {
    throw new Error(`MCP runtime destination already exists: ${target.runtimeRoot}. ${claudeMcpRecovery(target)}`);
  }
  const siblings = new Set(fs.readdirSync(anchor.parentPath));
  const staging = fs.mkdtempSync(path.join(anchor.parentPath, '.linmas-mcp-'));
  const storage = path.basename(staging);
  const storagePath = path.join(managedRoot, storage);
  let stage;
  let published;
  let saved = false;
  try {
    // ponytail: Bind staging identity at the first descriptor open after creation. Use an atomic create-and-open if Node exposes one.
    const created = lstatMaybe(staging);
    stage = openDirectoryNoFollow(staging);
    const identity = stage.identity;
    if (!sameNode(created, identity) || (identity.mode & 0o777n) !== 0o700n
      || identity.uid !== BigInt(process.getuid()) || fs.readdirSync(stage.path).length
      || fs.readdirSync(anchor.parentPath).some((name) => name !== storage && !siblings.has(name))) {
      throw new Error('MCP runtime staging directory could not be authenticated.');
    }
    const stagedRuntime = path.join(stage.path, 'runtime');
    fs.mkdirSync(stagedRuntime, { mode: 0o700 });
    const output = openDirectoryNoFollow(stagedRuntime);
    try {
      if (fs.readdirSync(output.path).length) throw new Error('MCP runtime staging contents could not be authenticated.');
      for (const entry of MCP_RUNTIME_ENTRIES) copyRuntimeEntry(path.join(sourceRoot, entry), path.join(output.path, entry));
      const sha256 = digestDirectory(output.path);
      if (sha256 !== source.sourceSha256 || loadLinmasVersion(path.join(output.path, 'package.json')) !== source.version) {
        throw new Error('Packaged MCP runtime changed after preview. Rerun linmas install.');
      }
      const stagedLink = path.join(stage.path, 'publish');
      fs.symlinkSync(storageLink(storage), stagedLink, 'dir');
      const link = lstatMaybe(stagedLink);
      const runtime = {
        path: MCP_RUNTIME_DIRECTORY, sha256, ...source,
        device: String(output.identity.dev), inode: String(output.identity.ino), birthtimeNs: String(output.identity.birthtimeNs),
        storage, storageDevice: String(identity.dev), storageInode: String(identity.ino), storageBirthtimeNs: String(identity.birthtimeNs),
        linkInode: String(link.ino), linkBirthtimeNs: String(link.birthtimeNs)
      };
      const old = previous && checkRuntime(target, previous, () => managedRuntime(target, previous.runtime, anchor));
      if (previous && (!old?.published || !old.identity)) throw runtimeError(target, 'missing', previous);
      // Persist both link identities before switching so a subsequent run can resolve either state.
      const refresh = previous && { ...previous, nextRuntime: runtime };
      if (refresh) saveRecord(refresh);
      anchor.assertCurrent();
      if (!sameNode(identity, lstatMaybe(staging)) || !sameNode(output.identity, lstatMaybe(stagedRuntime))
        || !matchesLink(stagedLink, lstatMaybe(stagedLink), runtime)) {
        throw new Error('MCP runtime staging directory changed.');
      }
      if (old) {
        if (!sameNode(old.published, lstatMaybe(destination))) throw runtimeError(target, 'replaced', refresh);
        fs.renameSync(stagedLink, destination);
      } else {
        // link creates the destination exclusively while retaining the verified symlink inode.
        try { fs.linkSync(stagedLink, destination); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          throw new Error(`MCP runtime destination already exists: ${target.runtimeRoot}. ${claudeMcpRecovery(target)}`, { cause: error });
        }
        published = link;
        fs.unlinkSync(stagedLink);
      }
      if (!matchesLink(destination, lstatMaybe(destination), runtime) || !managedRuntime(target, runtime, anchor)?.identity) {
        throw new Error('MCP runtime disappeared during publication.');
      }
      saveRecord(previous ? { ...previous, runtime } : {
        scope: target.cliScope, configPath: target.configPath, runtime
      });
      saved = true;
      if (old) removeOldStorage(target, previous.runtime, old, warn);
    } finally { fs.closeSync(output.fd); }
  } catch (error) {
    if (!saved && published) {
      try { removeSafeLeaf(managedRoot, target.runtimeRoot, published); }
      catch { throw new Error(`MCP runtime setup retained ${target.runtimeRoot} and ${storagePath}. ${claudeMcpRecovery(target)}`, { cause: error }); }
    }
    throw new Error(`MCP runtime setup retained staging at ${storagePath}. ${error.message} Inspect it with linmas doctor before retrying.`, { cause: error });
  } finally { if (stage) fs.closeSync(stage.fd); }
}

function findClaude(target) {
  const dirs = (target.env.PATH ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir));
  for (const dir of dirs) {
    const binary = path.join(dir, 'claude');
    try {
      if (!fs.statSync(binary).isFile()) continue;
      fs.accessSync(binary, fs.constants.X_OK);
      return { binary, searchPath: dirs.join(path.delimiter) };
    } catch { /* try the next absolute PATH directory */ }
  }
  return null;
}

function invoke(target, cli, args, runner = spawnSync, capture = false) {
  return runner(cli.binary, args, {
    cwd: target.root,
    env: { ...target.env, HOME: target.homedir, PATH: cli.searchPath, PWD: target.root },
    shell: false, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'ignore',
    encoding: 'utf8', maxBuffer: 64 * 1024, timeout: 10000, killSignal: 'SIGKILL'
  });
}

function failedToStart(result) {
  return result.status == null && !result.signal && ['ENOENT', 'ENOEXEC', 'EACCES'].includes(result.error?.code);
}

function reportsLauncherExit(result) {
  return !result.error && !result.signal && [126, 127].includes(result.status);
}

function confirmsUserRegistration(target, cli, runner) {
  if (!cli) return false;
  try {
    const result = invoke(target, cli, ['mcp', 'get', NAME], runner, true);
    if (result.status !== 0 || result.error || result.signal) return false;
    // ponytail: Claude prints unquoted arguments. Use structured output when Claude exposes it.
    const [name, scope, ...lines] = result.stdout.split(/\r?\n/);
    const command = lines.indexOf('  Command: node');
    return name === `${NAME}:` && scope === '  Scope: User config (available in all your projects)'
      && command >= 0 && lines[command + 1] === `  Args: ${target.serverPath} --stdio`;
  } catch { return false; }
}

function confirmsUserAbsence(target, cli, runner, outcome) {
  if (!cli) return false;
  checkAlternateUserConfigs(target, outcome);
  try {
    // Claude has no --scope for get. Its effective lookup also covers other namesakes in this cwd.
    const result = invoke(target, cli, ['mcp', 'get', NAME], runner, true);
    return result.status === 1 && !result.error && !result.signal && result.stdout === ''
      && reportsUserAbsence(result.stderr) && !readEntry(target.configPath).exists;
  } catch { return false; }
}

function reportsUserAbsence(stderr) {
  const prefix = 'No MCP server named "linmas". ';
  const approval = '.mcp.json servers are awaiting approval — run `claude` in this directory to review them.';
  const [line, ...tail] = (stderr ?? '').trimEnd().split(/\r?\n/);
  const notice = tail.join('\n').trim();
  if (!line.startsWith(prefix) || (notice && notice !== approval && notice !== `(${approval})`)) return false;
  const suffix = ` (${approval})`;
  const reason = line.endsWith(suffix) ? line.slice(prefix.length, -suffix.length) : line.slice(prefix.length);
  const listed = /^Configured servers: (.+?)(?: \(and [1-9]\d* more — run `claude mcp list` to see all\))?$/u.exec(reason);
  if (listed) return !listed[1].split(',').some((name) => name.trim() === NAME);
  const suggested = /^Did you mean "([^"\r\n]+)"\? Run `claude mcp list` to see all\.$/u.exec(reason);
  if (suggested) return suggested[1] !== NAME;
  return reason === approval || reason === 'Run `claude mcp add` to add one.';
}

const RETAINED = 'The runtime and record were retained.';

// outcome states what the caller kept or changed; null omits it for read-only callers such as doctor.
function checkAlternateUserConfigs(target, outcome = RETAINED) {
  const kept = outcome ? ` ${outcome}` : '';
  if (target.scope !== 'global') return false;
  const unverified = `Linmas ${USER_CONFIG_UNVERIFIED}.`;
  const primaryDir = resolveThroughSymlinks(path.dirname(target.configPath));
  const dirs = new Set([primaryDir, resolveThroughSymlinks(target.homedir), resolveThroughSymlinks(path.join(target.homedir, '.claude'))]);
  const primary = path.join(primaryDir, path.basename(target.configPath));
  let hasAlternate = false;
  for (const dir of dirs) {
    let names;
    try { names = fs.readdirSync(dir); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw new Error(`${unverified} Could not check possible Claude user configurations under ${dir}.${kept}`);
    }
    for (const name of names) {
      if (name !== '.config.json' && !/^\.claude.*\.json$/.test(name)) continue;
      const location = path.join(dir, name);
      if (location === primary) continue;
      hasAlternate = true;
      let entry;
      try { entry = readEntry(location); }
      catch { throw new Error(`${unverified} Could not verify possible Claude user configuration at ${location}.${kept}`); }
      if (entry.exists) {
        throw new Error(`${unverified} A possible Claude user configuration at ${location} still has a linmas entry.${kept} If the entry is yours, remove it in that configuration and retry.`);
      }
    }
  }
  return hasAlternate;
}

function cliArguments(target, server) {
  return server ? ['add-json', '--scope', target.cliScope, NAME, serializeClaudeMcpServer(server)]
    : ['remove', '--scope', target.cliScope, NAME];
}

export function claudeMcpDiagnosticCommand(target, server) {
  const cli = findClaude(target);
  if (!cli) return null;
  const config = target.env.CLAUDE_CONFIG_DIR ? `CLAUDE_CONFIG_DIR=${shellQuote(target.env.CLAUDE_CONFIG_DIR)} ` : '';
  const args = cliArguments(target, server);
  if (server) args[4] = shellQuote(args[4]);
  return `cd ${shellQuote(target.root)} && ${config}${shellQuote(cli.binary)} mcp ${args.join(' ')}`;
}

function checkRuntime(target, record, action) {
  try { return action(); }
  catch (error) {
    if (error.runtimeState) throw runtimeError(target, error.runtimeState, record);
    throw error;
  }
}

function removeManagedRuntime(target, record, anchor) {
  const descriptor = activeRuntime(record, anchor);
  const runtime = checkRuntime(target, record, () => managedRuntime(target, descriptor, anchor));
  const managedRoot = path.dirname(target.runtimeRoot);
  if (runtime?.storage) removeStorage(managedRoot, path.join(managedRoot, descriptor.storage), runtime.storage, runtime.identity);
  if (runtime?.published) removeSafeLeaf(managedRoot, target.runtimeRoot, runtime.published);
}

export function installClaudeMcp(target, sourceRoot, preview, runner, hasClaudeSkills, warn) {
  return updateScopedManifest(target.root, target.scope, (manifest, save, anchor) => {
    if (!hasClaudeSkills(manifest)) return 'no-skills';
    let record = manifest.claudeMcp;
    const server = serverFor(target, record?.server.env.LINMAS_MCP_INSTALL_ID ?? preview.server.env.LINMAS_MCP_INSTALL_ID);
    if (!isDeepStrictEqual(server, preview.server)
      || !isDeepStrictEqual(packagedRuntime(sourceRoot), preview.source)
      || Boolean(record && belongsToTarget(record, target) && isStale(record.runtime, preview.source)) !== preview.refresh) return 'preview-changed';

    const before = readEntry(target.configPath);
    checkAlternateUserConfigs(target, record ? 'The existing MCP record and any runtime were retained.' : 'No MCP runtime or record was created.');
    const cli = findClaude(target);
    const mismatch = record && !belongsToTarget(record, target);
    let staleRecord = false;
    if (record) {
      const paths = [MCP_RUNTIME_DIRECTORY, ...storagePaths(target, record).map((location) => path.basename(location))];
      const removed = paths.every((name) => !lstatMaybe(path.join(anchor.parentPath, name)));
      if (removed && !before.exists) {
        const retained = 'The existing MCP record was retained.';
        if (target.scope === 'project') staleRecord = true;
        else {
          const original = originalConfigTarget(target, record);
          staleRecord = confirmsUserAbsence(target, cli, runner, retained)
            && (!original || (!readEntry(original.configPath).exists && confirmsUserAbsence(original, cli, runner, retained)));
        }
        if (staleRecord) record = undefined;
      }
      if (mismatch && record) {
        throw new Error(`Claude Code MCP configuration or runtime path changed. ${claudeMcpRecovery(target, record)}`);
      }
    }
    if (!record && lstatMaybe(path.join(anchor.parentPath, MCP_RUNTIME_DIRECTORY))) {
      throw new Error(`MCP runtime destination already exists: ${target.runtimeRoot}. ${claudeMcpRecovery(target)}`);
    }
    if (before.exists && (!record || !isDeepStrictEqual(before.server, server))) return record ? 'foreign-runtime-retained' : 'foreign';
    if (!cli && !record) {
      if (staleRecord) {
        // The record was already proven stale; do not leave it for the next run to rediscover.
        const next = { ...manifest };
        delete next.claudeMcp;
        save(next);
      }
      return 'missing-cli';
    }
    const createdRecord = !record;
    const saveRecord = (next) => {
      const updated = { server, registered: false, ...next };
      save({ ...manifest, claudeMcp: updated });
      record = updated;
    };
    const markRegistered = () => {
      if (record.registered) return;
      const { verificationPending, ...confirmed } = record;
      saveRecord({ ...confirmed, registered: true });
    };
    if (record) {
      const runtime = checkRuntime(target, record, () => {
        reconcileRuntime(target, record, anchor, saveRecord, warn);
        return managedRuntime(target, activeRuntime(record, anchor), anchor);
      });
      if (!runtime?.published || !runtime.identity) {
        throw runtimeError(target, 'missing', record);
      }
      if (isStale(record.runtime, preview.source) && !record.runtime.storage) {
        throw new Error(`The directory-based MCP runtime needs a one-time migration. ${claudeMcpRecovery(target, record)}`);
      }
    }
    if (!record || isStale(record.runtime, preview.source)) {
      copyRuntime(sourceRoot, target, anchor, preview.source, record, saveRecord, warn);
    }

    const current = readEntry(target.configPath);
    const hasAlternate = checkAlternateUserConfigs(target);
    if (current.exists) {
      if (!isDeepStrictEqual(current.server, server)) return 'foreign-runtime-retained';
      if (hasAlternate && !confirmsUserRegistration(target, cli, runner)) return 'configuration-unverified';
      markRegistered();
      return preview.refresh ? 'refreshed' : 'already-registered';
    }
    if (!cli) {
      if (record.registered) saveRecord({ ...record, registered: false });
      return 'missing-cli';
    }
    const wasPending = record.verificationPending;
    if (!wasPending) saveRecord({ ...record, registered: false, verificationPending: true });
    anchor.assertCurrent();
    let result;
    let after;
    let version;
    try {
      result = invoke(target, cli, ['mcp', ...cliArguments(target, server)], runner);
      after = readEntry(target.configPath);
      if (createdRecord && !after.exists && reportsLauncherExit(result)) {
        version = invoke(target, cli, ['--version'], runner);
        after = readEntry(target.configPath);
      }
    }
    catch { return 'verification-failed'; }
    const alternateAfterAdd = checkAlternateUserConfigs(target);
    if (isDeepStrictEqual(after.server, server)) {
      if (alternateAfterAdd && !confirmsUserRegistration(target, cli, runner)) return 'configuration-unverified';
      markRegistered();
      return 'registered';
    }
    if (after.exists) return 'foreign-runtime-retained';
    const notExecutable = failedToStart(result) || (version && (failedToStart(version) || reportsLauncherExit(version)));
    if (notExecutable && createdRecord) {
      // First-time setup left the configuration unchanged, so drop the runtime and record this run created.
      removeManagedRuntime(target, record, anchor);
      const next = { ...manifest };
      delete next.claudeMcp;
      save(next);
      return 'missing-cli';
    }
    const missingCli = failedToStart(result) && result.error.code === 'ENOENT';
    if (missingCli && wasPending) return 'missing-cli';
    if (alternateAfterAdd && (wasPending || result.status === 0)) return 'configuration-unverified';
    if (wasPending || result.status === 0 || result.signal || (result.error && !missingCli)) return 'verification-failed';
    const { verificationPending, ...failed } = record;
    saveRecord(failed);
    return missingCli ? 'missing-cli' : 'registration-failed';
  });
}

export function uninstallClaudeMcp(target, expected, runner, hasClaudeSkills, warn) {
  return updateScopedManifest(target.root, target.scope, (manifest, save, anchor) => {
    let record = manifest.claudeMcp;
    if (!record || hasClaudeSkills(manifest)) return 'unchanged';
    if (!isDeepStrictEqual(record, expected)) return 'configuration-mismatch';
    if (!belongsToTarget(record, target)) {
      throw new Error(`Claude Code MCP configuration or runtime path changed. ${claudeMcpRecovery(target, record)}`);
    }
    const current = readEntry(target.configPath);
    if (current.exists && !isDeepStrictEqual(current.server, record.server)) return 'foreign';
    const inspect = () => checkRuntime(target, record, () => managedRuntime(target, activeRuntime(record, anchor), anchor));
    inspect();
    const cli = findClaude(target);
    checkAlternateUserConfigs(target);
    // ponytail: Claude removes by name. Use conditional removal if Claude exposes it.
    const before = readEntry(target.configPath);
    if (before.exists) {
      if (!isDeepStrictEqual(before.server, record.server)) return 'foreign';
      if (!current.exists) return 'configuration-mismatch';
      if (!cli) return 'missing-cli';
      let result;
      try { result = invoke(target, cli, ['mcp', ...cliArguments(target)], runner); }
      catch { return 'removal-interrupted'; }
      const after = readEntry(target.configPath);
      if (after.exists) return isDeepStrictEqual(after.server, record.server) ? 'removal-failed' : 'foreign';
      if (target.scope === 'global' && (checkAlternateUserConfigs(target) || result.status !== 0 || result.error || result.signal)
        && !confirmsUserAbsence(target, cli, runner)) return 'verification-failed';
    } else if (target.scope === 'global') {
      if (!cli) return 'absence-missing-cli';
      if (!confirmsUserAbsence(target, cli, runner)) return 'verification-failed';
    }

    checkRuntime(target, record, () => reconcileRuntime(target, record, anchor, (next) => {
      save({ ...manifest, claudeMcp: next });
      record = next;
    }, warn));
    removeManagedRuntime(target, record, anchor);
    const next = { ...manifest };
    delete next.claudeMcp;
    save(next);
    return 'removed';
  });
}
