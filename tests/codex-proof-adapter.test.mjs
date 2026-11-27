import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createLinmasDispatcher, createStdioServer, MAX_PROOF_TREE_BYTES } from '../mcp/server.mjs';
import { loadCodexSecurityEvidence } from '../src/proof/load-codex-scan.mjs';
import { buildDecisionReceipt } from '../src/proof/validate-receipt.mjs';
import { runProof } from '../src/proof/run-proof.mjs';
import { unsignedProofBundleSize, writeProofBundle } from '../src/proof/write-bundle.mjs';
import { verifyProofBundle } from '../src/proof/verify-bundle.mjs';

function digest(value) { return createHash('sha256').update(value).digest('hex'); }

async function makeScan(root) {
  const scanRoot = path.join(root, 'scan');
  await fs.mkdir(scanRoot);
  const findings = {
    documentType: 'codex-security.findings', schemaVersion: '1.0', scanId: 'scan-1', findings: [{
      findingId: 'csf_0123456789abcdef01234567', occurrenceId: 'occ_0123456789abcdef01234567', ruleId: 'sql/injection',
      identity: { anchor: 'sql/injection' }, fingerprints: { algorithm: 'codex-security/v1', primary: `codex-security/v1:sha256:${'1'.repeat(64)}` },
      title: 'SQL injection', summary: 'User input reaches a query.', severity: { level: 'high' }, confidence: { level: 'high', rationale: 'Fixture.' },
      taxonomy: { category: 'injection', cwe: ['CWE-89'] }, locations: [{ path: 'src/db.js', startLine: 4 }], remediation: 'Use parameters.', provenance: { source: 'fixture' }
    }]
  };
  const coverage = {
    documentType: 'codex-security.coverage', schemaVersion: '1.0', scanId: 'scan-1', mode: 'repository', completeness: 'complete', inventoryStrategy: 'repository',
    includePaths: [], excludePaths: [], surfaces: [], explicitExclusions: [], deferred: []
  };
  const findingsBytes = Buffer.from(`${JSON.stringify(findings, null, 2)}\n`);
  const coverageBytes = Buffer.from(`${JSON.stringify(coverage, null, 2)}\n`);
  await fs.writeFile(path.join(scanRoot, 'findings.json'), findingsBytes);
  await fs.writeFile(path.join(scanRoot, 'coverage.json'), coverageBytes);
  const manifest = {
    documentType: 'codex-security.scan-manifest', schemaVersion: '1.0', scan: {
      id: 'scan-1', producer: { name: 'Codex Security', version: '1.0' }, status: 'completed',
      startedAt: '2026-07-19T00:00:00.000Z', completedAt: '2026-07-19T00:01:00.000Z', sealedAt: '2026-07-19T00:01:01.000Z',
      target: { kind: 'git_revision', targetId: 'repo', displayName: 'fixture', revision: 'abc123' },
      scope: { includePaths: [], excludePaths: [] }, coverageRef: 'coverage.json', findingsRef: 'findings.json',
      artifacts: [
        { path: 'findings.json', sha256: digest(findingsBytes), mediaType: 'application/json' },
        { path: 'coverage.json', sha256: digest(coverageBytes), mediaType: 'application/json' }
      ]
    }
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  await fs.writeFile(path.join(scanRoot, 'scan-manifest.json'), manifestBytes);
  return { scanRoot, manifestBytes };
}

test('imports a sealed Codex Security scan and verifies the resulting proof bundle', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'linmas-codex-scan-'));
  try {
    const { scanRoot, manifestBytes } = await makeScan(root);
    const source = await loadCodexSecurityEvidence(scanRoot);
    assert.equal(source.kind, 'codex-security-scan');
    assert.equal(source.findings[0].id, 'csf_0123456789abcdef01234567');
    const receipt = buildDecisionReceipt({
      subject: { kind: source.kind, sha256: source.sourceSha256 }, reviewer: { label: 'Tan', principal: null },
      findings: [{ id: source.findings[0].id, disposition: 'needs-more-evidence', rationale: 'Human validation is still needed.' }],
      statement: 'More evidence is needed before action.', now: new Date('2026-07-19T00:00:00.000Z')
    });
    const bundle = path.join(root, 'bundle');
    const now = new Date('2026-07-19T00:00:00.000Z');
    const { manifest: written } = await writeProofBundle(bundle, source, receipt, { now });
    const { size: manifestSize } = await fs.stat(path.join(bundle, 'manifest.json'));
    assert.equal(unsignedProofBundleSize(source, receipt, now), written.artifacts.reduce((total, entry) => total + entry.bytes, manifestSize));
    const verified = await verifyProofBundle(bundle);
    assert.equal(verified.integrity, 'valid');
    assert.equal(verified.source.kind, 'codex-security-scan');

    const manifest = JSON.parse(manifestBytes);
    manifest.scan.sealedAt = [manifest.scan.sealedAt];
    const invalidManifestBytes = Buffer.from(JSON.stringify(manifest));
    source.evidenceFiles[0].bytes = invalidManifestBytes;
    source.sourceSha256 = digest(invalidManifestBytes);
    receipt.subject.sha256 = source.sourceSha256;
    const invalidBundle = path.join(root, 'invalid-bundle');
    await writeProofBundle(invalidBundle, source, receipt);
    await assert.rejects(verifyProofBundle(invalidBundle), /sealedAt is invalid/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('MCP proof create accepts only confined, bounded and sealed scan directories', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'linmas-mcp-codex-scan-'));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'workspace');
  await fs.mkdir(root);
  const { scanRoot, manifestBytes } = await makeScan(root);
  await makeScan(parent);
  const dispatch = createLinmasDispatcher();
  let internalError;
  const server = createStdioServer({ dispatcher: async (...args) => {
    try { return await dispatch(...args); }
    catch (error) { internalError = error; throw error; }
  } });
  const create = async (sourcePath, bundlePath, confirmWrite = true) => {
    const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'linmas_proof_create', arguments: {
        workspace_root: root, source_path: sourcePath, bundle_path: bundlePath, confirm_write: confirmWrite,
        reviewer: { label: 'Fixture', principal: null },
        findings: [{ id: 'csf_0123456789abcdef01234567', disposition: 'needs-more-evidence', rationale: 'Fixture.' }],
        statement: 'Review remains required.'
      }
    } });
    return response.result;
  };
  const reject = async (sourcePath, code, { confirmWrite = true, reasonCode, internalMessage } = {}) => {
    const result = await create(sourcePath, 'rejected', confirmWrite);
    await assert.rejects(fs.lstat(path.join(root, 'rejected')), { code: 'ENOENT' });
    const { error } = result.structuredContent;
    assert.equal(result.isError, true, sourcePath);
    assert.equal(error.code, code, sourcePath);
    if (reasonCode) {
      assert.equal(error.reasonCode, reasonCode);
      assert.match(error.message, /valid sealed Codex Security scan/);
      assert.doesNotMatch(JSON.stringify(result), /sealedAt|hash mismatch/i);
    }
    if (internalMessage) {
      assert.ok(internalError instanceof Error);
      assert.match(internalError.message, internalMessage);
    }
  };

  const workspaceEntries = (await fs.readdir(root)).sort();
  assert.equal((await create('scan', 'bundle', false)).structuredContent.status, 'prepared');
  assert.deepEqual((await fs.readdir(root)).sort(), workspaceEntries);
  const { structuredContent: executed } = await create('scan', 'bundle');
  assert.equal(executed.status, 'executed');
  assert.equal(executed.verification.integrity, 'valid');
  const verify = () => dispatch('linmas_proof_verify', { workspace_root: root, bundle_path: 'bundle' });
  const { status, verification } = await verify();
  assert.equal(status, 'verified');
  assert.equal(verification.manifestSha256, executed.verification.manifestSha256);
  assert.equal(verification.source.kind, 'codex-security-scan');
  assert.equal(verification.source.sha256, digest(manifestBytes));

  await t.test('workspace resolution must match the originally inspected directory', async (t) => {
    const realpath = fs.realpath;
    const outside = await realpath(parent);
    t.mock.method(fs, 'realpath', (target) => target === root ? Promise.resolve(outside) : realpath(target));
    await reject('scan', 'INVALID_PATH', { confirmWrite: false, internalMessage: /workspace_root changed/ });
  });

  for (const replacement of ['none', 'directory', 'file']) {
    await t.test(`scan root ${replacement === 'none' ? 'removed' : `replaced by a ${replacement}`} during loader lstat is an invalid path`, async (t) => {
      const canonical = await fs.realpath(scanRoot);
      const displaced = `${canonical}-displaced`;
      const loaderTarget = replacement === 'file' ? canonical : path.join(canonical, 'scan-manifest.json');
      const lstat = fs.lstat;
      let rootInspections = 0;
      let moved = false;
      t.mock.method(fs, 'lstat', async (target, options) => {
        // The first plain lstat of the root checks for symlinks before taking the snapshot.
        if (!moved && target === loaderTarget && !options?.bigint && (replacement !== 'file' || ++rootInspections === 2)) {
          await fs.rename(canonical, displaced);
          moved = true;
          if (replacement === 'directory') await fs.mkdir(canonical);
          if (replacement === 'file') await fs.writeFile(canonical, 'replacement');
        }
        return lstat(target, options);
      });
      t.after(async () => {
        if (!moved) return;
        if (replacement === 'directory') await fs.rmdir(canonical);
        if (replacement === 'file') await fs.unlink(canonical);
        await fs.rename(displaced, canonical);
      });
      await reject('scan', 'INVALID_PATH');
      assert.equal(moved, true);
    });
  }

  await t.test('create checks the verify byte limit before publishing', async (t) => {
    const lstat = fs.lstat;
    const canonicalRoot = await fs.realpath(root);
    t.mock.method(fs, 'lstat', async (target, options) => {
      const stat = await lstat(target, options);
      const directory = path.dirname(target);
      if (path.basename(target) === 'report.md' && path.dirname(directory) === canonicalRoot
        && (path.basename(directory) === 'bundle' || /^\.rejected\..+\.staging$/.test(path.basename(directory)))) {
        stat.size += BigInt(MAX_PROOF_TREE_BYTES);
      }
      return stat;
    });
    await assert.rejects(verify(), { toolCode: 'input_too_large', message: /proof bundle exceeds/ });
    await reject('scan', 'INPUT_TOO_LARGE', { internalMessage: /proof bundle exceeds/ });
  });

  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.symlink(scanRoot, path.join(root, 'scan-link'), dirLinkType);
  await fs.symlink(parent, path.join(root, 'outside-link'), dirLinkType);
  const extraLink = path.join(scanRoot, 'unlisted-link');
  await fs.symlink(path.join(parent, 'scan'), extraLink, dirLinkType);
  for (const sourcePath of ['scan-link', 'outside-link/scan', 'scan', '../scan', path.join(parent, 'scan')]) {
    await reject(sourcePath, 'INVALID_PATH');
  }
  await fs.unlink(extraLink);

  const extraFile = path.join(scanRoot, 'unlisted-file');
  await fs.writeFile(extraFile, '');
  await fs.truncate(extraFile, MAX_PROOF_TREE_BYTES + 1);
  await reject('scan', 'INPUT_TOO_LARGE');
  await fs.unlink(extraFile);

  await t.test('rejects a name that cannot round-trip through UTF-8', async (t) => {
    const raw = Buffer.concat([Buffer.from(`${scanRoot}${path.sep}invalid-`), Buffer.from([0xff])]);
    const valid = path.join(scanRoot, 'invalid-\uFFFD');
    await fs.writeFile(valid, 'UTF-8 filename');
    t.after(() => fs.unlink(valid));
    try {
      await fs.writeFile(raw, '', { flag: 'wx' });
    } catch (cause) {
      if (!['EINVAL', 'EILSEQ', 'ENOTSUP', 'ENOENT', 'EEXIST', 'UNKNOWN'].includes(cause?.code)) throw cause;
      t.skip('filesystem does not support the raw name');
      return;
    }
    t.after(() => fs.unlink(raw));
    const names = await fs.readdir(scanRoot, { encoding: 'buffer' });
    if (!names.some((name) => name.equals(Buffer.from('invalid-\xff', 'latin1')))) {
      t.skip('filesystem normalizes the raw name');
      return;
    }
    await reject('scan', 'INVALID_PATH', { internalMessage: /not UTF-8/ });
  });

  await t.test('directory listing stops at the entry bound and closes on listing errors', async (t) => {
    const rootPath = await fs.realpath(scanRoot);
    const opendir = fs.opendir;
    let reads;
    let closed;
    let readError;
    t.mock.method(fs, 'opendir', async (target, options) => {
      if (target !== rootPath) return opendir(target, options);
      assert.equal(options.encoding, 'buffer');
      return {
        async read() {
          reads += 1;
          assert.ok(reads <= 4096, 'read continued past the entry limit');
          if (readError) throw readError;
          return { name: Buffer.from('empty') };
        },
        async close() { closed = true; }
      };
    });
    await fs.writeFile(path.join(scanRoot, 'empty'), '');
    reads = 0;
    closed = false;
    await reject('scan', 'INPUT_TOO_LARGE', { internalMessage: /too many entries/ });
    assert.equal(reads, 4096);
    assert.equal(closed, true);

    reads = 0;
    closed = false;
    readError = Object.assign(new Error('synthetic listing error'), { code: 'ENFILE' });
    await reject('scan', 'INVALID_PATH');
    assert.equal(reads, 1);
    assert.equal(closed, true);
    await fs.unlink(path.join(scanRoot, 'empty'));
  });

  await t.test('maps errno failures from opening a scan directory or evidence file to INVALID_PATH', async (t) => {
    const canonical = await fs.realpath(scanRoot);
    const opendir = fs.opendir;
    const open = fs.open;
    const exhausted = Object.assign(new Error('synthetic descriptor exhaustion'), { code: 'EMFILE' });
    const list = t.mock.method(fs, 'opendir', (target, options) => target === canonical
      ? Promise.reject(exhausted) : opendir(target, options));
    await reject('scan', 'INVALID_PATH', { internalMessage: /could not be listed/ });
    list.mock.restore();
    t.mock.method(fs, 'open', (target, ...args) => target === path.join(canonical, 'scan-manifest.json')
      ? Promise.reject(exhausted) : open(target, ...args));
    await reject('scan', 'INVALID_PATH', { internalMessage: /could not be read/ });
  });

  const manifestPath = path.join(scanRoot, 'scan-manifest.json');
  await t.test('unreadable scan entries use INVALID_PATH', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
    const unreadable = path.join(scanRoot, 'unlisted-directory');
    await fs.mkdir(unreadable);
    try {
      await fs.chmod(unreadable, 0o000);
      await reject('scan', 'INVALID_PATH');
    } finally {
      await fs.chmod(unreadable, 0o700);
      await fs.rmdir(unreadable);
    }
    try {
      await fs.chmod(manifestPath, 0o000);
      await reject('scan', 'INVALID_PATH');
    } finally { await fs.chmod(manifestPath, 0o600); }
  });

  await t.test('failed staging verification leaves the destination absent', async (t) => {
    const readFile = fs.readFile;
    t.mock.method(fs, 'readFile', (target, ...args) => isStagedManifest(target, 'rejected')
      ? Promise.resolve(Buffer.from('{'))
      : readFile(target, ...args));
    const entries = (await fs.readdir(root)).sort();
    await reject('scan', 'CONTRACT_VIOLATION', { internalMessage: /manifest contains invalid JSON/ });
    assert.deepEqual((await fs.readdir(root)).sort(), entries);
  });

  await t.test('foreign destination data survives a failed create', async (t) => {
    const canonical = await fs.realpath(root);
    const destination = path.join(canonical, 'foreign');
    const keep = path.join(destination, 'keep.txt');
    const readFile = fs.readFile;
    t.after(() => fs.rm(destination, { recursive: true, force: true }));
    t.mock.method(fs, 'readFile', async (target, ...args) => {
      if (target === path.join(destination, 'manifest.json')) await fs.rename(destination, path.join(canonical, 'published'));
      else if (!isStagedManifest(target, 'foreign')) return readFile(target, ...args);
      await fs.mkdir(destination);
      await fs.writeFile(keep, 'foreign contents');
      return Buffer.from('{');
    });
    const result = await create('scan', 'foreign');
    assert.equal(result.structuredContent.error?.code, 'CONTRACT_VIOLATION');
    assert.equal(await readFile(keep, 'utf8'), 'foreign contents');
    assert.deepEqual(await fs.readdir(destination), ['keep.txt']);
    await assert.rejects(fs.lstat(path.join(canonical, 'published')), { code: 'ENOENT' });
  });

  const reasonCode = 'SEALED_CODEX_SCAN_INVALID';
  await fs.mkdir(path.join(root, 'plain'));
  await reject('plain', 'CONTRACT_VIOLATION', { reasonCode });

  const manifest = JSON.parse(manifestBytes);
  const sealedAt = manifest.scan.sealedAt;
  delete manifest.scan.sealedAt;
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  for (const confirmWrite of [false, true]) {
    await reject('scan', 'CONTRACT_VIOLATION', { confirmWrite, reasonCode, internalMessage: /sealedAt is required/ });
  }
  manifest.scan.sealedAt = [sealedAt];
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  await reject('scan', 'CONTRACT_VIOLATION', { reasonCode });
  await fs.writeFile(manifestPath, manifestBytes);
  const findingsPath = path.join(scanRoot, 'findings.json');
  const findingsBytes = await fs.readFile(findingsPath);
  await fs.unlink(findingsPath);
  for (const confirmWrite of [false, true]) {
    await reject('scan', 'CONTRACT_VIOLATION', { confirmWrite, reasonCode, internalMessage: /findings\.json is required/ });
  }
  await fs.writeFile(findingsPath, Buffer.concat([findingsBytes, Buffer.from('\n')]));
  await reject('scan', 'CONTRACT_VIOLATION', { reasonCode, internalMessage: /hash mismatch/ });

  await t.test('rejects a sealed scan whose evidence fits but whose bundle does not', async (t) => {
    const coveragePath = path.join(scanRoot, 'coverage.json');
    const coverageBytes = await fs.readFile(coveragePath);
    const padded = Buffer.alloc(MAX_PROOF_TREE_BYTES - manifestBytes.length - findingsBytes.length - 1, ' ');
    coverageBytes.copy(padded);
    await fs.writeFile(coveragePath, padded);
    await fs.writeFile(findingsPath, findingsBytes);
    const patchedManifest = manifestBytes.toString().replace(digest(coverageBytes), digest(padded));
    assert.equal(Buffer.byteLength(patchedManifest), manifestBytes.length);
    await fs.writeFile(manifestPath, patchedManifest);
    const open = fs.open;
    t.mock.method(fs, 'open', (target, ...args) => {
      assert.notEqual(path.basename(target), '.rejected.lock', 'preflight must reject before writing');
      return open(target, ...args);
    });
    for (const confirmWrite of [false, true]) {
      await reject('scan', 'INPUT_TOO_LARGE', { confirmWrite, internalMessage: /proof bundle exceeds/ });
    }
  });
});

function isStagedManifest(target, name) {
  return typeof target === 'string' && path.basename(target) === 'manifest.json'
    && path.basename(path.dirname(target)).startsWith(`.${name}.`) && path.dirname(target).endsWith('.staging');
}

test('MCP scan proof rejects an unchecked handle while the requested pathname stays intact', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'linmas-mcp-scan-swap-'));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const root = path.join(await fs.realpath(parent), 'workspace');
  const sourceParent = path.join(root, 'input');
  const otherParent = path.join(path.dirname(root), 'other');
  await fs.mkdir(sourceParent, { recursive: true });
  await fs.mkdir(otherParent);
  const { scanRoot } = await makeScan(sourceParent);
  const { scanRoot: otherScan } = await makeScan(otherParent);
  const open = fs.open;
  let openedHandle;
  t.mock.method(fs, 'open', async (target, flags, ...args) => {
    if (target !== path.join(scanRoot, 'scan-manifest.json')) return open(target, flags, ...args);
    for (const flag of [fsConstants.O_NOFOLLOW, fsConstants.O_NONBLOCK]) {
      if (Number.isInteger(flag)) assert.equal(flags & flag, flag);
    }
    openedHandle = await open(path.join(otherScan, 'scan-manifest.json'), flags, ...args);
    t.mock.method(openedHandle, 'read', () => assert.fail('read from the substituted source'));
    return openedHandle;
  });
  const dispatch = createLinmasDispatcher();
  await assert.rejects(dispatch('linmas_proof_create', {
    workspace_root: root, source_path: 'input/scan', bundle_path: 'bundle', confirm_write: true,
    reviewer: { label: 'Fixture', principal: null }, findings: [], statement: 'Review remains required.'
  }), { toolCode: 'invalid_path', message: /changed before reading/ });
  assert.equal(openedHandle.fd, -1);
  await assert.rejects(fs.lstat(path.join(root, 'bundle')), { code: 'ENOENT' });
});

test('checks the listed artifact hash against the exact bytes imported', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'linmas-codex-scan-'));
  try {
    const { scanRoot } = await makeScan(root);
    for (const name of ['findings.json', 'coverage.json']) {
      const fsApi = { ...fs, async readFile(target) {
        const bytes = await fs.readFile(target);
        return target === path.join(scanRoot, name) ? Buffer.concat([bytes, Buffer.from('\n')]) : bytes;
      } };
      await assert.rejects(loadCodexSecurityEvidence(scanRoot, { fsApi }), /hash mismatch/i);
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('CLI proof create treats a directory without a scan manifest as input error 2', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'linmas-proof-no-manifest-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'scan'));
  await assert.rejects(runProof({ proofAction: 'create', proofSource: 'scan', proofBundle: 'bundle' }, { cwd: root }), {
    category: 'input', exitCode: 2, message: /scan-manifest\.json could not be read/
  });
  await assert.rejects(fs.lstat(path.join(root, 'bundle')), { code: 'ENOENT' });
});

test('F-004 rejects an additional sealed-scan artifact before any bundle is created', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'linmas-codex-extra-artifact-'));
  try {
    const { scanRoot } = await makeScan(root);
    const extraBytes = Buffer.from('synthetic extra evidence\n');
    await fs.writeFile(path.join(scanRoot, 'extra-evidence.txt'), extraBytes);
    const manifestPath = path.join(scanRoot, 'scan-manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    manifest.scan.artifacts.push({
      path: 'extra-evidence.txt', sha256: digest(extraBytes), mediaType: 'text/plain'
    });
    await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const answers = ['Synthetic reviewer', '4', 'More evidence is required.', 'Review remains required.', 'yes'];
    const io = { isTTY: true, stdout: { write() {} }, async readLine() { return answers.shift() ?? null; } };
    await assert.rejects(runProof({
      proofAction: 'create', proofSource: 'scan', proofBundle: 'bundle', proofErrors: [], signingKey: null
    }, { cwd: root, io }), /additional|noncanonical|unsupported/i);
    await assert.rejects(fs.lstat(path.join(root, 'bundle')), { code: 'ENOENT' });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
