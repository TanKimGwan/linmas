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
const USER_CONFIG_HINT = 'Remove or consolidate the unused Claude config files, or use --scope project or --no-mcp.';
const RETAINED = 'The runtime and record were retained.';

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
    if (servers !== undefined && (!servers || typeof servers !== 'object' || Array.isArray(servers))) throw new Error();
    return { config, exists: Object.hasOwn(servers ?? {}, NAME), server: servers?.[NAME] };
  } catch (error) {
    if (error.code === 'ENOENT' && fd === undefined) return { exists: false };
    throw new Error(`Claude MCP configuration could not be read safely at ${configPath}.`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function checkRuntimeReferences(target, config, serverPath) {
  const check = (servers, project) => {
    const reference = Object.entries(servers ?? {}).find(([name, server]) =>
      (project !== undefined || name !== NAME) && Array.isArray(server?.args) && server.args.includes(serverPath));
    if (!reference) return;
    const location = project === undefined ? '' : ` in project ${JSON.stringify(project)}`;
    throw new Error(`MCP entry ${JSON.stringify(reference[0])}${location} in ${target.configPath} still references the runtime. ${RETAINED} Remove or repoint the entry and retry the same Linmas uninstall.`);
  };
  check(config?.mcpServers);
  if (target.scope === 'global') {
    for (const [key, entry] of Object.entries(config?.projects ?? {})) {
      check(entry?.mcpServers, key);
    }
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

export function claudeMcpStatus(target, record, sourceRoot) {
  const reason = alternateUserConfigReason(target);
  let configuration = reason ? `unverified (${reason} ${USER_CONFIG_HINT})` : '';
  if (!record) return configuration || (lstatMaybe(target.runtimeRoot)
    ? `no registration recorded. ${claudeMcpRecovery(target)}` : 'no registration recorded');
  if (!belongsToTarget(record, target)) {
    return `${configuration ? `${configuration}, ` : ''}configuration or runtime path changed. ${claudeMcpRecovery(target, record)}`;
  }
  if (!configuration) {
    try {
      const entry = readEntry(target.configPath);
      configuration = isDeepStrictEqual(entry.server, record.server) ? 'present'
        : entry.exists ? 'name occupied by a different entry'
        : record.verificationPending ? 'could not verify configuration' : 'missing';
    } catch {
      configuration = 'could not verify configuration';
    }
  }
  let runtime;
  try {
    const managedRoot = path.dirname(target.runtimeRoot);
    const anchor = openSafeMutationAnchors(managedRoot, managedRoot);
    try {
      const descriptor = activeRuntime(record, anchor);
      const installed = managedRuntime(target, descriptor, anchor);
      if (!installed?.published || !installed.identity) runtime = 'missing';
      else runtime = isStale(descriptor, packagedRuntime(sourceRoot)) ? 'stale' : 'present';
      if (record.nextRuntime) runtime += ' (refresh interrupted; rerun linmas install)';
    } finally { anchor.close(); }
  } catch (error) {
    runtime = error.runtimeState ?? 'could not verify';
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

function invoke(target, cli, args, runner = spawnSync) {
  return runner(cli.binary, args, {
    cwd: target.root,
    env: { ...target.env, HOME: target.homedir, PATH: cli.searchPath, PWD: target.root },
    shell: false, stdio: 'ignore', timeout: 10000, killSignal: 'SIGKILL'
  });
}

function failedToStart(result) {
  return result.status == null && !result.signal && ['ENOENT', 'ENOEXEC', 'EACCES'].includes(result.error?.code);
}

function reportsLauncherExit(result) {
  return !result.error && !result.signal && [126, 127].includes(result.status);
}

function alternateUserConfigReason(target, knownConfigPath) {
  if (target.scope !== 'global') return '';
  const primaryDir = resolveThroughSymlinks(path.dirname(target.configPath));
  const dirs = new Set([primaryDir, resolveThroughSymlinks(target.homedir), resolveThroughSymlinks(path.join(target.homedir, '.claude'))]);
  const primary = path.join(primaryDir, path.basename(target.configPath));
  const known = knownConfigPath && path.join(resolveThroughSymlinks(path.dirname(knownConfigPath)), path.basename(knownConfigPath));
  const candidates = [];
  const unchecked = [];
  for (const dir of dirs) {
    let names;
    try { names = fs.readdirSync(dir); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      unchecked.push(shellQuote(dir));
      continue;
    }
    for (const name of names) {
      if (name !== '.config.json' && !/^\.claude.*\.json$/.test(name)) continue;
      const location = path.join(dir, name);
      if (location !== primary && location !== known) candidates.push(shellQuote(location));
    }
  }
  if (!candidates.length && !unchecked.length) return '';
  return ['Linmas could not verify which configuration Claude Code uses.',
    candidates.length && `Found alternate Claude user configuration files ${candidates.sort().join(', ')}.`,
    unchecked.length && `Could not check possible Claude user configurations under ${unchecked.join(', ')}.`
  ].filter(Boolean).join(' ');
}

function unverifiedUserConfiguration(target, outcome, hint = USER_CONFIG_HINT) {
  const reason = alternateUserConfigReason(target);
  return reason && { status: 'configuration-unverified', message: `${reason} ${outcome} ${hint}` };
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

    const blocked = unverifiedUserConfiguration(target, record
      ? 'The existing MCP record and any runtime were retained.' : 'No MCP runtime or record was created.');
    if (blocked) return blocked;
    const before = readEntry(target.configPath);
    const cli = findClaude(target);
    const mismatch = record && !belongsToTarget(record, target);
    let staleRecord = false;
    if (record) {
      const paths = [MCP_RUNTIME_DIRECTORY, ...storagePaths(target, record).map((location) => path.basename(location))];
      const removed = paths.every((name) => !lstatMaybe(path.join(anchor.parentPath, name)));
      if (removed && !before.exists) {
        const original = mismatch && originalConfigTarget(target, record);
        staleRecord = target.scope === 'project' || !mismatch
          || Boolean(original && !alternateUserConfigReason(original, target.configPath) && !readEntry(original.configPath).exists);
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

    const blockedBeforeAdd = unverifiedUserConfiguration(target, RETAINED);
    if (blockedBeforeAdd) return blockedBeforeAdd;
    const current = readEntry(target.configPath);
    if (current.exists) {
      if (!isDeepStrictEqual(current.server, server)) return 'foreign-runtime-retained';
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
    catch { return unverifiedUserConfiguration(target, RETAINED) || 'verification-failed'; }
    const blockedAfterAdd = unverifiedUserConfiguration(target, RETAINED);
    if (blockedAfterAdd) return blockedAfterAdd;
    if (isDeepStrictEqual(after.server, server)) {
      markRegistered();
      return 'registered';
    }
    if (after.exists) return 'foreign-runtime-retained';
    const notExecutable = failedToStart(result) || (version && (failedToStart(version) || reportsLauncherExit(version)));
    if (notExecutable && createdRecord) {
      // Deliberately remove the runtime before dropping the record so ownership evidence remains until cleanup finishes.
      removeManagedRuntime(target, record, anchor);
      const next = { ...manifest };
      delete next.claudeMcp;
      save(next);
      return 'missing-cli';
    }
    const missingCli = failedToStart(result) && result.error.code === 'ENOENT';
    if (missingCli && wasPending) return 'missing-cli';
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
    const checkConfig = (entry) => {
      checkRuntimeReferences(target, entry.config, record.server.args[0]);
      if (target.scope === 'global' && record.verificationPending && !entry.exists) {
        const locations = [target.runtimeRoot, ...storagePaths(target, record)].map(shellQuote).join(', ');
        throw new Error(`Claude Code MCP registration is still unverified. ${RETAINED} `
          + 'Find the configuration file Claude Code actually used and remove the linmas entry there if it is yours. '
          + `Ensure Claude Code uses ${shellQuote(target.configPath)}, then run linmas install again with the same scope `
          + `to re-evaluate the record, or manually remove the runtime at ${locations}.`);
      }
      return entry.exists && !isDeepStrictEqual(entry.server, record.server);
    };
    const current = readEntry(target.configPath);
    if (checkConfig(current)) return 'foreign';
    const inspect = () => checkRuntime(target, record, () => managedRuntime(target, activeRuntime(record, anchor), anchor));
    inspect();
    const cli = current.exists ? findClaude(target) : null;
    const unverified = () => unverifiedUserConfiguration(target, RETAINED,
      'Inspect the listed files for the recorded runtime path and install ID. Remove a linmas entry only if it belongs to this installation. Back up and remove or consolidate the unused Claude config files.');
    const blocked = unverified();
    if (blocked) return blocked;
    // ponytail: Claude removes by name. Use conditional removal if Claude exposes it.
    const before = readEntry(target.configPath);
    if (checkConfig(before)) return 'foreign';
    if (before.exists) {
      if (!current.exists) return 'configuration-mismatch';
      if (!cli) return 'missing-cli';
      try { invoke(target, cli, ['mcp', ...cliArguments(target)], runner); }
      catch { return unverified() || 'removal-interrupted'; }
      const blockedAfterRemove = unverified();
      if (blockedAfterRemove) return blockedAfterRemove;
      const after = readEntry(target.configPath);
      checkRuntimeReferences(target, after.config, record.server.args[0]);
      if (after.exists) return isDeepStrictEqual(after.server, record.server) ? 'removal-failed' : 'foreign';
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
