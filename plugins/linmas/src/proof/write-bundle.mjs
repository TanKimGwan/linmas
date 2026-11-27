import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertReceiptFindingsMatchSource, validateDecisionReceipt } from './validate-receipt.mjs';
import { renderProofReports } from './render-report.mjs';
import { sha256 } from './load-evidence.mjs';
import { ProofError } from './errors.mjs';
import { derivePublicKey, signManifest } from './ssh-signature.mjs';

export function unsignedProofBundleSize(source, receipt, now) {
  const files = bundleFiles(source, receipt);
  // All SHA-256 digests occupy the same number of bytes in the serialized manifest.
  const artifacts = files.map((file) => artifactEntry(file, '0'.repeat(64)));
  return artifacts.reduce((total, artifact) => total + artifact.bytes, jsonBytes(buildManifest(source, artifacts, now)).length);
}

export async function writeProofBundle(destination, source, receipt, { fsApi = fs, now = new Date(), randomId = randomUUID, signingKey = null, signal, platform = process.platform, validateStage } = {}) {
  throwIfAborted(signal);
  const validatedReceipt = validateDecisionReceipt(receipt);
  throwIfAborted(signal);
  if (!source || !Array.isArray(source.evidenceFiles) || !source.kind || !source.sourceSha256) throw inputError('proof source is invalid');
  if (validatedReceipt.subject.kind !== source.kind || validatedReceipt.subject.sha256 !== source.sourceSha256) throw inputError('receipt does not bind to proof source');
  try { assertReceiptFindingsMatchSource(source.findings, validatedReceipt.findings); }
  catch (cause) { throw inputError(`receipt finding binding is invalid: ${cause.message}`, cause); }
  let resolved;
  let lockPath;
  let stage;
  let lock;
  let lockIdentity;
  let stageCreated = false;
  let stageIdentity;
  let stageHandle;
  let claim = null;
  let committed = false;
  let failure;
  async function releaseLock() {
    try {
      const owned = lockIdentity ?? identity(await lock.stat({ bigint: true }));
      await removeOwned(lockPath, owned, fsApi, 'lock', (target) => fsApi.unlink(target), lock);
    } finally {
      try { await lock.close(); }
      finally { lock = null; }
    }
  }

  try {
    const requested = path.resolve(destination);
    const requestedParent = path.dirname(requested);
    const parentStat = await safeLstat(requestedParent, fsApi, { bigint: true });
    if (parentStat.isSymbolicLink()) throw inputError('proof bundle parent cannot contain a symlink');
    if (!parentStat.isDirectory()) throw inputError('proof bundle parent must be a directory');
    if (parentStat.ino === 0n) throw writeError('proof bundle parent does not report a usable inode');
    // Canonicalize inherited prefixes (e.g. macOS /var -> /private/var). Path-based
    // writes require a stable workspace and destination parent throughout the call.
    const parent = await canonicalParent(requestedParent, fsApi);
    await assertNoSymlinkPath(parent, fsApi);
    resolved = path.join(parent, path.basename(requested));
    try { await fsApi.lstat(resolved); throw inputError('proof bundle destination already exists'); } catch (error) { if (error instanceof ProofError) throw error; if (error?.code !== 'ENOENT') throw inputError('proof bundle destination could not be inspected', error); }
    lockPath = path.join(parent, `.${path.basename(resolved)}.lock`);
    stage = path.join(parent, `.${path.basename(resolved)}.${randomId()}.staging`);

    throwIfAborted(signal);
    try { lock = await fsApi.open(lockPath, 'wx', 0o600); }
    catch (cause) {
      if (cause?.code !== 'EEXIST') throw cause;
      // Name only the lock file, never the absolute path from the cause.
      throw new ProofError(`proof bundle could not be written: a lock file (${path.basename(lockPath)}) already exists next to the destination; if no other proof create is running, the lock is stale and can be removed`, 'write', 2);
    }
    const lockStat = await lock.stat({ bigint: true });
    if (lockStat.ino === 0n) throw writeError('proof bundle lock identity could not be established');
    lockIdentity = identity(lockStat);
    throwIfAborted(signal);
    await fsApi.mkdir(stage, { mode: 0o700 });
    stageCreated = true;
    const stageStat = await fsApi.lstat(stage, { bigint: true });
    if (!stageStat.isDirectory() || stageStat.ino === 0n) throw writeError('proof bundle staging directory identity could not be established');
    stageIdentity = identity(stageStat);
    stageHandle = await pinDirectory(stage, stageStat, fsApi);
    throwIfAborted(signal);
    const artifactEntries = [];
    for (const file of bundleFiles(source, validatedReceipt)) artifactEntries.push(await writeArtifact(stage, file, fsApi, signal));
    if (signingKey && !validatedReceipt.reviewer.principal) throw inputError('SSH signing requires a signer principal');
    if (signingKey) {
      const publicKey = await derivePublicKey(path.resolve(signingKey), { fsApi });
      throwIfAborted(signal);
      artifactEntries.push(await writeArtifact(stage, { relativePath: 'signature/signer.pub', bytes: publicKey, role: 'ssh-public-key' }, fsApi, signal));
    }
    const manifest = buildManifest(source, artifactEntries, now, signingKey ? validatedReceipt.reviewer.principal : null);
    await fsApi.writeFile(path.join(stage, 'manifest.json'), jsonBytes(manifest), { mode: 0o600, flag: 'wx' });
    if (signingKey) {
      throwIfAborted(signal);
      const signedManifest = await signManifest(path.join(stage, 'manifest.json'), path.resolve(signingKey), { fsApi });
      throwIfAborted(signal);
      await fsApi.writeFile(path.join(stage, 'signature/manifest.sig'), signedManifest.signature, { flag: 'wx', mode: 0o600 });
      throwIfAborted(signal);
      await fsApi.rm(signedManifest.signaturePath, { force: true });
      throwIfAborted(signal);
    }
    throwIfAborted(signal);
    if (validateStage) await validateStage(stage);
    throwIfAborted(signal);
    if (!sameIdentity(stageIdentity, await fsApi.lstat(stage, { bigint: true }), stageHandle)) throw writeError('proof bundle staging directory changed');
    // The early lstat above is only a fast failure. On POSIX, rename() replaces
    // an existing EMPTY directory, so anything created at the destination since
    // then would be silently overwritten. Claim the destination exclusively
    // (mkdir fails if any entry exists) right before the move, so the claimed
    // empty directory is visible only for this short window, then confirm the
    // claim is still ours and let rename() atomically replace it with the
    // complete bundle. Windows rename() never replaces a directory, so it needs
    // no claim there.
    if (platform !== 'win32') {
      claim = await claimDestination(resolved, fsApi);
      throwIfAborted(signal);
    }
    // Settle lock cleanup, then recheck the POSIX claim immediately before rename.
    // A process with access to the parent can still replace the claim in between.
    try { await releaseLock(); }
    catch (cause) { throw new CleanupError(cause); }
    if (claim && !await stillClaimed(resolved, claim, fsApi)) { claim = null; throw inputError('proof bundle destination already exists'); }
    throwIfAborted(signal);
    // Rename is the commit point. Cancellation never removes a published bundle.
    try { await fsApi.rename(stage, resolved); }
    catch (cause) {
      if (cause?.code === 'ENOTEMPTY' || cause?.code === 'EEXIST') throw inputError('proof bundle destination already exists', cause);
      throw cause;
    }
    committed = true;
    return { path: resolved, manifest };
  } catch (cause) {
    if (signal?.aborted && !(cause instanceof CleanupError)) failure = cancellationError();
    else if (!stage || cause instanceof ProofError || cause?.toolCode || cause?.code === 'ABORT_ERR') failure = cause;
    else failure = writeError(`proof bundle could not be written: ${cause.message}`, cause);
    throw failure;
  } finally {
    const cleanup = [];
    if (lock) cleanup.push(releaseLock);
    if (claim && !committed) cleanup.push(() => releaseClaim(resolved, claim, fsApi, path.join(path.dirname(resolved), `.${path.basename(resolved)}.${randomId()}.release`)));
    if (stageCreated && !committed) cleanup.push(() => removeOwned(stage, stageIdentity, fsApi, 'staging directory',
      (target) => stageIdentity ? fsApi.rm(target, { recursive: true }) : fsApi.rmdir(target), stageHandle));
    if (stageHandle) cleanup.push(() => stageHandle.close());
    const errors = [];
    for (const remove of cleanup) {
      try { await remove(); } catch (cause) { errors.push(cause); }
    }
    if (errors.length && !committed) {
      const releaseName = errors.find((error) => error instanceof CleanupError && error.releaseName)?.releaseName;
      throw new CleanupError(new AggregateError(failure ? [failure, ...errors] : errors), releaseName);
    }
  }
}

async function removeOwned(target, owned, fsApi, label, remove, pinned) {
  try {
    // Without an identity, staging cleanup uses only a non-recursive rmdir.
    if (owned && !sameIdentity(owned, await fsApi.lstat(target, { bigint: true }), pinned)) {
      throw writeError(`proof bundle ${label} changed before cleanup`);
    }
    await remove(target);
  } catch (cause) {
    if (cause?.code !== 'ENOENT') throw cause;
  }
}

async function claimDestination(target, fsApi) {
  try { await fsApi.mkdir(target, { mode: 0o700 }); }
  catch (cause) {
    if (cause?.code === 'EEXIST') throw inputError('proof bundle destination already exists', cause);
    throw cause;
  }
  try {
    const stat = await fsApi.lstat(target, { bigint: true });
    if (!stat.isDirectory() || stat.ino === 0n) throw writeError('proof bundle destination claim identity could not be established');
    return identity(stat);
  } catch (cause) {
    try { await fsApi.rmdir(target); }
    catch (error) {
      if (['ENOTDIR', 'ENOTEMPTY', 'EEXIST'].includes(error?.code)) throw inputError('proof bundle destination already exists', error);
      if (error?.code !== 'ENOENT') throw new CleanupError(new AggregateError([cause, error]));
    }
    if (cause?.code === 'ENOENT') throw inputError('proof bundle destination already exists', cause);
    throw cause;
  }
}

// dev+ino and stable birthtimeNs identify an entry across a rename. If Linux
// reports ctime as birthtime, a held handle prevents inode reuse instead.
// ctimeNs also checks that an empty destination claim has not changed before the move.
function identity(stat) { return { dev: stat.dev, ino: stat.ino, birthtimeNs: stat.birthtimeNs, ctimeNs: stat.ctimeNs }; }

function sameInode(owned, current) {
  return owned.ino !== 0n && owned.dev === current.dev && owned.ino === current.ino;
}

function sameIdentity(owned, current, pinned) {
  return sameInode(owned, current) && (Boolean(pinned) || owned.birthtimeNs === current.birthtimeNs);
}

function birthtimeMayBeCtime(stat) {
  return process.platform === 'linux' && stat.birthtimeNs === stat.ctimeNs;
}

async function pinDirectory(target, checked, fsApi, onPinError) {
  // Linux libuv can report 0 or fall back to ctime for an unavailable birthtime.
  // Pin the inode when birthtime is unavailable or can track ctime, which
  // changes on writes and rename. The open handle prevents inode reuse.
  if (process.platform !== 'linux' || (checked.birthtimeNs !== 0n && !birthtimeMayBeCtime(checked))) return;
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
  let handle;
  let current;
  try {
    handle = await fsApi.open(target, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    current = await handle.stat({ bigint: true });
    if (!sameIdentity(checked, current) || checked.ctimeNs !== current.ctimeNs) throw writeError('proof bundle directory changed before it could be pinned');
    return handle;
  } catch (cause) {
    try { await handle?.close(); }
    catch (error) { throw new CleanupError(new AggregateError([cause, error])); }
    if (!current && onPinError) return onPinError(cause);
    throw cause;
  }
}

async function stillClaimed(target, claim, fsApi) {
  try {
    const stat = await fsApi.lstat(target, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    return sameIdentity(claim, stat) && stat.ctimeNs === claim.ctimeNs;
  } catch (cause) {
    if (cause?.code === 'ENOENT') return false;
    throw cause;
  }
}

// Remove only the empty directory this process created. Removing it in place
// would be check-then-act: another process could swap its own directory in
// between the identity check and rmdir. So the claim is first moved to a
// private random name in the same parent; whatever was moved is then checked
// there and removed with a non-recursive rmdir only if it is ours and still
// empty. Anything else (a directory put in our place, or our claim after
// another process wrote into it) is moved back to the destination.
// The full identity (with ctimeNs) is checked before the move. The check after
// the move omits ctimeNs because rename may update it.
async function releaseClaim(target, claim, fsApi, privatePath) {
  if (!await stillClaimed(target, claim, fsApi)) return;
  const handle = await pinDirectory(target, claim, fsApi, async (cause) => {
    // Use the same in-place fallback as a failed move aside.
    // stillClaimed treats a missing destination as not claimed, so any pin
    // failure, including ENOENT from the handle, is safe to re-check here.
    if (await stillClaimed(target, claim, fsApi)) await removeEmptyClaim(target, fsApi);
    return null;
  }).catch((cause) => {
    if (cause?.code !== 'ENOENT') throw cause;
    return null;
  });
  if (handle === null) return;
  let moveError;
  try { await moveAndReleaseClaim(target, claim, fsApi, privatePath, handle); }
  catch (cause) { moveError = cause; throw cause; }
  finally {
    try { await handle?.close(); }
    catch (cause) {
      if (moveError instanceof CleanupError && moveError.releaseName) {
        throw new CleanupError(new AggregateError([moveError, cause]), moveError.releaseName);
      }
      throw cause;
    }
  }
}

async function moveAndReleaseClaim(target, claim, fsApi, privatePath, handle) {
  try {
    await fsApi.rename(target, privatePath);
  } catch (cause) {
    // If the claim cannot be moved aside, fall back to the in-place check and
    // rmdir (a short check-then-act window) rather than leave the claim behind.
    if (cause?.code !== 'ENOENT' && await stillClaimed(target, claim, fsApi)) {
      await removeEmptyClaim(target, fsApi);
    }
    return;
  }
  let inspectionError;
  try {
    const stat = await fsApi.lstat(privatePath, { bigint: true });
    if (stat.isDirectory() && sameIdentity(claim, stat, handle) && await removeEmptyClaim(privatePath, fsApi)) return;
  } catch (cause) {
    if (cause?.code === 'ENOENT') return;
    inspectionError = cause;
  }
  // Not ours, or no longer empty: put it back without replacing anything.
  try { await putBack(privatePath, target, fsApi); }
  catch (cause) {
    // Report the private name unless the entry is known to be gone.
    try { await fsApi.lstat(privatePath); }
    catch (error) { if (error?.code === 'ENOENT') throw cause; }
    throw new CleanupError(cause, path.basename(privatePath));
  }
  if (inspectionError) throw inspectionError;
}

// A plain rename back could replace an empty directory that a third party
// created at the destination meanwhile. A directory is therefore put back the
// same way the bundle is moved in: claim the destination with an exclusive
// mkdir, then rename onto that empty claim. A non-directory is put back with
// link() (which fails if the name exists) and then unlinked from the private
// name. If the destination is occupied, the entry stays under the private
// name: moved, never deleted.
async function putBack(privatePath, target, fsApi) {
  let stat;
  try { stat = await fsApi.lstat(privatePath, { bigint: true }); }
  catch (cause) { if (cause?.code === 'ENOENT') return; throw cause; }
  if (!stat.isDirectory()) {
    await fsApi.link(privatePath, target);
    // link can update ctime. Use the new link as the identity reference when
    // birthtime could have changed with it.
    const linked = birthtimeMayBeCtime(stat) ? await fsApi.lstat(target, { bigint: true }) : stat;
    if (!sameIdentity(stat, linked) &&
        !(sameInode(stat, linked) && birthtimeMayBeCtime(linked) && linked.nlink === stat.nlink + 1n)) {
      throw writeError('proof bundle release entry changed during put-back');
    }
    await removeOwned(privatePath, identity(linked), fsApi, 'release entry', (entry) => fsApi.unlink(entry));
    return;
  }
  const claim = await claimDestination(target, fsApi);
  if (!await stillClaimed(target, claim, fsApi)) throw writeError('proof bundle destination claim changed during put-back');
  try { await fsApi.rename(privatePath, target); }
  catch (cause) {
    if (await stillClaimed(target, claim, fsApi)) await removeEmptyClaim(target, fsApi);
    throw cause;
  }
}

async function removeEmptyClaim(target, fsApi) {
  try { await fsApi.rmdir(target); return true; }
  catch (cause) {
    if (cause?.code === 'ENOENT') return true;
    if (cause?.code === 'ENOTEMPTY' || cause?.code === 'EEXIST') return false;
    throw cause;
  }
}

function bundleFiles(source, receipt) {
  const reports = renderProofReports({ source, receipt });
  return [
    ...source.evidenceFiles.map((file) => ({ ...file, role: 'source-evidence' })),
    { relativePath: 'decision-receipt.json', bytes: jsonBytes(receipt), role: 'human-decision-receipt' },
    { relativePath: 'report.md', bytes: Buffer.from(reports.markdown), role: 'report-markdown' },
    { relativePath: 'report.html', bytes: Buffer.from(reports.html), role: 'report-html' }
  ];
}

function buildManifest(source, artifacts, now, principal = null) {
  const receipt = artifacts.find(({ role }) => role === 'human-decision-receipt');
  const reports = artifacts.filter(({ role }) => role === 'report-markdown' || role === 'report-html');
  return {
    schemaVersion: 1,
    kind: 'linmas-proof-manifest',
    createdAt: now instanceof Date ? now.toISOString() : new Date(now).toISOString(),
    source: { kind: source.kind, sha256: source.sourceSha256 },
    receipt: { path: receipt.path, sha256: receipt.sha256 },
    reports: reports.map(({ path, sha256 }) => ({ path, sha256 })),
    artifacts,
    signature: principal === null ? null : { format: 'ssh-sig', namespace: 'linmas-proof-v1', path: 'signature/manifest.sig', publicKeyPath: 'signature/signer.pub', principal },
    safetyBoundary: { satisfied: true, humanReviewRequired: true, statement: 'Human review remains required.' }
  };
}

function artifactEntry({ relativePath, bytes, role }, digest) {
  return { path: relativePath, bytes: bytes.byteLength, sha256: digest, mediaType: mediaType(relativePath), role };
}

async function writeArtifact(root, file, fsApi, signal) {
  throwIfAborted(signal);
  const { relativePath, bytes } = file;
  throwIfAborted(signal);
  if (!safeRelativePath(relativePath)) throw inputError('proof artifact path is unsafe');
  const target = path.join(root, ...relativePath.split('/'));
  await fsApi.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  throwIfAborted(signal);
  await fsApi.writeFile(target, bytes, { mode: 0o600, flag: 'wx' });
  throwIfAborted(signal);
  return artifactEntry(file, sha256(bytes));
}

function jsonBytes(value) { return Buffer.from(`${JSON.stringify(value, null, 2)}\n`); }

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  throw cancellationError();
}

function cancellationError() {
  return Object.assign(new Error('proof bundle write cancelled'), { name: 'AbortError', code: 'ABORT_ERR' });
}

function safeRelativePath(value) { return typeof value === 'string' && value.length > 0 && !value.startsWith('/') && !value.includes('\\') && !value.split('/').includes('..'); }
function mediaType(value) { if (value.endsWith('.json')) return 'application/json'; if (value.endsWith('.html')) return 'text/html'; return 'text/markdown'; }

async function assertNoSymlinkPath(target, fsApi) {
  const parsed = path.parse(target);
  let current = parsed.root;
  for (const segment of target.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = await safeLstat(current, fsApi);
    if (stat.isSymbolicLink()) throw inputError('proof bundle parent cannot contain a symlink');
  }
}

async function canonicalParent(target, fsApi) {
  try { return await fsApi.realpath(target); }
  catch (cause) {
    if (cause?.code === 'ENOENT') throw cause;
    throw inputError('proof bundle path could not be inspected', cause);
  }
}

async function safeLstat(target, fsApi, options) { try { return await fsApi.lstat(target, options); } catch (cause) { if (cause?.code === 'ENOENT') throw cause; throw inputError('proof bundle path could not be inspected', cause); } }
function inputError(message, cause) { const error = new ProofError(message, 'input', 2); if (cause) error.cause = cause; return error; }
function writeError(message, cause) { const error = new ProofError(message, 'write', 2); if (cause) error.cause = cause; return error; }

class CleanupError extends ProofError {
  constructor(cause, releaseName) {
    super(`proof bundle could not be written: cleanup failed${releaseName ? ` (${releaseName})` : ''}`, 'write', 2);
    this.cause = cause;
    this.releaseName = releaseName;
  }
}
