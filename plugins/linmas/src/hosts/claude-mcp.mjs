import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { MCP_RUNTIME_DIRECTORY, MCP_RUNTIME_ENTRIES } from '../core/mcp-runtime.mjs';
import { digestDirectory, updateScopedManifest } from '../core/scoped-skills.mjs';
import { openDirectoryNoFollow, openSafeMutationAnchors, removeSafeLeaf } from '../core/uninstall-skills.mjs';
import { loadLinmasVersion } from '../core/version.mjs';

const NAME = 'linmas';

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
    throw new Error('Claude MCP configuration could not be read safely.');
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

export function claudeMcpStatus(target, record, sourceRoot) {
  if (!record) return 'no registration recorded';
  if (!belongsToTarget(record, target)) return 'configuration or runtime path changed';
  let configuration;
  try {
    const entry = readEntry(target.configPath);
    configuration = isDeepStrictEqual(entry.server, record.server) ? 'present'
      : entry.exists ? 'name occupied by a different entry'
      : record.verificationPending ? 'could not verify configuration' : 'missing';
  } catch {
    configuration = 'could not verify configuration';
  }
  let runtime;
  try {
    const managedRoot = path.dirname(target.runtimeRoot);
    const anchor = openSafeMutationAnchors(managedRoot, managedRoot);
    try {
      const installed = managedRuntime(target, record, anchor);
      if (!installed?.published || !installed.identity) runtime = 'missing';
      else runtime = isStale(record.runtime, packagedRuntime(sourceRoot)) ? 'stale' : 'present';
    } finally { anchor.close(); }
  } catch (error) {
    runtime = error.runtimeState ?? 'could not verify';
  }
  return `${configuration}, runtime ${runtime}`;
}

function lstatMaybe(location) {
  try { return fs.lstatSync(location, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function sameNode(left, right) {
  return left && right && left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function runtimeError(target, state, storage) {
  const error = new Error(`MCP runtime was ${state}. Move ${target.runtimeRoot} to a backup location${storage ? ` and move ${path.join(path.dirname(target.runtimeRoot), storage)} into the same backup location if it exists` : ''}. Run linmas uninstall --all --agent claude ${target.scope === 'project' ? `--project ${shellQuote(target.root)}` : '--scope global'} --yes, then rerun your original install if you want to restore MCP.`);
  error.runtimeState = state;
  return error;
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function storageLink(storage) {
  return path.join(storage, 'runtime');
}

function managedRuntime(target, record, anchor, { duringPublish = false } = {}) {
  const { runtime } = record;
  const location = path.join(anchor.parentPath, MCP_RUNTIME_DIRECTORY);
  anchor.assertCurrent();
  const published = lstatMaybe(location);
  if (!published && !runtime.storage) return null;
  const fail = (state) => runtimeError(target, state, runtime.storage);
  let storage;
  let directory = location;
  try {
    if (runtime.storage) {
      const storagePath = path.join(anchor.parentPath, runtime.storage);
      storage = lstatMaybe(storagePath);
      if ((published && (!published.isSymbolicLink() || String(published.ino) !== runtime.linkInode
        || String(published.birthtimeNs) !== runtime.linkBirthtimeNs
        || fs.readlinkSync(location) !== storageLink(runtime.storage)))
        || (storage && (!storage.isDirectory() || String(storage.dev) !== runtime.storageDevice
          || String(storage.ino) !== runtime.storageInode || String(storage.birthtimeNs) !== runtime.storageBirthtimeNs))) throw fail('replaced');
      if (!storage) return published ? { published } : null;
      if (!duringPublish && fs.readdirSync(storagePath).some((name) => name !== 'runtime')) throw fail('modified');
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
    const current = lstatMaybe(location);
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
    // The enclosing directory may contain unrecognized recovery data. Remove only an empty container.
    fs.rmdirSync(path.join(anchor.rootPath, path.basename(storagePath)));
  } finally { anchor.close(); }
}

function copyRuntime(sourceRoot, target, anchor, source, previous, saveRecord) {
  const managedRoot = path.dirname(target.runtimeRoot);
  const destination = path.join(anchor.parentPath, MCP_RUNTIME_DIRECTORY);
  anchor.assertCurrent();
  if (!previous && lstatMaybe(destination)) throw new Error(`MCP runtime destination already exists: ${target.runtimeRoot}`);
  const staging = fs.mkdtempSync(path.join(anchor.parentPath, '.linmas-mcp-'));
  const storage = path.basename(staging);
  const storagePath = path.join(managedRoot, storage);
  let stage;
  let identity;
  let runtimeIdentity;
  let published;
  let linkCreated = false;
  let previousMoved;
  let saved = false;
  try {
    // ponytail: mkdtemp returns a name. Pin its private directory before copying anything.
    stage = openDirectoryNoFollow(staging);
    if ((stage.identity.mode & 0o777n) !== 0o700n || stage.identity.uid !== BigInt(process.getuid()) || fs.readdirSync(stage.path).length) {
      throw new Error('MCP runtime staging directory could not be authenticated.');
    }
    identity = stage.identity;
    const stagedRuntime = path.join(stage.path, 'runtime');
    fs.mkdirSync(stagedRuntime, { mode: 0o700 });
    const output = openDirectoryNoFollow(stagedRuntime);
    try {
      if (fs.readdirSync(output.path).length) throw new Error('MCP runtime staging contents could not be authenticated.');
      runtimeIdentity = output.identity;
      for (const entry of MCP_RUNTIME_ENTRIES) copyRuntimeEntry(path.join(sourceRoot, entry), path.join(output.path, entry));
      const sha256 = digestDirectory(output.path);
      if (sha256 !== source.sourceSha256 || loadLinmasVersion(path.join(output.path, 'package.json')) !== source.version) {
        throw new Error('Packaged MCP runtime changed after preview. Rerun linmas install.');
      }
      anchor.assertCurrent();
      if (!sameNode(identity, lstatMaybe(staging)) || !sameNode(output.identity, lstatMaybe(stagedRuntime))) {
        throw new Error('MCP runtime staging directory changed.');
      }
      if (previous) {
        const old = managedRuntime(target, previous, anchor);
        if (!old?.published || !old.identity) throw new Error('MCP runtime disappeared during refresh. Rerun linmas install.');
        const backup = path.join(stage.path, 'previous');
        fs.renameSync(destination, backup);
        previousMoved = old;
        if (!sameNode(old.published, lstatMaybe(backup))) throw runtimeError(target, 'replaced', previous.runtime.storage);
      }
      // POSIX rename can overwrite an empty directory. symlink creates the public path exclusively.
      fs.symlinkSync(storageLink(storage), destination, 'dir');
      linkCreated = true;
      const link = lstatMaybe(destination);
      if (!link?.isSymbolicLink() || fs.readlinkSync(destination) !== storageLink(storage)) {
        throw new Error('MCP runtime destination changed during publication.');
      }
      published = link;
      const runtime = {
        path: MCP_RUNTIME_DIRECTORY, sha256, ...source,
        device: String(output.identity.dev), inode: String(output.identity.ino), birthtimeNs: String(output.identity.birthtimeNs),
        storage, storageDevice: String(identity.dev), storageInode: String(identity.ino), storageBirthtimeNs: String(identity.birthtimeNs),
        linkInode: String(published.ino), linkBirthtimeNs: String(published.birthtimeNs)
      };
      if (!managedRuntime(target, { runtime }, anchor, { duringPublish: true })?.identity) {
        throw new Error('MCP runtime disappeared during publication.');
      }
      const oldStorage = previous?.runtime.storage;
      saveRecord(runtime);
      saved = true;
      if (previousMoved) {
        const backupPath = path.join(storagePath, 'previous');
        if (oldStorage) {
          const oldPath = path.join(managedRoot, oldStorage);
          removeStorage(managedRoot, oldPath, previousMoved.storage, previousMoved.identity);
        }
        removeSafeLeaf(managedRoot, backupPath, previousMoved.published);
      }
    } finally { fs.closeSync(output.fd); }
  } catch (error) {
    try {
      if (linkCreated && !published) throw error;
      if (!saved && published) removeSafeLeaf(managedRoot, target.runtimeRoot, published);
      if (!saved && previousMoved && previous.runtime.storage) {
        const backup = path.join(stage.path, 'previous');
        if (sameNode(previousMoved.published, lstatMaybe(backup))) {
          // link() restores the old symlink and its inode without overwriting a competing entry.
          fs.linkSync(backup, destination);
          removeSafeLeaf(managedRoot, path.join(storagePath, 'previous'), previousMoved.published);
          previousMoved = undefined;
        }
      }
      // A legacy directory cannot be restored with a no-clobber rename. Preserve it for recovery.
      if (previousMoved || !identity || saved) throw error;
      removeStorage(managedRoot, storagePath, identity, runtimeIdentity);
    } catch {
      const recovery = previousMoved && !saved
        ? ` Inspect ${path.join(storagePath, 'previous')}. If it contains your prior runtime, move it back to ${target.runtimeRoot} once that path is free.`
        : '';
      throw new Error(`MCP runtime setup retained data at ${storagePath}. ${error.code === 'EEXIST' ? `Destination already exists: ${target.runtimeRoot}.` : error.message}${recovery}`, { cause: error });
    }
    if (error.code === 'EEXIST') throw new Error(`MCP runtime destination already exists: ${target.runtimeRoot}`);
    throw error;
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
  return runner(cli.binary, ['mcp', ...args], {
    cwd: target.root,
    env: { ...target.env, HOME: target.homedir, PATH: cli.searchPath, PWD: target.root },
    shell: false, stdio: 'ignore', timeout: 10000, killSignal: 'SIGKILL'
  });
}

function cliArguments(target, server) {
  return server ? ['add-json', '--scope', target.cliScope, NAME, serializeClaudeMcpServer(server)]
    : ['remove', '--scope', target.cliScope, NAME];
}

export function claudeMcpDiagnosticCommand(target, server) {
  const config = target.env.CLAUDE_CONFIG_DIR ? `CLAUDE_CONFIG_DIR=${shellQuote(target.env.CLAUDE_CONFIG_DIR)} ` : '';
  const args = cliArguments(target, server);
  if (server) args[4] = shellQuote(args[4]);
  return `cd ${shellQuote(target.root)} && ${config}claude mcp ${args.join(' ')}`;
}

export function installClaudeMcp(target, sourceRoot, preview, runner, hasClaudeSkills) {
  return updateScopedManifest(target.root, target.scope, (manifest, save, anchor) => {
    if (!hasClaudeSkills(manifest)) return 'no-skills';
    let record = manifest.claudeMcp;
    if (record && !belongsToTarget(record, target)) return 'configuration-mismatch';
    const server = serverFor(target, record?.server.env.LINMAS_MCP_INSTALL_ID ?? preview.server.env.LINMAS_MCP_INSTALL_ID);
    if (!isDeepStrictEqual(server, preview.server)
      || !isDeepStrictEqual(packagedRuntime(sourceRoot), preview.source)
      || Boolean(record && isStale(record.runtime, preview.source)) !== preview.refresh) return 'preview-changed';

    const before = readEntry(target.configPath);
    if (before.exists && (!record || !isDeepStrictEqual(before.server, server))) return record ? 'foreign-runtime-retained' : 'foreign';
    const saveRecord = (next) => {
      save({ ...manifest, claudeMcp: next });
      record = next;
    };
    const markRegistered = () => {
      if (record.registered) return;
      const { verificationPending, ...confirmed } = record;
      saveRecord({ ...confirmed, registered: true });
    };
    if (before.exists) markRegistered();
    if (record) {
      const runtime = managedRuntime(target, record, anchor);
      if (!runtime?.published || !runtime.identity) {
        throw new Error('Managed MCP runtime is missing. Run uninstall --all with the same Claude scope, then rerun linmas install.');
      }
    }
    if (!record || preview.refresh) {
      copyRuntime(sourceRoot, target, anchor, preview.source, record, (runtime) => {
        saveRecord(record ? { ...record, runtime } : { scope: target.cliScope, configPath: target.configPath, server, runtime, registered: false });
      });
    }

    const current = readEntry(target.configPath);
    if (current.exists) {
      if (!isDeepStrictEqual(current.server, server)) return 'foreign-runtime-retained';
      markRegistered();
      return preview.refresh ? 'refreshed' : 'already-registered';
    }
    const cli = findClaude(target);
    if (!cli) {
      if (record.verificationPending) return 'verification-failed';
      if (record.registered) saveRecord({ ...record, registered: false });
      return 'missing-cli';
    }
    const wasPending = record.verificationPending;
    if (!wasPending) saveRecord({ ...record, registered: false, verificationPending: true });
    anchor.assertCurrent();
    let result;
    let after;
    try {
      result = invoke(target, cli, cliArguments(target, server), runner);
      after = readEntry(target.configPath);
    }
    catch { return 'verification-failed'; }
    if (isDeepStrictEqual(after.server, server)) {
      markRegistered();
      return 'registered';
    }
    if (after.exists) return 'foreign-runtime-retained';
    if (wasPending || result.status === 0 || (result.error && result.error.code !== 'ENOENT')) return 'verification-failed';
    const { verificationPending, ...failed } = record;
    saveRecord(failed);
    return result.error?.code === 'ENOENT' ? 'missing-cli' : 'registration-failed';
  });
}

export function uninstallClaudeMcp(target, expected, runner, hasClaudeSkills) {
  return updateScopedManifest(target.root, target.scope, (manifest, save, anchor) => {
    const record = manifest.claudeMcp;
    if (!record || hasClaudeSkills(manifest)) return 'unchanged';
    if (!isDeepStrictEqual(record, expected) || !belongsToTarget(record, target)) return 'configuration-mismatch';
    const current = readEntry(target.configPath);
    if (current.exists && !isDeepStrictEqual(current.server, record.server)) return 'foreign';
    let runtime = managedRuntime(target, record, anchor);
    const cli = current.exists ? findClaude(target) : null;
    // ponytail: Claude removes by name. Use conditional removal if Claude exposes it.
    const before = readEntry(target.configPath);
    if (before.exists) {
      if (!isDeepStrictEqual(before.server, record.server)) return 'foreign';
      if (!current.exists) return 'configuration-mismatch';
      if (!cli) return 'missing-cli';
      try { invoke(target, cli, cliArguments(target), runner); }
      catch { return 'removal-interrupted'; }
      const after = readEntry(target.configPath);
      if (after.exists) return isDeepStrictEqual(after.server, record.server) ? 'removal-failed' : 'foreign';
      runtime = managedRuntime(target, record, anchor);
    } else if (record.verificationPending) {
      return 'verification-failed';
    }

    const next = { ...manifest };
    delete next.claudeMcp;
    save(next);
    try {
      const managedRoot = path.dirname(target.runtimeRoot);
      if (runtime?.storage) removeStorage(managedRoot, path.join(managedRoot, record.runtime.storage), runtime.storage, runtime.identity);
      if (runtime?.published) removeSafeLeaf(managedRoot, target.runtimeRoot, runtime.published);
    } catch (error) {
      save(manifest);
      throw error;
    }
    return 'removed';
  });
}
