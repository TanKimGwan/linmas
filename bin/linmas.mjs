#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgv } from '../src/cli/parse-args.mjs';
import { listSkills } from '../src/core/list-skills.mjs';
import { detectHosts } from '../src/core/detect-hosts.mjs';
import { readManifest, readScopedManifest } from '../src/core/manifest.mjs';
import { formatDoctorReport } from '../src/core/doctor.mjs';
import { formatOnboarding, inspectCodexCapability } from '../src/core/onboard.mjs';
import { selectSkills, selectTargets, planInstall, formatInstallPreview, formatInstallSummary, applyInstallPlan, promptForInstallChoices, promptForInstallTarget, promptForInstallConfirmation } from '../src/core/install-skills.mjs';
import { createTimestamp, resolveThroughSymlinks } from '../src/core/fs-utils.mjs';
import { planUninstall, formatUninstallPreview, applyUninstallPlan, promptForUninstallChoices, promptForUninstallTarget, promptForUninstallConfirmation } from '../src/core/uninstall-skills.mjs';
import { runReview } from '../src/review/run-review.mjs';
import { ReviewError } from '../src/review/errors.mjs';
import { createProviderRegistry } from '../src/providers/registry.mjs';
import { createHostRegistry } from '../src/hosts/registry.mjs';
import { claudeMcpDiagnosticCommand, claudeMcpLeftovers, claudeMcpStatus, claudeMcpTarget, installClaudeMcp, planClaudeMcpInstall, serializeClaudeMcpServer, uninstallClaudeMcp } from '../src/hosts/claude-mcp.mjs';
import { LINMAS_VERSION } from '../src/core/version.mjs';
import { USAGE_TEXT } from '../src/cli/usage.mjs';
import { terminalSafe, terminalSafeLines } from '../src/core/terminal-text.mjs';
import {
  applyScopedInstallPlan,
  applyScopedUninstallPlan,
  formatScopedDoctorReport,
  formatScopedInstallPreview,
  formatScopedUninstallPreview,
  planScopedInstall,
  planScopedUninstall,
  promptForScopedConfirmation,
  promptForScopedSelection,
  selectScopedSkills
} from '../src/core/scoped-skills.mjs';
import { loadPolicyPack } from '../src/policy/load-pack.mjs';
import { formatSecurityDelta, loadAndCompareCapsules } from '../src/review/compare-capsules.mjs';
import { runProof } from '../src/proof/run-proof.mjs';
import { ProofError } from '../src/proof/errors.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const modulePath = fileURLToPath(import.meta.url);

function scopedContext(scope, projectRoot, dependencies = {}) {
  const env = dependencies.env ?? process.env;
  const homedir = path.resolve(dependencies.homedir ?? os.homedir());
  const root = scope === 'project' ? path.resolve(projectRoot ?? dependencies.cwd ?? process.cwd()) : homedir;
  const registry = dependencies.hostRegistry
    ?? (dependencies.createHostRegistry ?? createHostRegistry)({ homedir, env });
  const targets = new Map([...registry].map(([host, adapter]) => {
    if (typeof adapter.resolveTarget !== 'function') throw new Error(`Host adapter ${host} cannot resolve scoped targets`);
    return [host, adapter.resolveTarget({ scope, projectRoot: root })];
  }));
  const detections = detectHosts({ env, homedir, registry, scope, projectRoot: root });
  return { env, homedir, root, registry, targets, detections };
}

function isInteractive(io) {
  return typeof io?.readLine === 'function' && io.isInteractive !== false;
}

function cancelled(message) {
  const error = new Error(message);
  error.exitCode = 130;
  return error;
}

async function requireScopedConfirmation(io, prompt, declineMessage) {
  const answer = await promptForScopedConfirmation(io, prompt);
  if (answer === null) throw cancelled('Operation cancelled at end of input.');
  if (!answer) throw new Error(declineMessage);
}

function formatScopedFailure(error) {
  const lines = [`Error: ${error.message}`];
  const reportedPaths = new Set();
  for (const detail of [...(error.rollbackErrors ?? []), ...(error.cleanupErrors ?? [])]) {
    const message = detail?.message ?? String(detail);
    const recoveryPath = detail?.recoveryPath;
    lines.push(`Recovery error: ${message}${recoveryPath ? ` (recovery data: ${recoveryPath})` : ''}`);
    if (recoveryPath) reportedPaths.add(recoveryPath);
  }
  for (const recoveryPath of error.recoveryPaths ?? []) {
    if (!reportedPaths.has(recoveryPath)) lines.push(`Recovery data retained at: ${recoveryPath}`);
  }
  return `${terminalSafeLines(lines)}\n`;
}

function quoteShellArgument(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function mcpTarget(scope, root, dependencies) {
  const env = dependencies.env ?? process.env;
  const homedir = path.resolve(dependencies.homedir ?? os.homedir());
  return claudeMcpTarget({ scope, root, env, homedir });
}

function previewClaudeMcp(io, target, action, server) {
  io.stdout.write(`Claude Code MCP (${action}): linmas, scope ${target.cliScope}, ${serializeClaudeMcpServer(server)}\n`);
}

function previewClaudeMcpInstall(io, target, readRecord) {
  try {
    const preview = planClaudeMcpInstall(target, rootDir, readRecord());
    previewClaudeMcp(io, target, preview.refresh ? 'refresh runtime if owned and unmodified' : 'register if available', preview.server);
    return preview;
  } catch (error) {
    io.stderr.write(`${terminalSafe(`Could not preview Claude Code MCP: ${error.message}`)}\n`);
    return { failed: true };
  }
}

function writeClaudeMcpWarning(io, location, message) {
  io.stderr.write(`Warning: MCP data retained at ${terminalSafe(location)}. ${terminalSafe(message)}\n`);
}

function writeClaudeMcpDiagnostic(io, target, server) {
  const command = claudeMcpDiagnosticCommand(target, server);
  if (command) io.stderr.write(`${terminalSafe(command)}\n`);
}

async function finishClaudeMcpInstall(args, io, dependencies, target, preview) {
  if (!preview) return 0;
  if (preview.failed) {
    io.stderr.write('Skills are installed. Claude Code MCP setup did not complete.\n');
    return args.assumeYes ? 1 : 0;
  }
  const confirmation = preview.refresh ? 'Refresh the previewed Linmas MCP runtime for Claude Code?'
    : 'Register the previewed Linmas MCP server with Claude Code?';
  if (!args.assumeYes && ((!isInteractive(io) && !io.allowPipedPrompts)
    || !await promptForScopedConfirmation(io, confirmation))) return 0;
  try {
    const status = installClaudeMcp(target, rootDir, preview, dependencies.claudeRunner, (manifest) => stillHasClaudeSkills(target, manifest),
      (location, message) => writeClaudeMcpWarning(io, location, message));
    switch (status) {
      case 'registered': io.stdout.write('Claude Code MCP registered.\n'); return 0;
      case 'already-registered': io.stdout.write('Claude Code MCP is already registered by Linmas.\n'); return 0;
      case 'refreshed': io.stdout.write('Claude Code MCP runtime refreshed at the same registered path. Restart Claude Code sessions to use it.\n'); return 0;
      case 'foreign': io.stderr.write('Claude Code MCP registration skipped. The existing linmas entry is not owned by this install.\n'); break;
      case 'foreign-runtime-retained': io.stderr.write('Claude Code MCP registration skipped. Preserved the foreign linmas entry and the managed runtime.\n'); break;
      case 'no-skills': io.stderr.write('Claude Code MCP registration skipped because no managed Claude skills remain in this scope.\n'); return 0;
      case 'preview-changed': io.stderr.write('Claude Code MCP setup changed after preview. Rerun linmas install to review it again.\n'); break;
      case 'missing-cli':
        io.stderr.write('Skills are installed. The claude binary on PATH was not found or could not be executed, so Claude Code MCP was not registered. Rerun linmas install after installing Claude Code or making its CLI work on PATH.\n');
        return 0;
      case 'configuration-unverified':
        io.stderr.write('Linmas could not verify which configuration Claude Code uses. The runtime and record were retained. Run `claude mcp get linmas` from your home with the same Claude configuration directory, then rerun linmas install.\n');
        break;
      case 'verification-failed':
        io.stderr.write(`${terminalSafe(`Claude Code MCP could not verify registration in ${target.configPath}. The runtime and record were retained. Check the configuration Claude Code uses for this scope, then rerun linmas install.`)}\n`);
        io.stderr.write('If the entry is absent, run this command directly to see Claude Code’s output:\n');
        writeClaudeMcpDiagnostic(io, target, preview.server);
        break;
      case 'registration-failed':
        io.stderr.write('Claude Code MCP was not registered. The runtime and record were retained. To see Claude Code’s error, run this registration command directly:\n');
        writeClaudeMcpDiagnostic(io, target, preview.server);
        break;
    }
  } catch (error) {
    io.stderr.write(`${terminalSafe(`Could not complete Claude Code MCP setup: ${error.message}`)}\n`);
  }
  io.stderr.write('Skills are installed. Claude Code MCP setup did not complete.\n');
  return 1;
}

function stillHasClaudeSkills(target, manifest, legacySkills) {
  if (manifest.skills.some((skill) => skill.attachments.some((entry) => entry.host === 'claude'))) return true;
  if (legacySkills !== undefined) return legacySkills;
  // Scoped and legacy global installs share one Claude user registration.
  if (target.scope !== 'global') return false;
  const manifestPath = path.join(target.env.CLAUDE_CONFIG_DIR || path.join(target.homedir, '.claude'), 'linmas-manifest.json');
  try {
    if (!fs.lstatSync(manifestPath).isFile()) throw new Error('Legacy Claude manifest is not a regular file.');
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  return readManifest(manifestPath, 'claude').skills.length > 0;
}

function mcpCleanupRecord(io, readRecord) {
  try { return readRecord(); }
  catch {
    io.stderr.write('Warning: Could not read Claude MCP ownership metadata. MCP cleanup skipped. The registration and runtime were preserved.\n');
    return null;
  }
}

function finishClaudeMcpUninstall(io, dependencies, target, record, legacySkill) {
  if (!record) return 0;
  const retry = legacySkill
    ? `Retry with linmas uninstall --skill ${quoteShellArgument(legacySkill)} --agent claude --scope global --yes`
    : 'Retry the same Linmas uninstall.';
  try {
    const status = uninstallClaudeMcp(target, record, dependencies.claudeRunner,
      (manifest) => mcpCleanupRecord(io, () => stillHasClaudeSkills(target, manifest)) ?? true,
      (location, message) => writeClaudeMcpWarning(io, location, message));
    if (status === 'unchanged') return 0;
    if (status === 'removed') io.stdout.write('Claude Code MCP cleanup completed.\n');
    if (status === 'foreign') io.stderr.write('Claude Code MCP cleanup skipped. Preserved the foreign linmas entry and the runtime.\n');
    if (status === 'configuration-mismatch') io.stderr.write('Claude Code MCP cleanup skipped. The manifest record or target location changed. The runtime was preserved.\n');
    if (status === 'absence-missing-cli' || status === 'verification-failed') {
      const reason = status === 'absence-missing-cli' ? 'The claude binary was not found' : 'Claude did not confirm absence in its effective configuration';
      io.stderr.write(`${terminalSafe(`Claude Code MCP cleanup could not verify that linmas is absent from scope ${target.cliScope}. ${reason}. The runtime and record were retained. Restore access to Claude Code, locate the entry in the effective configuration, and remove it only if it is yours to remove. ${retry}`)}\n`);
      writeClaudeMcpDiagnostic(io, target);
    }
    if (status === 'missing-cli') io.stderr.write(`${terminalSafe(`Claude Code MCP is still registered. Install Claude Code or add its directory to PATH. ${retry}`)}\n`);
    if (status === 'removal-failed' || status === 'removal-interrupted') {
      io.stderr.write(status === 'removal-failed' ? 'Claude Code MCP is still registered. ' : 'Claude Code MCP removal was interrupted. ');
      io.stderr.write('The runtime and record were retained. To see Claude Code’s error, run this removal command directly after confirming the entry is still owned by Linmas:\n');
      writeClaudeMcpDiagnostic(io, target);
      io.stderr.write(`${terminalSafe(retry)}\n`);
    }
    return status === 'removed' ? 0 : 1;
  } catch (error) {
    io.stderr.write(`${terminalSafe(`Could not complete Claude Code MCP cleanup: ${error.message}`)}\n`);
    if (legacySkill) io.stderr.write(`${terminalSafe(retry)}\n`);
    return 1;
  }
}

function writeScopedNextSteps(io, plan) {
  const scopeArgs = plan.scope === 'project' ? `--scope project --project ${quoteShellArgument(plan.scopeRoot)}` : '--scope global';
  const agentArgs = plan.agents.map((agent) => `--agent ${agent}`).join(' ');
  const skillArgs = plan.selectedIds.length === listSkills(rootDir).length
    ? '--all'
    : plan.selectedIds.map((skill) => `--skill ${skill}`).join(' ');
  io.stdout.write(`${terminalSafe(`Next: linmas doctor ${scopeArgs}`)}\n`);
  io.stdout.write(`${terminalSafe(`Next: linmas uninstall ${skillArgs} ${agentArgs} ${scopeArgs}`)}\n`);
  io.stdout.write('Start a new session in the selected harness to refresh skill discovery.\n');
}

async function chooseScope(args, io, dependencies) {
  if (args.scope) return args.scope;
  if (!isInteractive(io)) throw new Error('Non-interactive install requires --scope project|global (or --project <path>).');
  const selected = await promptForScopedSelection(io, 'Choose installation scope:', [
    { value: 'project', label: `Project — ${path.resolve(args.projectPath ?? dependencies.cwd ?? process.cwd())}` },
    { value: 'global', label: `Global — ${path.resolve(dependencies.homedir ?? os.homedir())}` }
  ]);
  if (!selected?.length) throw cancelled('Install cancelled before writing files.');
  return selected[0];
}

async function runScopedInstall(args, io, dependencies) {
  const projectRoot = path.resolve(args.projectPath ?? dependencies.cwd ?? process.cwd());
  const env = dependencies.env ?? process.env;
  const homedir = path.resolve(dependencies.homedir ?? os.homedir());
  const registry = dependencies.hostRegistry
    ?? (dependencies.createHostRegistry ?? createHostRegistry)({ homedir, env });
  const skills = listSkills(rootDir);
  let selectedSkills;
  if (args.installAll) selectedSkills = skills;
  else if (args.skillNames?.length) selectedSkills = selectScopedSkills(skills, { skillNames: args.skillNames });
  else if (args.skillName) selectedSkills = selectScopedSkills(skills, { skillNames: [args.skillName] });
  else {
    if (!isInteractive(io)) throw new Error('Non-interactive install requires --skill <id> or --all.');
    const chosen = await promptForScopedSelection(io, 'Choose skills to install:', skills.map((skill) => ({
      value: skill.name, label: `${skill.name} — ${skill.description}`
    })), { allowAll: true, multiple: true });
    if (!chosen?.length) throw cancelled('Install cancelled before writing files.');
    selectedSkills = selectScopedSkills(skills, { skillNames: chosen });
  }

  let agents = args.agents ?? [];
  if (!agents.length) {
    if (!isInteractive(io)) throw new Error('Non-interactive install requires --agent claude|codex.');
    const chosen = await promptForScopedSelection(io, 'Choose host integrations:', [...registry].map(([host, adapter]) => {
      const projectTarget = adapter.resolveTarget({ scope: 'project', projectRoot });
      const globalTarget = adapter.resolveTarget({ scope: 'global', projectRoot });
      const projectStatus = adapter.detect({ env, scope: 'project', projectRoot }).status;
      const globalStatus = adapter.detect({ env, scope: 'global', projectRoot }).status;
      const label = host === 'claude' ? 'Claude Code' : host === 'codex' ? 'Codex' : host;
      return {
        value: host,
        label: `${label} — project ${projectStatus}: ${projectTarget.installRoot}; global ${globalStatus}: ${globalTarget.installRoot}`
      };
    }), { multiple: true });
    if (!chosen?.length) throw cancelled('Install cancelled before writing files.');
    agents = chosen;
  }
  agents = [...new Set(agents.map((agent) => agent === 'claude-code' ? 'claude' : agent))];

  const scope = await chooseScope(args, io, dependencies);
  const context = scopedContext(scope, projectRoot, { ...dependencies, hostRegistry: registry });
  const { root, targets } = context;
  for (const agent of agents) {
    const adapter = registry.get(agent);
    if (!adapter) throw new Error(`Unknown install agent: ${agent}`);
    const capability = adapter.validateTarget({ scope, projectRoot: root });
    if (!capability.writable) throw new Error(`${agent} target is not safely writable: ${capability.reason}`);
  }

  let method = args.method;
  if (!method) {
    if (!isInteractive(io)) throw new Error('Non-interactive install requires --method symlink|copy.');
    const chosen = await promptForScopedSelection(io, 'Choose installation method:', [
      { value: 'symlink', label: 'Symlink (recommended; shared durable copy)' },
      { value: 'copy', label: 'Copy (independent files at each destination)' }
    ]);
    if (!chosen?.length) throw cancelled('Install cancelled before writing files.');
    method = chosen[0];
  }

  const manifestPath = path.join(root, '.agents', 'linmas-manifest.json');
  const manifest = readScopedManifest(manifestPath, scope, LINMAS_VERSION);
  let plan = planScopedInstall({ skills: selectedSkills, agents, targets, scope, scopeRoot: root, manifest, method, dryRun: args.dryRun });
  const mcp = agents.includes('claude') && !args.noMcp ? mcpTarget(scope, root, dependencies) : null;
  io.stdout.write(formatScopedInstallPreview(plan));
  const mcpPreview = mcp && previewClaudeMcpInstall(io, mcp, () => manifest.claudeMcp);
  if (args.dryRun) return 0;
  if (plan.noOp) {
    io.stdout.write('Installation already matches the selected skills and targets.\n');
    return await finishClaudeMcpInstall(args, io, dependencies, mcp, mcpPreview);
  }
  if (!isInteractive(io) && !args.assumeYes) throw new Error('Non-interactive install requires --yes after a complete preview.');

  let allowReplaceUnmanaged = false;
  let allowReplaceModified = false;
  const conflictKinds = new Set(plan.conflicts.map((conflict) => conflict.kind));
  if (conflictKinds.size && args.assumeYes) throw new Error('Unmanaged or modified content requires an interactive backup confirmation; --yes will not replace it.');
  if (conflictKinds.size && !isInteractive(io)) throw new Error('Conflicts require interactive confirmation; remove them or run an interactive install.');
  if (conflictKinds.has('unmanaged')) {
    await requireScopedConfirmation(io, 'Back up and replace unmanaged files?', 'Install cancelled; unmanaged files were preserved.');
    allowReplaceUnmanaged = true;
  }
  if (conflictKinds.has('modified')) {
    await requireScopedConfirmation(io, 'Back up and replace locally modified managed files?', 'Install cancelled; locally modified files were preserved.');
    allowReplaceModified = true;
  }
  if (!args.assumeYes) await requireScopedConfirmation(io, 'Install the previewed skills?', 'Install cancelled before writing files.');

  try {
    const result = applyScopedInstallPlan(plan, { allowReplaceUnmanaged, allowReplaceModified });
    io.stdout.write(result.status === 'NO_OP' ? 'Installation already matches the selected skills and targets.\n' : 'Install completed.\n');
    for (const backupPath of result.retainedBackups ?? []) io.stdout.write(`Backup retained at: ${terminalSafe(backupPath)}\n`);
    for (const warning of result.cleanupWarnings) io.stderr.write(`Warning: cleanup retained at ${terminalSafe(warning.path)}: ${terminalSafe(warning.message)}\n`);
    const code = await finishClaudeMcpInstall(args, io, dependencies, mcp, mcpPreview);
    writeScopedNextSteps(io, plan);
    return code;
  } catch (error) {
    const recoveryIncomplete = error.rollbackErrors?.length || error.cleanupErrors?.length || error.recoveryPaths?.length;
    if (error.code === 'LINMAS_SYMLINK_UNAVAILABLE' && !recoveryIncomplete && isInteractive(io) && !args.assumeYes) {
      io.stderr.write('Symlink creation is unavailable. Review and confirm a new copy plan.\n');
      const freshManifest = readScopedManifest(manifestPath, scope, LINMAS_VERSION);
      plan = planScopedInstall({ skills: selectedSkills, agents, targets, scope, scopeRoot: root, manifest: freshManifest, method: 'copy' });
      io.stdout.write(formatScopedInstallPreview(plan));
      if (plan.conflicts.length) throw new Error('The copy fallback has conflicts; no automatic fallback was applied.');
      await requireScopedConfirmation(io, 'Install the new copy preview?', 'Copy fallback cancelled; previous installation was restored.');
      const result = applyScopedInstallPlan(plan);
      io.stdout.write('Install completed using copy.\n');
      for (const backupPath of result.retainedBackups ?? []) io.stdout.write(`Backup retained at: ${terminalSafe(backupPath)}\n`);
      for (const warning of result.cleanupWarnings) io.stderr.write(`Warning: cleanup retained at ${terminalSafe(warning.path)}: ${terminalSafe(warning.message)}\n`);
      const code = await finishClaudeMcpInstall(args, io, dependencies, mcp, mcpPreview);
      writeScopedNextSteps(io, plan);
      return code;
    }
    if (error.installMethod === 'symlink' || error.code === 'LINMAS_SYMLINK_UNAVAILABLE') error.message += '; use --method copy.';
    throw error;
  }
}

async function runScopedUninstall(args, io, dependencies) {
  const scope = await chooseScope(args, io, dependencies);
  const projectRoot = path.resolve(args.projectPath ?? dependencies.cwd ?? process.cwd());
  const context = scopedContext(scope, projectRoot, dependencies);
  const { root, registry, targets } = context;
  const agents = args.agents?.length ? args.agents : isInteractive(io)
    ? await promptForScopedSelection(io, 'Choose host integrations to remove:', [
      { value: 'claude', label: `Claude — ${targets.get('claude').installRoot}` },
      { value: 'codex', label: `Codex — ${targets.get('codex').installRoot}` }
    ])
    : [];
  if (!agents?.length) throw cancelled('Uninstall cancelled before writing files.');
  for (const agent of agents) if (!registry.has(agent === 'claude-code' ? 'claude' : agent)) throw new Error(`Unknown uninstall agent: ${agent}`);
  const manifestPath = path.join(root, '.agents', 'linmas-manifest.json');
  const manifest = readScopedManifest(manifestPath, scope, LINMAS_VERSION);
  const skillNames = args.skillNames?.length ? args.skillNames : args.skillName ? [args.skillName] : [];
  const mcp = mcpTarget(scope, root, dependencies);
  const isClaude = (agent) => agent === 'claude' || agent === 'claude-code';
  const allowMissingSkills = Boolean(skillNames.length && agents.some(isClaude) && manifest.claudeMcp
    && mcpCleanupRecord(io, () => !stillHasClaudeSkills(mcp, manifest)));
  const plan = planScopedUninstall({ manifest, targets, scope, scopeRoot: root, skillNames, agents, uninstallAll: args.installAll, allowMissingSkills });
  const record = agents.some(isClaude) && manifest.claudeMcp
    ? mcpCleanupRecord(io, () => !stillHasClaudeSkills(mcp, plan.nextManifest) && manifest.claudeMcp) : null;
  io.stdout.write(formatScopedUninstallPreview(plan));
  if (record) previewClaudeMcp(io, mcp, 'remove if owned', record.server);
  if (args.dryRun) return 0;
  if (plan.noOp && !record) {
    io.stdout.write('No managed files needed removal.\n');
    return 0;
  }
  if (!isInteractive(io) && !args.assumeYes) throw new Error('Non-interactive uninstall requires --yes after a complete preview.');
  if (!args.assumeYes) await requireScopedConfirmation(io, record ? 'Remove the previewed attachments and managed Claude Code MCP?' : 'Remove the previewed managed attachments?', 'Uninstall cancelled; files were preserved.');
  const result = applyScopedUninstallPlan(plan);
  io.stdout.write(result.status === 'NO_OP' ? 'No managed files needed removal.\n' : 'Uninstall completed.\n');
  for (const backupPath of result.retainedBackups ?? []) io.stdout.write(`Backup retained at: ${terminalSafe(backupPath)}\n`);
  for (const warning of result.cleanupWarnings ?? []) io.stderr.write(`Warning: backup retained at ${terminalSafe(warning.path)}: ${terminalSafe(warning.message)}\n`);
  return finishClaudeMcpUninstall(io, dependencies, mcp, record);
}

function writeClaudeMcpDoctor(io, target, record, label, runner, showEmpty = true) {
  const status = claudeMcpStatus(target, record, rootDir, runner);
  if (showEmpty || status !== 'no registration recorded') io.stdout.write(`- ${label}: ${terminalSafe(status)}\n`);
  try {
    for (const leftover of claudeMcpLeftovers(target, record)) io.stdout.write(`- ${label}: ${terminalSafe(leftover)}\n`);
  } catch (error) {
    io.stdout.write(`- ${label}: ${terminalSafe(`Could not scan MCP staging paths: ${error.message}`)}\n`);
  }
}

function runScopedDoctor(args, io, dependencies) {
  const scope = args.scope;
  const projectRoot = path.resolve(args.projectPath ?? dependencies.cwd ?? process.cwd());
  const { root, targets, env, homedir } = scopedContext(scope, projectRoot, dependencies);
  const manifestPath = path.join(root, '.agents', 'linmas-manifest.json');
  const manifest = readScopedManifest(manifestPath, scope, LINMAS_VERSION);
  const legacyRoots = scope === 'project'
    ? [path.join(root, '.claude', 'skills'), path.join(root, '.codex', 'skills')]
    : [path.join(env.CLAUDE_CONFIG_DIR || path.join(homedir, '.claude'), 'skills'), path.join(env.CODEX_HOME || path.join(homedir, '.codex'), 'skills')];
  io.stdout.write(formatScopedDoctorReport({ manifest, targets, scope, scopeRoot: root, legacyRoots }));
  writeClaudeMcpDoctor(io, mcpTarget(scope, root, dependencies), manifest.claudeMcp, 'claude MCP', dependencies.claudeRunner);
  return 0;
}

export async function run(argv, io = process, dependencies = {}) {
  let args;
  try {
    args = parseArgv(argv);
  } catch (error) {
    io.stderr.write(`Error: ${terminalSafe(error.message)}\n`);
    return 2;
  }
  if (args.command === 'help') {
    io.stdout.write(USAGE_TEXT);
    return 0;
  }
  if (args.command === 'version') {
    io.stdout.write(`${LINMAS_VERSION}\n`);
    return 0;
  }
  let hostRegistry;
  const env = dependencies.env ?? process.env;
  const homedir = path.resolve(dependencies.homedir ?? os.homedir());
  const getDetections = (options = {}) => detectHosts({
    env,
    homedir,
    registry: hostRegistry ||= dependencies.hostRegistry || (dependencies.createHostRegistry ?? createHostRegistry)({ homedir, env }),
    ...options
  });

  if (args.command === 'list') {
    const skills = listSkills(rootDir);
    io.stdout.write('Available Linmas skills:\n');
    for (const skill of skills) {
      io.stdout.write(`- ${terminalSafe(skill.name)} — ${terminalSafe(skill.description)}\n`);
    }
    return 0;
  }

  if (args.command === 'detect') {
    const detections = getDetections();
    for (const detection of detections) {
      io.stdout.write(`${terminalSafe(detection.host)}: ${terminalSafe(detection.status)}\n`);
      io.stdout.write(`  reason: ${terminalSafe(detection.reason)}\n`);
      io.stdout.write(`  target: ${terminalSafe(detection.installRoot)}\n`);
      io.stdout.write(`  writable: ${terminalSafe(detection.writable)}\n`);
    }
    return 0;
  }

  if (args.command === 'doctor' && args.scope) {
    try { return runScopedDoctor(args, io, dependencies); }
    catch (error) {
      io.stderr.write(`Error: ${terminalSafe(error.message)}\n`);
      return 1;
    }
  }

  if (args.command === 'doctor' || args.command === 'onboard') {
    const detections = getDetections();
    const manifests = [];
    const manifestErrors = [];
    for (const item of detections) {
      try {
        manifests.push(readManifest(item.manifestPath, item.host));
      } catch {
        manifestErrors.push({
          host: item.host,
          reason: 'manifest could not be parsed or validated'
        });
      }
    }

    if (args.command === 'doctor') {
      io.stdout.write(formatDoctorReport(detections, manifests, new Set(), manifestErrors));
      const projectRoot = path.resolve(dependencies.cwd ?? process.cwd());
      const sameRoot = resolveThroughSymlinks(homedir) === resolveThroughSymlinks(projectRoot);
      const roots = [['global', homedir]];
      if (!sameRoot) roots.push(['project', projectRoot]);
      for (const [scope, root] of roots) {
        try {
          const manifestPath = path.join(root, '.agents', 'linmas-manifest.json');
          let manifest;
          try { manifest = readScopedManifest(manifestPath, scope); }
          catch (error) {
            if (!sameRoot) throw error;
            manifest = readScopedManifest(manifestPath, 'project');
          }
          const { scope: recordedScope, claudeMcp } = manifest;
          let target = mcpTarget(recordedScope, root, dependencies);
          if (sameRoot && recordedScope === 'project') {
            const project = mcpTarget(recordedScope, projectRoot, dependencies);
            if (project.serverPath === claudeMcp?.server.args[0]) target = project;
          }
          writeClaudeMcpDoctor(io, target, claudeMcp, `claude MCP (${recordedScope})`, dependencies.claudeRunner, false);
        } catch {
          io.stdout.write(`- claude MCP (${scope}): could not check scoped manifest\n`);
        }
      }
      return manifestErrors.length > 0 ? 1 : 0;
    }

    const skills = listSkills(rootDir);
    const providerRegistry = dependencies.providerRegistry
      || (dependencies.createProviderRegistry ?? createProviderRegistry)();
    const capability = await inspectCodexCapability(providerRegistry);
    io.stdout.write(formatOnboarding(detections, skills, manifests, capability, manifestErrors));
    return 0;
  }

  if (args.command === 'review') {
    try {
      if (args.reviewAction === 'compare') {
        const delta = await loadAndCompareCapsules(args.compareBefore, args.compareAfter);
        io.stdout.write(formatSecurityDelta(delta, { output: args.output }));
        return 0;
      }
      const result = await runReview(args, {
        io,
        rootDir,
        providerRegistry: dependencies.providerRegistry || createProviderRegistry(),
        loadPolicy: loadPolicyPack
      });
      io.stdout.write(result.output);
      return result.exitCode;
    } catch (error) {
      // Review errors can quote capsule, policy, or provider values; never print raw control characters.
      io.stderr.write(`Error: ${terminalSafe(error.message)}\n`);
      return error instanceof ReviewError ? error.exitCode : 1;
    }
  }

  if (args.command === 'proof') {
    try {
      await runProof(args, { io });
      return 0;
    } catch (error) {
      // Proof errors can quote untrusted manifest paths; never print raw control characters.
      io.stderr.write(`Error: ${terminalSafe(error.message)}\n`);
      return error instanceof ProofError ? error.exitCode : 1;
    }
  }

  if (args.command === 'install') {
    try {
      if (args.managedInstall) return await runScopedInstall(args, io, dependencies);
      const detections = getDetections();
      const skills = listSkills(rootDir);
      const manifests = detections.map((item) => readManifest(item.manifestPath, item.host));

      const selectedSkills = selectSkills(skills, args);

      const targetChoice = await promptForInstallTarget(io, detections);
      const selectedTargets = selectTargets(detections, targetChoice);

      const existingPaths = new Set();
      for (const target of selectedTargets) {
        for (const skill of selectedSkills) {
          const dest = path.join(target.installRoot, skill.name);
          if (fs.existsSync(dest)) {
            existingPaths.add(dest);
          }
        }
      }

      const timestamp = createTimestamp();
      const plan = planInstall({
        skills: selectedSkills,
        targets: selectedTargets,
        manifests,
        existingPaths,
        timestamp,
        dryRun: args.dryRun
      });

      io.stdout.write(formatInstallPreview(plan));
      const mcp = selectedTargets.some((target) => target.host === 'claude') && !args.noMcp
        ? mcpTarget('global', homedir, dependencies) : null;
      const mcpPreview = mcp && previewClaudeMcpInstall(io, mcp,
        () => readScopedManifest(path.join(homedir, '.agents', 'linmas-manifest.json'), 'global').claudeMcp);
      if (args.dryRun) return 0;

      const hasManagedConflicts = plan.some((item) => item.existingState === 'managed');
      const hasUnmanagedConflicts = plan.some((item) => item.existingState === 'unmanaged');

      const { confirm, allowReplaceUnmanaged, allowReplaceManaged } = await promptForInstallConfirmation(
        io,
        { hasManagedConflicts, hasUnmanagedConflicts }
      );

      // Check if we attempted to replace conflict fields without permission
      if (hasManagedConflicts && !allowReplaceManaged) {
        throw new Error('Install aborted due to managed skill conflicts.');
      }
      if (hasUnmanagedConflicts && !allowReplaceUnmanaged) {
        throw new Error('Install aborted due to unmanaged conflicts.');
      }
      if (!confirm) {
        throw new Error('Install cancelled by user.');
      }

      const manifestMap = new Map(manifests.map((manifest) => [manifest.host, manifest]));
      const manifestPathByHost = new Map(detections.map((item) => [item.host, item.manifestPath]));
      applyInstallPlan(plan, manifestMap, manifestPathByHost);
      io.stdout.write(formatInstallSummary(plan));
      return await finishClaudeMcpInstall(args, io, dependencies, mcp, mcpPreview);
    } catch (e) {
      io.stderr.write(args.managedInstall ? formatScopedFailure(e) : `Error: ${terminalSafe(e.message)}\n`);
      return e.exitCode === 130 ? 130 : 1;
    }
  }

  if (args.command === 'uninstall') {
    try {
      if (args.managedUninstall) return await runScopedUninstall(args, io, dependencies);
      const detections = getDetections();
      const manifests = detections.map((item) => readManifest(item.manifestPath, item.host));
      const fullPlan = planUninstall({
        manifests,
        detections,
        skillName: args.skillName,
        uninstallAll: args.installAll
      });

      const selectedHosts = await promptForUninstallTarget(io, fullPlan);
      const plan = fullPlan.filter((item) => selectedHosts.includes(item.host));

      io.stdout.write(formatUninstallPreview(plan));
      const mcp = mcpTarget('global', homedir, dependencies);
      let record;
      if (selectedHosts.includes('claude')) {
        record = mcpCleanupRecord(io, () => {
          const scoped = readScopedManifest(path.join(homedir, '.agents', 'linmas-manifest.json'), 'global');
          const legacySkills = manifests.find((manifest) => manifest.host === 'claude').skills;
          const remainingLegacy = legacySkills.some((skill) => !plan.some((item) => item.host === 'claude' && item.skillName === skill.name));
          return scoped.claudeMcp && !stillHasClaudeSkills(mcp, scoped, remainingLegacy) ? scoped.claudeMcp : null;
        });
      }
      if (record) previewClaudeMcp(io, mcp, 'remove if owned', record.server);
      if (args.dryRun) return 0;

      const confirm = await promptForUninstallConfirmation(io);
      if (!confirm) {
        throw new Error('Uninstall cancelled by user.');
      }

      const manifestMap = new Map(manifests.map((manifest) => [manifest.host, manifest]));
      const manifestPathByHost = new Map(detections.map((item) => [item.host, item.manifestPath]));
      applyUninstallPlan(plan, manifestMap, manifestPathByHost);
      io.stdout.write('Uninstall completed.\n');
      return finishClaudeMcpUninstall(io, dependencies, mcp, record, plan.find((item) => item.host === 'claude')?.skillName);
    } catch (e) {
      io.stderr.write(args.managedUninstall ? formatScopedFailure(e) : `Error: ${terminalSafe(e.message)}\n`);
      return e.exitCode === 130 ? 130 : 1;
    }
  }

  io.stderr.write(`Unknown command: ${terminalSafe(args.command)}\n`);
  return 1;
}

function isMainModule() {
  if (!process.argv[1]) {
    return false;
  }

  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(modulePath);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(modulePath);
  }
}

export function createProcessIO(proc) {
  const rl = readline.createInterface({
    input: proc.stdin,
    crlfDelay: Infinity
  });
  // Complete lines are queued as they arrive so that input typed ahead of a
  // consent prompt can be discarded (see discardPendingInput).
  const queued = [];
  const waiting = [];
  let ended = false;
  let interrupted = false;
  rl.on('line', (line) => {
    const waiter = waiting.shift();
    if (waiter) waiter(line);
    else queued.push(line);
  });
  rl.on('close', () => {
    ended = true;
    for (const waiter of waiting.splice(0)) waiter(null);
  });
  rl.on('SIGINT', () => { interrupted = true; rl.close(); });

  return {
    ...proc,
    isInteractive: Boolean(proc.stdin.isTTY && proc.stdout.isTTY),
    allowPipedPrompts: true,
    async readLine() {
      const value = queued.length ? queued.shift() : ended ? null : await new Promise((resolve) => waiting.push(resolve));
      if (interrupted) throw cancelled('Operation cancelled by Ctrl-C.');
      return value;
    },
    // Drops complete lines received before a consent prompt. Two setImmediate
    // turns guarantee a full poll phase, so input already readable on stdin is
    // delivered and dropped too. Characters still in the terminal's line buffer
    // (typed without Enter) are not visible to the process yet and will join the
    // answer typed after the prompt; the kernel buffer cannot be flushed from Node.
    async discardPendingInput() {
      for (let turn = 0; turn < 2; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      queued.length = 0;
    },
    close() {
      rl.close();
    }
  };
}

if (isMainModule()) {
  const io = createProcessIO(process);
  const code = await run(process.argv, io);
  io.close();
  process.exit(code);
}
