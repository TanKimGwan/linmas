#!/usr/bin/env node
import fs from 'node:fs/promises';
import { constants as fsConstants, realpathSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { fileURLToPath } from 'node:url';

import { fingerprintReviewInput, buildReviewCapsule } from '../src/review/build-capsule.mjs';
import { compareReviewCapsules } from '../src/review/compare-capsules.mjs';
import { prepareReview } from '../src/review/prepare-review.mjs';
import { preflightCapsuleDestination, writeReviewCapsule } from '../src/review/write-capsule.mjs';
import { validateReviewCapsule } from '../src/review/validate-capsule.mjs';
import { evaluatePolicy } from '../src/policy/evaluate-policy.mjs';
import { loadPolicyPack } from '../src/policy/load-pack.mjs';
import { ProofError } from '../src/proof/errors.mjs';
import { loadCodexSecurityEvidence } from '../src/proof/load-codex-scan.mjs';
import { loadCapsuleEvidence, sha256 } from '../src/proof/load-evidence.mjs';
import { assertReceiptFindingsMatchSource, buildDecisionReceipt } from '../src/proof/validate-receipt.mjs';
import { verifyProofBundle } from '../src/proof/verify-bundle.mjs';
import { unsignedProofBundleSize, writeProofBundle } from '../src/proof/write-bundle.mjs';
import { normalizeProviderResponse } from '../src/review/normalize-response.mjs';
import { toPublicReviewError } from '../src/review/public-error.mjs';
import { prepareProviderExecution, createProviderRegistry } from '../src/providers/registry.mjs';
import { PUBLIC_SKILL_IDS, SPECIALIST_IDENTIFIERS, resolveSkill } from '../src/core/skill-catalog.mjs';
import { LINMAS_VERSION } from '../src/core/version.mjs';

export const SERVER_NAME = 'linmas';
export const SERVER_VERSION = LINMAS_VERSION;
export const MAX_INPUT_BYTES = 64 * 1024;
export const MAX_PATH_LENGTH = 512;
export const MAX_OUTPUT_BYTES = 256 * 1024;
export const MAX_MCP_LINE_BYTES = 512 * 1024;
export const MAX_ARGUMENT_BYTES = MAX_MCP_LINE_BYTES;
export const MAX_CAPSULE_BYTES = 2 * 1024 * 1024;
export const MAX_PROOF_TREE_BYTES = 32 * 1024 * 1024;
export const TOOL_TIMEOUTS = Object.freeze({
  read: { defaultMs: 30_000, maxMs: 60_000 },
  write: { defaultMs: 60_000, maxMs: 120_000 },
  transmit: { defaultMs: 120_000, maxMs: 180_000 }
});
export const ELICITATION_TIMEOUT_MS = 120_000;
const MAX_REVIEW_REFERENCES = 64;
const TRANSMISSION_STATES = Object.freeze(['not-attempted', 'attempted', 'response-received', 'normalized', 'capsule-written']);

const SPECIALIST_SKILL_IDS = Object.freeze(
  PUBLIC_SKILL_IDS.filter((skillId) => skillId !== 'linmas-security-domain-router')
);
const POLICY_IDS = Object.freeze(['baseline-appsec', 'cloud-change', 'release-security']);
const PROVIDER_IDS = Object.freeze(['claude', 'codex']);
const PROTOCOL_VERSION = '2025-11-25';
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BROAD_ROOTS = new Set(['/home', '/tmp', '/var', '/etc', '/usr', '/opt']);

const TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'linmas_review_decide',
    title: 'Record Linmas Human Review Decision',
    description: 'Ask for and record a bounded human disposition after findings are available. This never approves a review or bypasses transmission and write consent. reviewInteraction.elicitationConfirmed is true only when a person accepted the MCP form with a disposition; a text_fallback decision is supplied by the caller and is not confirmed as a human answer.',
    kind: 'read',
    inputSchema: commonSchema({
      required: ['workspace_root', 'review_handle', 'capsule_digest'],
      properties: {
        review_handle: boundedStringSchema(64),
        capsule_digest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        decision: {
          type: 'object',
          additionalProperties: false,
          required: ['disposition'],
          properties: {
            disposition: { type: 'string', enum: ['fix_requested', 'continue_with_note', 'manual_review_required', 'custom_instruction'] },
            risk_acknowledged: { type: 'boolean' },
            rationale: boundedStringSchema(4096),
            custom_instruction: boundedStringSchema(4096)
          }
        }
      }
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: 'linmas_review_prepare',
    title: 'Prepare Linmas Review',
    description: 'Prepare a bounded offline review request and specialist recommendation. This never calls a provider or writes files.',
    kind: 'read',
    inputSchema: inputSchema({
      input: true,
      specialist: true
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'linmas_review_compare',
    title: 'Compare Linmas Review Capsules',
    description: 'Validate and compare two local review capsules. Absence of a finding is not remediation proof.',
    kind: 'read',
    inputSchema: commonSchema({
      required: ['workspace_root', 'before_capsule_path', 'after_capsule_path'],
      properties: {
        before_capsule_path: relativePathSchema('Capsule produced before the change.'),
        after_capsule_path: relativePathSchema('Capsule produced after the change.')
      }
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'linmas_policy_evaluate',
    title: 'Evaluate Linmas Policy',
    description: 'Evaluate a local policy pack against a validated review capsule. This is a deterministic decision, not approval or certification.',
    kind: 'read',
    inputSchema: commonSchema({
      required: ['workspace_root', 'capsule_path'],
      properties: {
        capsule_path: relativePathSchema('Validated review capsule to evaluate.'),
        policy_id: { type: 'string', enum: POLICY_IDS },
        policy_path: relativePathSchema('Optional custom policy JSON; use exactly one of policy_id or policy_path.')
      },
      oneOf: [
        { required: ['policy_id'], not: { required: ['policy_path'] } },
        { required: ['policy_path'], not: { required: ['policy_id'] } }
      ]
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'linmas_proof_verify',
    title: 'Verify Linmas Proof Bundle',
    description: 'Verify local Proof Chain integrity, signature classification, source binding, and the mandatory human-review boundary.',
    kind: 'read',
    inputSchema: commonSchema({
      required: ['workspace_root', 'bundle_path'],
      properties: {
        bundle_path: relativePathSchema('Proof bundle directory to verify.'),
        allowed_signers_path: relativePathSchema('Optional local allowed-signers file for trusted signature classification.')
      }
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'linmas_proof_create',
    title: 'Create Linmas Proof Bundle',
    description: 'Create an immutable local Proof Chain bundle from validated evidence after explicit write confirmation. Keep the workspace and destination parent stable during the call. It never claims proof of impact.',
    kind: 'write',
    inputSchema: commonSchema({
      required: ['workspace_root', 'source_path', 'bundle_path', 'reviewer', 'findings', 'statement', 'confirm_write'],
      properties: {
        source_path: relativePathSchema('Capsule or sealed Codex Security scan used as evidence.'),
        bundle_path: relativePathSchema('New output directory. Existing targets are rejected.'),
        reviewer: reviewerSchema(),
        findings: {
          type: 'array',
          minItems: 0,
          maxItems: 256,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'disposition', 'rationale'],
            properties: {
              id: boundedStringSchema(16 * 1024),
              disposition: { enum: ['remediation-required', 'accepted-risk', 'false-positive', 'needs-more-evidence'] },
              rationale: boundedStringSchema(16 * 1024)
            }
          }
        },
        statement: boundedStringSchema(16 * 1024),
        confirm_write: { type: 'boolean' }
      }
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: 'linmas_review_execute',
    title: 'Execute Linmas Provider Review',
    description: 'Execute a provider-backed review only after explicit transmission consent. The returned review remains advisory and requires human review.',
    kind: 'transmit',
    inputSchema: commonSchema({
      required: ['workspace_root', 'skill_name', 'provider', 'confirm_transmission'],
      properties: {
        input_text: boundedStringSchema(MAX_INPUT_BYTES),
        input_path: relativePathSchema('Local input file to send after explicit consent.'),
        skill_name: { type: 'string', enum: SPECIALIST_IDENTIFIERS },
        provider: { type: 'string', enum: PROVIDER_IDS },
        model: boundedStringSchema(512),
        policy_id: { type: 'string', enum: POLICY_IDS },
        policy_path: relativePathSchema('Optional custom local policy JSON.'),
        capsule_path: relativePathSchema('Optional new capsule output path; existing targets are rejected.'),
        confirm_transmission: { type: 'boolean' }
      },
      oneOf: [
        { required: ['input_text'], not: { required: ['input_path'] } },
        { required: ['input_path'], not: { required: ['input_text'] } }
      ]
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }
]);

export function listTools() {
  return TOOL_DEFINITIONS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations
  }));
}

export function createLinmasDispatcher({
  pluginRoot = PLUGIN_ROOT,
  env = process.env,
  providerRegistry = null,
  providerRegistryFactory = createProviderRegistry
} = {}) {
  const registry = providerRegistry ?? providerRegistryFactory({ env });
  const reviewReferences = new Map();
  const rememberReview = (capsule) => {
    const handle = randomUUID();
    const capsuleDigest = sha256(Buffer.from(JSON.stringify(capsule)));
    if (reviewReferences.size >= MAX_REVIEW_REFERENCES) reviewReferences.delete(reviewReferences.keys().next().value);
    reviewReferences.set(handle, { capsuleDigest, review: structuredClone(capsule.review) });
    return { handle, capsuleDigest };
  };

  return async function dispatchTool(name, rawArguments = {}, context = {}) {
    const definition = TOOL_DEFINITIONS.find((tool) => tool.name === name);
    if (!definition) throw toolError('unknown_tool', 'unknown tool', undefined, {
      stage: 'argument-validation',
      reasonCode: 'TOOL_UNSUPPORTED'
    });
    const transmission = name === 'linmas_review_execute' ? { state: 'not-attempted' } : null;
    try {
      const args = validateToolArguments(definition, rawArguments);
      const timeoutMs = args.timeout_ms ?? TOOL_TIMEOUTS[definition.kind].defaultMs;
      const operation = (signal, settleWrite) => {
        switch (name) {
          case 'linmas_review_prepare': return reviewPrepare(args);
          case 'linmas_review_decide': return reviewDecide(args, context.elicit, reviewReferences);
          case 'linmas_review_compare': return reviewCompare(args, signal);
          case 'linmas_policy_evaluate': return policyEvaluate(args, pluginRoot, signal);
          case 'linmas_proof_verify': return proofVerify(args, signal);
          case 'linmas_proof_create': return proofCreate(args, signal, settleWrite);
          case 'linmas_review_execute': return reviewExecute(args, pluginRoot, registry, env, signal, rememberReview, transmission);
          default: throw toolError('unknown_tool', 'unknown tool', undefined, {
            stage: 'argument-validation',
            reasonCode: 'TOOL_UNSUPPORTED'
          });
        }
      };
      return boundedOutput(await withTimeout(operation, timeoutMs));
    } catch (error) {
      throw annotateTransmission(error, transmission, { timeoutFloor: error?.toolCode === 'timeout' });
    }
  };
}

function inputSchema({ input = false, specialist = false } = {}) {
  const properties = {
    input_text: boundedStringSchema(MAX_INPUT_BYTES),
    input_path: relativePathSchema('Local input file inside workspace_root.'),
    ...(specialist ? { skill_name: { type: 'string', enum: SPECIALIST_IDENTIFIERS } } : {})
  };
  return commonSchema({
    required: ['workspace_root'],
    properties,
    ...(input ? {
      oneOf: [
        { required: ['input_text'], not: { required: ['input_path'] } },
        { required: ['input_path'], not: { required: ['input_text'] } }
      ]
    } : {})
  });
}

function commonSchema({ required = [], properties = {}, oneOf = [] } = {}) {
  return {
    type: 'object',
    additionalProperties: false,
    required: [...new Set(required)],
    properties: {
      workspace_root: { type: 'string', minLength: 1, maxLength: MAX_PATH_LENGTH, description: 'Absolute workspace root that confines every local path.' },
      timeout_ms: { type: 'integer', minimum: 100, maximum: TOOL_TIMEOUTS.transmit.maxMs, description: 'Optional bounded operation timeout in milliseconds.' },
      ...properties
    },
    ...(oneOf.length ? { oneOf } : {})
  };
}

function relativePathSchema(description) {
  return { type: 'string', minLength: 1, maxLength: MAX_PATH_LENGTH, description };
}

function boundedStringSchema(maxLength) {
  return { type: 'string', minLength: 1, maxLength };
}

function reviewerSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['label', 'principal'],
    properties: { label: boundedStringSchema(16 * 1024), principal: { anyOf: [{ type: 'string', minLength: 1, maxLength: 16 * 1024 }, { type: 'null' }] } }
  };
}

function validateToolArguments(definition, value) {
  object(value, 'arguments');
  let serializedArguments;
  try {
    serializedArguments = JSON.stringify(value);
  } catch (cause) {
    throw toolError('invalid_input', 'arguments must be JSON-serializable', cause);
  }
  if (Buffer.byteLength(serializedArguments, 'utf8') > MAX_ARGUMENT_BYTES) {
    throw toolError('input_too_large', 'arguments exceed the bounded MCP frame limit');
  }
  const allowed = new Set(Object.keys(definition.inputSchema.properties));
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw toolError('input_field_unsupported', `unknown input field: ${key}`, undefined, { field: key, stage: 'argument-validation', reasonCode: 'UNKNOWN_FIELD' });
  for (const key of definition.inputSchema.required ?? []) if (!Object.hasOwn(value, key)) throw toolError('input_field_required', `missing input field: ${key}`, undefined, { field: key, stage: 'argument-validation', reasonCode: 'REQUIRED_FIELD_MISSING' });
  const workspace = value.workspace_root;
  boundedString(workspace, 'workspace_root', MAX_PATH_LENGTH);
  if (!path.isAbsolute(workspace) || hasTraversal(workspace)) throw toolError('invalid_path', 'workspace_root must be an absolute path without traversal', undefined, { stage: 'workspace-validation', reasonCode: 'WORKSPACE_ROOT_INVALID' });
  if (value.timeout_ms !== undefined && (!Number.isSafeInteger(value.timeout_ms) || value.timeout_ms < 100 || value.timeout_ms > TOOL_TIMEOUTS[definition.kind].maxMs)) {
    throw toolError('invalid_input', 'timeout_ms is outside the bounded tool limit');
  }
  for (const key of ['input_path', 'before_capsule_path', 'after_capsule_path', 'capsule_path', 'bundle_path', 'source_path', 'allowed_signers_path', 'policy_path']) {
    if (value[key] !== undefined) validatePortableRelativePath(value[key], key);
  }
  if (value.input_text !== undefined) boundedString(value.input_text, 'input_text', MAX_INPUT_BYTES);
  if (value.skill_name !== undefined) {
    const skill = resolveSkill(value.skill_name);
    if (!skill || skill.kind !== 'specialist') {
      throw toolError('specialist_unsupported', 'skill_name must identify a Linmas specialist', undefined, {
        field: 'skill_name', stage: 'argument-validation', reasonCode: 'SPECIALIST_UNSUPPORTED',
        allowedValues: SPECIALIST_SKILL_IDS
      });
    }
    value = { ...value, skill_name: skill.skillId };
  }
  if (value.provider !== undefined && !PROVIDER_IDS.includes(value.provider)) throw toolError('provider_unsupported', 'provider is unsupported', undefined, { field: 'provider', stage: 'argument-validation', reasonCode: 'PROVIDER_UNSUPPORTED', allowedValues: PROVIDER_IDS });
  if (value.model !== undefined) boundedString(value.model, 'model', 512);
  if (value.policy_id !== undefined && !POLICY_IDS.includes(value.policy_id)) throw toolError('policy_unsupported', 'policy_id is unsupported', undefined, { field: 'policy_id', stage: 'argument-validation', reasonCode: 'POLICY_UNSUPPORTED', allowedValues: POLICY_IDS });
  if (value.policy_id !== undefined && value.policy_path !== undefined) throw toolError('invalid_input', 'provide exactly one policy_id or policy_path');
  if (definition.name === 'linmas_policy_evaluate' && value.policy_id === undefined && value.policy_path === undefined) throw toolError('invalid_input', 'policy_id or policy_path is required');
  if (definition.name === 'linmas_policy_evaluate' && value.policy_id === undefined && value.policy_path === undefined) throw toolError('invalid_input', 'policy_id or policy_path is required');
  if (definition.name === 'linmas_proof_create') validateProofCreateArguments(value);
  if (definition.name === 'linmas_review_decide') validateReviewDecisionArguments(value);
  if (definition.name === 'linmas_review_execute') validateReviewExecuteArguments(value);
  return value;
}

function validateReviewDecisionArguments(value) {
  boundedString(value.review_handle, 'review_handle', 64);
  if (typeof value.capsule_digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.capsule_digest)) throw toolError('invalid_input', 'capsule_digest must be a SHA-256 digest');
  if (value.decision !== undefined) {
    object(value.decision, 'decision');
    exactKeys(value.decision, ['disposition', 'risk_acknowledged', 'rationale', 'custom_instruction'].filter((key) => Object.hasOwn(value.decision, key)), 'decision');
    if (!['fix_requested', 'continue_with_note', 'manual_review_required', 'custom_instruction'].includes(value.decision.disposition)) {
      throw toolError('invalid_input', 'decision.disposition is invalid');
    }
    if (value.decision.risk_acknowledged !== undefined && typeof value.decision.risk_acknowledged !== 'boolean') throw toolError('invalid_input', 'decision.risk_acknowledged must be boolean');
    if (value.decision.rationale !== undefined) boundedString(value.decision.rationale, 'decision.rationale', 4096);
    if (value.decision.custom_instruction !== undefined) boundedString(value.decision.custom_instruction, 'decision.custom_instruction', 4096);
  }
}

function validateProofCreateArguments(value) {
  if (typeof value.confirm_write !== 'boolean') throw toolError('invalid_input', 'confirm_write must be boolean');
  object(value.reviewer, 'reviewer');
  exactKeys(value.reviewer, ['label', 'principal'], 'reviewer');
  boundedString(value.reviewer.label, 'reviewer.label', 16 * 1024);
  if (value.reviewer.principal !== null) boundedString(value.reviewer.principal, 'reviewer.principal', 16 * 1024);
  if (!Array.isArray(value.findings) || value.findings.length > 256) throw toolError('invalid_input', 'findings must contain at most 256 items');
  for (const finding of value.findings) {
    object(finding, 'finding');
    exactKeys(finding, ['id', 'disposition', 'rationale'], 'finding');
    boundedString(finding.id, 'finding.id', 16 * 1024);
    if (!['remediation-required', 'accepted-risk', 'false-positive', 'needs-more-evidence'].includes(finding.disposition)) throw toolError('invalid_input', 'finding disposition is invalid');
    boundedString(finding.rationale, 'finding.rationale', 16 * 1024);
  }
  boundedString(value.statement, 'statement', 16 * 1024);
}

function validateReviewExecuteArguments(value) {
  if (typeof value.confirm_transmission !== 'boolean') throw toolError('input_field_invalid', 'confirm_transmission must be boolean', undefined, { field: 'confirm_transmission', stage: 'argument-validation', reasonCode: 'FIELD_TYPE_INVALID' });
  if (!value.input_text && !value.input_path) throw toolError('input_source_invalid', 'provide exactly one input_text or input_path', undefined, { stage: 'argument-validation', reasonCode: 'INPUT_SOURCE_REQUIRED' });
  if (value.input_text !== undefined && value.input_path !== undefined) throw toolError('input_source_invalid', 'provide exactly one input_text or input_path', undefined, { stage: 'argument-validation', reasonCode: 'INPUT_SOURCE_CONFLICT' });
  if (value.policy_id !== undefined && value.policy_path !== undefined) throw toolError('invalid_input', 'provide exactly one policy_id or policy_path');
}

async function reviewPrepare(args) {
  const workspace = await validateWorkspaceRoot(args.workspace_root);
  const input = await readReviewInput(args, workspace);
  const request = prepareReview({ input, skillName: args.skill_name ?? null });
  return {
    status: 'prepared',
    operation: 'review_prepare',
    dataLeavesMachine: false,
    humanReviewRequired: true,
    reviewState: 'needs_human_review',
    request
  };
}

const REVIEW_DISPOSITIONS = Object.freeze({
  fix_requested: 'A — Minta agent memperbaiki',
  continue_with_note: 'B — Lanjutkan dengan catatan khusus',
  manual_review_required: 'C — Hentikan task untuk review manual',
  custom_instruction: 'D — Beri tahu agent harus bertindak apa'
});

function reviewSeverityCounts(reviewResult) {
  const counts = { Critical: 0, High: 0, Medium: 0, Low: 0, Info: 0 };
  for (const finding of reviewResult.findings) counts[finding.severity] += 1;
  return counts;
}

function reviewDecisionRecord({ args, decision, channel, status = 'selected', rationale = null, customInstruction = null, riskAcknowledged = false }) {
  const counts = reviewSeverityCounts(args.review_result);
  return {
    status,
    operation: 'review_decide',
    dataLeavesMachine: false,
    humanReviewRequired: true,
    reviewState: 'needs_human_review',
    reviewInteraction: {
      schemaVersion: 1,
      status,
      channel,
      // Additive honesty flag: true only when a person accepted the MCP form and a
      // disposition was selected. Declined/cancelled forms carry no disposition, and a
      // text_fallback decision is supplied by the tool caller (which may be the agent).
      elicitationConfirmed: channel === 'mcp_form' && status === 'selected',
      disposition: decision,
      unresolvedFindings: counts,
      riskAcceptance: {
        required: counts.Critical > 0 || counts.High > 0,
        acknowledged: riskAcknowledged === true,
        rationale
      },
      finalResponseNoteRequired: decision === 'continue_with_note',
      customInstruction,
      mayContinue: decision === 'continue_with_note' && (counts.Critical === 0 && counts.High === 0 || riskAcknowledged === true && Boolean(rationale))
    }
  };
}

function decisionSchema({ includeFix }) {
  const choices = Object.entries(REVIEW_DISPOSITIONS)
    .filter(([id]) => includeFix || id !== 'fix_requested')
    .map(([constValue, title]) => ({ const: constValue, title }));
  return {
    type: 'object',
    additionalProperties: false,
    required: ['disposition'],
    properties: { disposition: { type: 'string', oneOf: choices } }
  };
}

async function reviewDecide(args, elicit, reviewReferences) {
  const reference = reviewReferences.get(args.review_handle);
  if (!reference) throw toolError('invalid_input', 'review reference is unknown or expired');
  if (reference.capsuleDigest !== args.capsule_digest) throw toolError('invalid_input', 'capsule digest does not match the review reference');
  args = { ...args, review_result: structuredClone(reference.review) };
  const counts = reviewSeverityCounts(args.review_result);
  const hasFindings = args.review_result.findings.length > 0;
  if (args.decision) return finalizeReviewDecision(args, args.decision, 'text_fallback');
  const prompt = `Linmas menemukan ${args.review_result.findings.length} finding (Critical ${counts.Critical}, High ${counts.High}, Medium ${counts.Medium}, Low ${counts.Low}, Info ${counts.Info}). Pilih tindakan. Ini bukan approval keamanan.`;
  if (typeof elicit !== 'function') return {
    ...reviewDecisionRecord({ args, decision: null, channel: 'text_fallback', status: 'input_required' }),
    reviewInteraction: {
      ...reviewDecisionRecord({ args, decision: null, channel: 'text_fallback', status: 'input_required' }).reviewInteraction,
      prompt,
      options: Object.entries(REVIEW_DISPOSITIONS).filter(([id]) => hasFindings || id !== 'fix_requested').map(([id, label]) => ({ id, label }))
    }
  };
  const first = await elicit({
    mode: 'form',
    message: prompt,
    requestedSchema: decisionSchema({ includeFix: hasFindings })
  });
  if (first?.reason === 'client-unsupported' || first?.reason === 'send-failed') {
    const fallback = reviewDecisionRecord({ args, decision: null, channel: 'text_fallback', status: 'input_required' });
    return {
      ...fallback,
      reviewInteraction: {
        ...fallback.reviewInteraction,
        prompt,
        options: Object.entries(REVIEW_DISPOSITIONS).filter(([id]) => hasFindings || id !== 'fix_requested').map(([id, label]) => ({ id, label }))
      }
    };
  }
  if (first?.action !== 'accept' || !first?.content?.disposition) {
    return reviewDecisionRecord({ args, decision: null, channel: 'mcp_form', status: first?.action === 'cancel' ? 'cancelled' : 'declined' });
  }
  const disposition = first.content.disposition;
  validateReviewDecisionArguments({ ...args, decision: first.content });
  if (disposition === 'custom_instruction') {
    const custom = await elicit({
      mode: 'form',
      message: 'Tuliskan instruksi custom. Instruksi ini tidak dapat melewati consent transmisi, consent write, atau risk acknowledgement.',
      requestedSchema: { type: 'object', additionalProperties: false, required: ['custom_instruction'], properties: { custom_instruction: boundedStringSchema(4096) } }
    });
    if (custom?.action !== 'accept' || !custom?.content?.custom_instruction) return reviewDecisionRecord({ args, decision: 'custom_instruction', channel: 'mcp_form', status: custom?.action === 'cancel' ? 'cancelled' : 'declined' });
    boundedString(custom.content.custom_instruction, 'custom_instruction', 4096);
    return reviewDecisionRecord({ args, decision: disposition, channel: 'mcp_form', customInstruction: custom.content.custom_instruction });
  }
  if (disposition === 'continue_with_note' && (counts.Critical > 0 || counts.High > 0)) {
    const risk = await elicit({
      mode: 'form',
      message: 'Critical/High findings belum selesai. Akui risiko dan berikan alasan sebelum melanjutkan.',
      requestedSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['risk_acknowledged', 'rationale'],
        properties: { risk_acknowledged: { type: 'boolean', const: true }, rationale: boundedStringSchema(4096) }
      }
    });
    if (risk?.action !== 'accept' || risk.content?.risk_acknowledged !== true || !risk.content?.rationale) return reviewDecisionRecord({ args, decision: disposition, channel: 'mcp_form', status: risk?.action === 'cancel' ? 'cancelled' : 'declined' });
    boundedString(risk.content.rationale, 'rationale', 4096);
    return reviewDecisionRecord({ args, decision: disposition, channel: 'mcp_form', rationale: risk.content.rationale, riskAcknowledged: true });
  }
  return reviewDecisionRecord({ args, decision: disposition, channel: 'mcp_form' });
}

function finalizeReviewDecision(args, decision, channel) {
  if (decision.disposition === 'custom_instruction' && !decision.custom_instruction) throw toolError('decision_input_required', 'custom_instruction is required for disposition custom_instruction');
  if (decision.disposition === 'continue_with_note' && (reviewSeverityCounts(args.review_result).Critical > 0 || reviewSeverityCounts(args.review_result).High > 0)) {
    if (decision.risk_acknowledged !== true || !decision.rationale) throw toolError('risk_acknowledgement_required', 'Critical/High findings require explicit risk acknowledgement and rationale');
  }
  return reviewDecisionRecord({ args, decision: decision.disposition, channel, rationale: decision.rationale ?? null, customInstruction: decision.custom_instruction ?? null, riskAcknowledged: decision.risk_acknowledged === true });
}

async function reviewCompare(args) {
  const workspace = await validateWorkspaceRoot(args.workspace_root);
  const before = await resolveExisting(workspace, args.before_capsule_path, 'capsule');
  const after = await resolveExisting(workspace, args.after_capsule_path, 'capsule');
  const delta = compareReviewCapsules(await readValidatedCapsule(before), await readValidatedCapsule(after));
  return {
    status: 'verified',
    operation: 'review_compare',
    dataLeavesMachine: false,
    humanReviewRequired: true,
    reviewState: 'needs_human_review',
    delta
  };
}

async function policyEvaluate(args, pluginRoot) {
  const workspace = await validateWorkspaceRoot(args.workspace_root);
  const capsulePath = await resolveExisting(workspace, args.capsule_path, 'capsule');
  const capsule = await readValidatedCapsule(capsulePath);
  const policy = await loadPolicyForArguments(args, workspace, pluginRoot);
  assertPolicyAcceptsRequest(policy, capsule.review.specialist);
  const result = evaluatePolicy(policy, capsule.review);
  return {
    status: 'verified',
    operation: 'policy_evaluate',
    dataLeavesMachine: false,
    humanReviewRequired: true,
    reviewState: 'needs_human_review',
    policy: result
  };
}

async function proofVerify(args) {
  const workspace = await validateWorkspaceRoot(args.workspace_root, { requireIdentity: true });
  const bundle = await resolveExisting(workspace, args.bundle_path, 'proof bundle', { directory: true });
  await assertBoundedTree(bundle, MAX_PROOF_TREE_BYTES, 'proof bundle');
  const allowedSigners = args.allowed_signers_path
    ? await resolveExisting(workspace, args.allowed_signers_path, 'allowed signers')
    : null;
  let result;
  try { result = await verifyProofBundle(bundle, { allowedSignersPath: allowedSigners }); }
  catch (cause) {
    if (cause?.failureClass || cause?.toolCode || cause?.name === 'AbortError' || cause?.code === 'ABORT_ERR') throw cause;
    throw toolError('contract_violation', 'proof bundle failed Linmas validation', cause);
  }
  return {
    status: 'verified',
    operation: 'proof_verify',
    dataLeavesMachine: false,
    humanReviewRequired: true,
    reviewState: 'needs_human_review',
    verification: {
      integrity: result.integrity,
      signature: result.signature,
      identity: result.identity,
      principal: result.principal,
      source: result.source,
      manifestSha256: result.manifestSha256,
      receipt: {
        overallDisposition: result.receipt.summary.overallDisposition,
        findingIds: result.receipt.findings.map((finding) => finding.id)
      }
    }
  };
}

async function proofCreate(args, signal, settleWrite) {
  const workspace = await validateWorkspaceRoot(args.workspace_root, { requireIdentity: true });
  throwIfAborted(signal);
  const sourcePath = resolveRelative(workspace, args.source_path, 'proof source');
  try { await assertNoSymlinkComponents(workspace, sourcePath, { allowMissing: false }); }
  catch (cause) { throw proofPathError(cause, 'proof source could not be resolved'); }
  throwIfAborted(signal);
  const sourceFiles = new Map();
  const sourceStat = await assertBoundedTree(sourcePath, MAX_PROOF_TREE_BYTES, 'proof source', sourceFiles);
  throwIfAborted(signal);
  const destination = await prepareNewDirectory(workspace, args.bundle_path, 'proof bundle');
  throwIfAborted(signal);
  const directory = sourceStat.isDirectory();
  const sourceAccessError = async (target, cause) => {
    const fsCause = cause?.toolCode === 'invalid_path' ? cause.cause : cause;
    // The scan loader inspects only its root and the three required JSON files.
    if (directory && target !== sourcePath && fsCause?.code === 'ENOENT') {
      await assertCheckedProofPath(sourcePath, sourceStat, 'proof source');
      return invalidSealedScan(cause, `${path.basename(target)} is required`);
    }
    return proofPathError(cause, 'proof source could not be read');
  };
  const fsApi = {
    async lstat(target) {
      try { return await fs.lstat(target); }
      catch (cause) { throw await sourceAccessError(target, cause); }
    },
    readFile: (target) => readCheckedProofFile(target, sourceFiles.get(target)).catch(async (cause) => { throw await sourceAccessError(target, cause); })
  };
  let source;
  try {
    if (directory) {
      await assertCheckedProofPath(sourcePath, sourceStat, 'proof source');
      source = await awaitWithAbort(signal, () => loadCodexSecurityEvidence(sourcePath, { fsApi }));
      await assertCheckedProofPath(sourcePath, sourceStat, 'proof source');
    } else {
      source = await awaitWithAbort(signal, () => loadCapsuleEvidence(sourcePath, { fsApi }));
    }
  } catch (cause) {
    if (cause instanceof ProofError && cause.cause?.toolCode) throw cause.cause;
    if (directory && cause instanceof ProofError) {
      await assertCheckedProofPath(sourcePath, sourceStat, 'proof source');
      throw invalidSealedScan(cause);
    }
    throw cause;
  }
  const now = new Date();
  let receipt;
  try {
    receipt = buildDecisionReceipt({
      subject: { kind: source.kind, sha256: source.sourceSha256 },
      reviewer: args.reviewer,
      findings: args.findings,
      statement: args.statement,
      now
    });
    assertReceiptFindingsMatchSource(source.findings, receipt.findings);
  } catch (cause) { throw toolError('invalid_input', 'proof decision receipt is invalid', cause); }
  if (unsignedProofBundleSize(source, receipt, now) > MAX_PROOF_TREE_BYTES) {
    throw toolError('input_too_large', 'proof bundle exceeds the bounded size limit');
  }
  throwIfAborted(signal);
  if (!args.confirm_write) {
    return {
      status: 'prepared',
      operation: 'proof_create',
      dataLeavesMachine: false,
      humanReviewRequired: true,
      reviewState: 'needs_human_review',
      write: { confirmed: false, sourcePath: args.source_path, bundlePath: args.bundle_path, signing: false }
    };
  }
  let verified;
  settleWrite();
  await writeProofBundle(destination, source, receipt, {
    now, signal,
    async validateStage(stage) {
      await awaitWithAbort(signal, () => assertBoundedTree(stage, MAX_PROOF_TREE_BYTES, 'proof bundle'));
      verified = await awaitWithAbort(signal, () => verifyProofBundle(stage));
    }
  }).catch((cause) => {
    if (cause?.code === 'ABORT_ERR' && signal.aborted) throw signal.reason;
    throw cause;
  });
  return {
    status: 'executed',
    operation: 'proof_create',
    dataLeavesMachine: false,
    humanReviewRequired: true,
    reviewState: 'needs_human_review',
    proofOfImpact: 'not_claimed',
    bundlePath: args.bundle_path,
    verification: {
      integrity: verified.integrity,
      signature: verified.signature,
      identity: verified.identity,
      manifestSha256: verified.manifestSha256
    }
  };
}

function invalidSealedScan(cause, detail = cause.message) {
  return toolError('contract_violation', `proof source directory must be a valid sealed Codex Security scan: ${detail}`, cause, {
    reasonCode: 'SEALED_CODEX_SCAN_INVALID', field: 'source_path'
  });
}

async function reviewExecute(args, pluginRoot, registry, env, signal, rememberReview, transmission) {
  try {
    const workspace = await validateWorkspaceRoot(args.workspace_root);
    throwIfAborted(signal);
    const preview = providerPreview(args.provider, args.model, env, registry);
    if (!args.confirm_transmission) {
      return {
        status: 'prepared',
        operation: 'review_execute',
        dataLeavesMachine: false,
        transmissionRequired: true,
        humanReviewRequired: true,
        reviewState: 'needs_human_review',
        transmissionState: transmission.state,
        transmissionAttempted: false,
        providerResponseReceived: false,
        capsuleWritten: false,
        provider: preview
      };
    }

    const input = await awaitWithAbort(signal, () => readReviewInput(args, workspace));
    throwIfAborted(signal);
    const request = prepareReview({ input, skillName: args.skill_name });
    throwIfAborted(signal);
    const policy = args.policy_id || args.policy_path ? await awaitWithAbort(signal, () => loadPolicyForArguments(args, workspace, pluginRoot)) : null;
    if (policy) assertPolicyAcceptsRequest(policy, request.specialist, request.mode);
    throwIfAborted(signal);
    const execution = await withDeadlineSignal(signal, async (executionSignal) => prepareProviderExecution(registry, args.provider, {
      model: args.model,
      cwd: workspace,
      signal: executionSignal,
      capabilityTimeoutMs: args.timeout_ms ?? TOOL_TIMEOUTS.transmit.defaultMs
    }));
    const executionMetadata = { ...execution.metadata };
    throwIfAborted(signal);
    const capsuleTarget = args.capsule_path
      ? await awaitWithAbort(signal, async () => preflightCapsuleDestination(await prepareNewFile(workspace, args.capsule_path, 'capsule'), { cwd: workspace }))
      : null;
    throwIfAborted(signal);
    const runner = execution.createRunner();
    advanceTransmission(transmission, 'attempted');
    const runResult = await withDeadlineSignal(signal, (executionSignal) => runner.run({
      system: 'Return only ReviewResult schemaVersion 1 JSON.',
      user: JSON.stringify(request),
      signal: executionSignal
    }));
    throwIfAborted(signal);
    advanceTransmission(transmission, 'response-received');
    const review = normalizeProviderResponse(runResult, { caseId: 'review/linmas-mcp', specialist: request.specialist });
    throwIfAborted(signal);
    advanceTransmission(transmission, 'normalized');
    review.modelMetadata.requestId = null;
    let policyResult = null;
    if (policy) {
      throwIfAborted(signal);
      // The provider response may carry its own specialist, so re-check it before evaluating.
      assertPolicyAcceptsRequest(policy, review.specialist, request.mode, 'normalization');
      policyResult = evaluatePolicy(policy, review);
      throwIfAborted(signal);
    }
    let capsule;
    try {
      capsule = buildReviewCapsule({
        input: { source: input.source, bytes: input.bytes, sha256: input.sha256 },
        execution: { mode: 'live', provider: review.modelMetadata.provider, authMode: executionMetadata.authMode, model: review.modelMetadata.model, modelVerified: executionMetadata.modelVerified === true && executionMetadata.model === review.modelMetadata.model },
        review,
        policyResult
      });
      if (capsuleTarget) {
        throwIfAborted(signal);
        try {
          await writeReviewCapsule(capsuleTarget, capsule, { signal });
          throwIfAborted(signal);
        } catch (error) {
          if (signal?.aborted) await fs.rm(capsuleTarget.path, { force: true }).catch(() => {});
          throw error;
        }
        advanceTransmission(transmission, 'capsule-written');
        throwIfAborted(signal);
      }
    } catch (cause) {
      if (signal?.aborted || cause?.name === 'AbortError' || cause?.code === 'ABORT_ERR'
        || ['timeout', 'provider-timeout', 'provider-cancelled'].includes(cause?.toolCode ?? cause?.failureClass)) throw cause;
      throw toolError('contract_violation', 'review capsule failed Linmas contract', cause, {
        stage: 'capsule-write', reasonCode: 'CAPSULE_CONTRACT_VIOLATION'
      });
    }
    throwIfAborted(signal);
    const reviewReference = rememberReview(capsule);
    return {
      status: 'executed',
      operation: 'review_execute',
      dataLeavesMachine: true,
      transmissionConfirmed: true,
      humanReviewRequired: true,
      reviewState: 'needs_human_review',
      transmissionState: transmission.state,
      transmissionAttempted: true,
      providerResponseReceived: true,
      capsuleWritten: transmission.state === 'capsule-written',
      provider: {
        provider: executionMetadata.provider,
        model: executionMetadata.model,
        authMode: executionMetadata.authMode,
        modelVerified: executionMetadata.modelVerified === true
      },
      capsulePath: args.capsule_path ?? null,
      reviewReference,
      review,
      policy: policyResult
    };
  } catch (error) {
    throw annotateTransmission(error, transmission, { setStage: true });
  }
}

function advanceTransmission(transmission, state) {
  if (transmission && TRANSMISSION_STATES.indexOf(state) > TRANSMISSION_STATES.indexOf(transmission.state)) transmission.state = state;
}

function annotateTransmission(error, transmission, { setStage = false, timeoutFloor = false } = {}) {
  if (!transmission || !error || typeof error !== 'object') return error;
  const errorState = TRANSMISSION_STATES.includes(error.transmissionState) ? error.transmissionState : 'not-attempted';
  let finalState = TRANSMISSION_STATES.indexOf(errorState) > TRANSMISSION_STATES.indexOf(transmission.state)
    ? errorState
    : transmission.state;
  if (timeoutFloor && TRANSMISSION_STATES.indexOf(finalState) < TRANSMISSION_STATES.indexOf('attempted')) finalState = 'attempted';
  error.transmissionState = finalState;
  error.transmissionAttempted = finalState !== 'not-attempted';
  error.providerResponseReceived = ['response-received', 'normalized', 'capsule-written'].includes(finalState);
  error.capsuleWritten = finalState === 'capsule-written';
  if (setStage) error.stage ??= finalState === 'not-attempted' ? 'provider-preflight' : 'provider-execution';
  return error;
}

function providerPreview(provider, model, env, registry) {
  const descriptor = registry.get(provider);
  const configuration = descriptor?.detectConfiguration?.({ env, model }) ?? { status: 'unknown', defaultModel: null, missingRequirements: [] };
  return {
    provider,
    model: model ?? configuration.defaultModel ?? 'provider default',
    authMode: configuration.status === 'configured' ? 'unverified' : 'unavailable',
    modelVerified: false,
    configurationStatus: configuration.status,
    missingRequirements: Array.isArray(configuration.missingRequirements) ? configuration.missingRequirements : []
  };
}

async function readReviewInput(args, workspace) {
  const hasText = args.input_text !== undefined;
  const hasPath = args.input_path !== undefined;
  if (hasText === hasPath) throw toolError('invalid_input', 'provide exactly one input_text or input_path');
  let bytes;
  let source;
  if (hasText) {
    bytes = Buffer.from(args.input_text, 'utf8');
    source = 'inline';
  } else {
    const target = await resolveExisting(workspace, args.input_path, 'input');
    const stat = await fs.lstat(target);
    if (stat.size > MAX_INPUT_BYTES) throw toolError('input_too_large', 'input exceeds the bounded 64 KiB limit');
    bytes = await fs.readFile(target);
    source = args.input_path;
  }
  if (bytes.byteLength > MAX_INPUT_BYTES) throw toolError('input_too_large', 'input exceeds the bounded 64 KiB limit');
  if (bytes.includes(0)) throw toolError('invalid_input', 'binary input is not supported');
  return { source, content: bytes.toString('utf8'), bytes: bytes.byteLength, sha256: fingerprintReviewInput(bytes) };
}

async function readValidatedCapsule(capsulePath) {
  let stat;
  try { stat = await fs.lstat(capsulePath); } catch { throw toolError('invalid_path', 'capsule does not exist'); }
  if (stat.isSymbolicLink() || !stat.isFile()) throw toolError('invalid_path', 'capsule must be a regular non-symlink file');
  if (stat.size > MAX_CAPSULE_BYTES) throw toolError('input_too_large', 'capsule exceeds the bounded 2 MiB limit');
  let text;
  try { text = await fs.readFile(capsulePath, 'utf8'); } catch { throw toolError('invalid_path', 'capsule could not be read'); }
  try { return validateReviewCapsule(JSON.parse(text)); }
  catch (cause) { throw toolError('contract_violation', 'review capsule failed Linmas validation', cause); }
}

function assertPolicyAcceptsRequest(policy, specialist, mode = undefined, stage = 'argument-validation') {
  if (!policy.specialists.includes(specialist)) {
    throw toolError(stage === 'normalization' ? 'policy_result_incompatible' : 'policy_unsupported', 'policy does not accept the review specialist', undefined, {
      stage, reasonCode: stage === 'normalization' ? 'POLICY_RESPONSE_SPECIALIST_UNSUPPORTED' : 'POLICY_SPECIALIST_UNSUPPORTED',
      ...(stage === 'normalization' ? {} : { field: 'skill_name', allowedValues: policy.specialists })
    });
  }
  if (mode !== undefined && !policy.modes.includes(mode)) {
    throw toolError('policy_unsupported', 'policy does not accept the review mode', undefined, {
      stage, reasonCode: 'POLICY_MODE_UNSUPPORTED', allowedValues: policy.modes
    });
  }
}

async function loadPolicyForArguments(args, workspace, pluginRoot) {
  const policyPath = args.policy_path ? await resolveExisting(workspace, args.policy_path, 'policy') : null;
  try {
    return loadPolicyPack({ id: args.policy_id ?? null, filePath: policyPath, rootDir: pluginRoot, cwd: workspace });
  } catch (cause) { throw toolError('contract_violation', 'policy pack failed Linmas validation', cause); }
}

async function validateWorkspaceRoot(rawRoot, { requireIdentity = false } = {}) {
  const requested = path.resolve(rawRoot);
  if (BROAD_ROOTS.has(requested) || requested === path.parse(requested).root) throw toolError('invalid_path', 'workspace_root is too broad');
  let stat;
  try { stat = await fs.lstat(requested, requireIdentity ? { bigint: true } : undefined); } catch { throw toolError('invalid_path', 'workspace_root is not accessible'); }
  if (stat.isSymbolicLink()) throw toolError('invalid_path', 'workspace_root must not resolve through a symlink');
  if (!stat.isDirectory()) throw toolError('invalid_path', 'workspace_root must be a regular directory');
  // Canonicalize inherited prefixes (e.g. macOS /var -> /private/var) so benign
  // system symlinks are accepted. Later path-based operations assume a stable workspace.
  let root;
  try { root = await fs.realpath(requested); }
  catch (cause) { throw toolError('invalid_path', 'workspace_root could not be resolved', cause); }
  if (requireIdentity) {
    let canonical;
    try { canonical = await fs.lstat(root, { bigint: true }); }
    catch (cause) { throw toolError('invalid_path', 'workspace_root could not be resolved', cause); }
    if (!canonical.isDirectory() || stat.ino === 0n || stat.dev !== canonical.dev || stat.ino !== canonical.ino) {
      throw toolError('invalid_path', 'workspace_root changed during resolution');
    }
  }
  if (BROAD_ROOTS.has(root) || root === path.parse(root).root) throw toolError('invalid_path', 'workspace_root is too broad');
  return root;
}

async function resolveExisting(workspace, rawPath, label, { directory = false } = {}) {
  const target = resolveRelative(workspace, rawPath, label);
  await assertNoSymlinkComponents(workspace, target);
  let stat;
  try { stat = await fs.lstat(target); } catch { throw toolError('invalid_path', `${label} does not exist`); }
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) throw toolError('invalid_path', `${label} must be a regular non-symlink ${directory ? 'directory' : 'file'}`);
  return target;
}

async function prepareNewFile(workspace, rawPath, label) {
  const target = resolveRelative(workspace, rawPath, label);
  await assertNoSymlinkComponents(workspace, path.dirname(target), { allowWorkspaceRoot: true });
  let parent;
  try { parent = await fs.lstat(path.dirname(target)); } catch { throw toolError('invalid_path', `${label} parent does not exist`); }
  if (parent.isSymbolicLink() || !parent.isDirectory()) throw toolError('invalid_path', `${label} parent must be a regular directory`);
  try { await fs.lstat(target); throw toolError('write_target_exists', `${label} already exists`); } catch (cause) { if (cause?.code !== 'ENOENT' && cause?.category !== 'write_target_exists') throw cause; }
  return target;
}

async function prepareNewDirectory(workspace, rawPath, label) {
  const target = await prepareNewFile(workspace, rawPath, label);
  return target;
}

async function assertNoSymlinkComponents(workspace, target, { allowWorkspaceRoot = false, allowMissing = true } = {}) {
  const relative = path.relative(workspace, target);
  if ((!allowWorkspaceRoot && relative === '') || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw toolError('invalid_path', 'path is outside workspace_root');
  let current = workspace;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) throw toolError('invalid_path', 'path contains a symlink');
    } catch (cause) {
      if (allowMissing && cause?.code === 'ENOENT') break;
      throw cause;
    }
  }
}

function proofPathError(cause, message) {
  const errno = Number.isInteger(cause?.errno) || /^E[A-Z0-9]+$/.test(cause?.code ?? '');
  return errno ? toolError('invalid_path', message, cause) : cause;
}

function sameProofSnapshot(checked, current) {
  // Reject filesystems that report inode 0, which cannot establish identity.
  return checked.ino !== 0n && checked.dev === current.dev && checked.ino === current.ino
    && checked.mode === current.mode && checked.size === current.size
    && checked.birthtimeNs === current.birthtimeNs && checked.mtimeNs === current.mtimeNs
    && checked.ctimeNs === current.ctimeNs;
}

async function assertCheckedProofPath(target, checked, label) {
  // The target was constructed under the canonical workspace root.
  try {
    const real = await fs.realpath(target);
    // A different spelling can be legitimate on a case-insensitive volume.
    if (real !== target) await assertNoSymlinkComponents(path.parse(target).root, target, { allowMissing: false });
    if (sameProofSnapshot(checked, await fs.lstat(real, { bigint: true }))) {
      if (real === target || sameProofSnapshot(checked, await fs.lstat(target, { bigint: true }))) return;
    }
  } catch (cause) {
    throw proofPathError(cause, `${label} could not be resolved`);
  }
  throw toolError('invalid_path', `${label} changed after inspection`);
}

async function readCheckedProofFile(target, checked) {
  if (!checked?.isFile()) throw toolError('invalid_path', 'proof source file was not inspected');
  await assertCheckedProofPath(target, checked, 'proof source file');
  // Windows Node lacks these flags. As in Codex auth inspection, authenticate the handle before reading it.
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fsConstants;
  if (process.platform !== 'win32' && (!Number.isInteger(O_NOFOLLOW) || !Number.isInteger(O_NONBLOCK))) {
    throw toolError('invalid_path', 'safe proof source file open is unavailable');
  }
  const flags = O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0);
  try {
    const handle = await fs.open(target, flags);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || !sameProofSnapshot(checked, opened)) throw toolError('invalid_path', 'proof source file changed before reading');
      await assertCheckedProofPath(target, checked, 'proof source file');

      // Read at most the checked size plus one byte to detect growth.
      const bytes = Buffer.alloc(Number(checked.size) + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (BigInt(offset) !== checked.size || !sameProofSnapshot(checked, await handle.stat({ bigint: true }))) {
        throw toolError('invalid_path', 'proof source file changed while reading');
      }
      await assertCheckedProofPath(target, checked, 'proof source file');
      return bytes.subarray(0, offset);
    } finally { await handle.close(); }
  } catch (cause) {
    throw proofPathError(cause, 'proof source file could not be read');
  }
}

async function assertBoundedTree(target, maxBytes, label, files) {
  let bytes = 0n;
  let entries = 0;
  const directories = [];
  async function inspect(candidate) {
    let stat;
    try { stat = await fs.lstat(candidate, { bigint: true }); }
    catch (cause) { throw proofPathError(cause, `${label} could not be inspected`); }
    if (stat.isSymbolicLink()) throw toolError('invalid_path', `${label} contains a symlink`);
    if (++entries > 4096) throw toolError('input_too_large', `${label} contains too many entries`);
    if (stat.isDirectory()) directories.push([candidate, stat]);
    else if (stat.isFile()) {
      bytes += stat.size;
      if (bytes > BigInt(maxBytes)) throw toolError('input_too_large', `${label} exceeds the bounded size limit`);
      files?.set(candidate, stat);
    } else throw toolError('invalid_path', `${label} contains a non-regular entry`);
    return stat;
  }

  const rootStat = await inspect(target);
  // Keep one Dir open at a time, including when the tree is deeply nested.
  for (const [directory, stat] of directories) {
    await assertCheckedProofPath(directory, stat, label);
    try {
      const dir = await fs.opendir(directory, { encoding: 'buffer' });
      try {
        await assertCheckedProofPath(directory, stat, label);
        let entry;
        while ((entry = await dir.read()) !== null) {
          if (!isUtf8(entry.name)) throw toolError('invalid_path', `${label} contains a name that is not UTF-8`);
          await inspect(path.join(directory, entry.name.toString('utf8')));
        }
      } finally { await dir.close(); }
    } catch (cause) {
      // Node can fail to construct a Buffer-named Dirent when the filesystem omits its type.
      if (cause?.code === 'ERR_INVALID_ARG_TYPE') throw toolError('invalid_path', `${label} could not be listed with raw names`, cause);
      throw proofPathError(cause, `${label} could not be listed`);
    }
    // ponytail: fs.Dir exposes no descriptor. Recheck after listing until Node supports handle-relative traversal.
    await assertCheckedProofPath(directory, stat, label);
  }
  return rootStat;
}

function resolveRelative(workspace, rawPath, label) {
  validatePortableRelativePath(rawPath, label);
  const target = path.resolve(workspace, rawPath);
  const relative = path.relative(workspace, target);
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw toolError('invalid_path', `${label} must remain inside workspace_root`);
  return target;
}

export function validatePortableRelativePath(value, field, { platform = process.platform, pathImpl = path } = {}) {
  boundedString(value, field, MAX_PATH_LENGTH);
  const segments = platform === 'win32' ? /[\\/]/u : /\//u;
  const hasWindowsSeparatorOnPosix = platform !== 'win32' && value.includes('\\');
  if (pathImpl.isAbsolute(value) || hasWindowsSeparatorOnPosix || value.split(segments).some((segment) => segment === '..')) {
    throw toolError('invalid_path', `${field} must be a relative path without traversal`);
  }
}

function boundedOutput(value) {
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_OUTPUT_BYTES) throw toolError('output_too_large', 'tool output exceeds the bounded 256 KiB limit');
  return value;
}

function withTimeout(operation, timeoutMs) {
  const controller = new AbortController();
  let timer;
  let settlingWrite = false;
  const operationPromise = Promise.resolve()
    .then(() => operation(controller.signal, () => { settlingWrite = true; }))
    .then((result) => {
      if (!settlingWrite) throwIfAborted(controller.signal);
      return result;
    });
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = toolError('timeout', 'tool operation timed out');
      controller.abort(error);
      // Proof writes settle after cleanup, or complete if their rename is already in flight.
      if (!settlingWrite) reject(error);
    }, timeoutMs);
  });
  return Promise.race([operationPromise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function withDeadlineSignal(parentSignal, operation) {
  if (parentSignal?.aborted) return Promise.reject(toolError('timeout', 'tool operation was cancelled'));
  return operation(parentSignal);
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw toolError('timeout', 'tool operation was cancelled');
}

async function awaitWithAbort(signal, operation) {
  throwIfAborted(signal);
  const result = await operation();
  throwIfAborted(signal);
  return result;
}

function validateRelativeString(value, field, maxLength) {
  boundedString(value, field, maxLength);
  return value;
}

function exactKeys(value, keys, field) {
  const allowed = new Set(keys);
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw toolError('invalid_input', `${field} contains an unknown field`);
  for (const key of keys) if (!Object.hasOwn(value, key)) throw toolError('invalid_input', `${field}.${key} is required`);
}

function object(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw toolError('invalid_input', `${field} must be an object`);
}

function boundedString(value, field, maxLength) {
  if (typeof value !== 'string' || !value.trim()) throw toolError('invalid_input', `${field} must be a non-empty string`);
  if (value.length > maxLength || value.includes('\0')) throw toolError('invalid_input', `${field} exceeds the bounded string contract`);
}

function hasTraversal(value) {
  return value.split(/[\\/]/u).some((segment) => segment === '..');
}

function toolError(code, message, cause = undefined, metadata = {}) {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.toolCode = code;
  Object.assign(error, metadata);
  return error;
}

function safeError(error, { transmitting = false } = {}) {
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') error.toolCode = 'timeout';
  return toPublicReviewError(error, { transmitting });
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result } };
}

function jsonRpcToolError(id, error, transmitting = false) {
  const safe = safeError(error, { transmitting });
  const envelope = { status: 'needs_human_review', error: safe };
  return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify(envelope) }], structuredContent: envelope } };
}

export function createStdioServer({ dispatcher = createLinmasDispatcher(), sendRequest = null, elicitationTimeoutMs = ELICITATION_TIMEOUT_MS } = {}) {
  const pending = new Map();
  let nextRequestId = 0;
  let clientCapabilities = {};
  const elicit = (params) => {
    if (!clientCapabilities?.elicitation?.form || typeof sendRequest !== 'function') return Promise.resolve({ action: 'decline', reason: 'client-unsupported' });
    const id = `linmas-elicitation-${++nextRequestId}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ action: 'cancel', reason: 'timeout' });
      }, elicitationTimeoutMs);
      pending.set(id, { resolve: (response) => { clearTimeout(timer); resolve(response); } });
      try { sendRequest({ jsonrpc: '2.0', id, method: 'elicitation/create', params }); } catch { clearTimeout(timer); pending.delete(id); resolve({ action: 'cancel', reason: 'send-failed' }); }
    });
  };
  return {
    get pendingRequestCount() { return pending.size; },
    async handle(message) {
      if (message && message.id !== undefined && message.method === undefined && pending.has(message.id)) {
        const request = pending.get(message.id);
        pending.delete(message.id);
        request.resolve(message.result ?? { action: 'cancel', reason: 'invalid-response' });
        return null;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
      const { id, method, params } = message;
      if (method === 'initialize') {
        clientCapabilities = params?.capabilities ?? {};
        return { jsonrpc: '2.0', id, result: { protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }, instructions: 'Linmas MCP tools are bounded. Offline tools do not transmit data. Review execution requires explicit confirm_transmission=true; writes require confirm_write=true. Results remain advisory and require human review.' } };
      }
      if (method === 'notifications/initialized' || method === 'ping') return method === 'ping' ? { jsonrpc: '2.0', id, result: {} } : null;
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: listTools() } };
      if (method === 'tools/call') {
        const name = params?.name;
        try {
          const result = await dispatcher(name, params?.arguments ?? {}, { elicit });
          return jsonRpcResult(id, result);
        } catch (error) {
          return jsonRpcToolError(id, error, name === 'linmas_review_execute');
        }
      }
      if (id === undefined) return null;
      return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
    }
  };
}

async function runStdio() {
  let writeChain = Promise.resolve();
  const writeMessage = (message) => {
    writeChain = writeChain.then(() => new Promise((resolve, reject) => {
      process.stdout.write(`${JSON.stringify(message)}\n`, (error) => error ? reject(error) : resolve());
    }));
    return writeChain;
  };
  const server = createStdioServer({ sendRequest: (message) => { void writeMessage(message); } });
  const tasks = new Set();
  await readBoundedJsonLines(process.stdin, {
    onMessage: (message) => {
      const task = server.handle(message)
        .then((response) => response ? writeMessage(response) : undefined)
        .finally(() => tasks.delete(task));
      tasks.add(task);
    }
  });
  await Promise.all(tasks);
  await writeChain;
}

export async function readBoundedJsonLines(input, { maxBytes = MAX_MCP_LINE_BYTES, onMessage = async () => {}, onInvalid = () => {} } = {}) {
  if (!input || typeof input[Symbol.asyncIterator] !== 'function') throw new TypeError('MCP input must be an async iterable');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('MCP line limit must be a positive integer');

  let pending = Buffer.alloc(0);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const consumeLine = async (line) => {
    const withoutCr = line.length > 0 && line[line.length - 1] === 0x0d ? line.subarray(0, -1) : line;
    if (withoutCr.length === 0) return;
    let text;
    try {
      text = decoder.decode(withoutCr);
    } catch {
      await onInvalid({ code: 'INVALID_UTF8' });
      return;
    }
    try {
      const message = JSON.parse(text);
      if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('JSON message must be an object');
      await onMessage(message);
    } catch {
      await onInvalid({ code: 'MALFORMED_JSON' });
    }
  };

  try {
    for await (const rawChunk of input) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(0x0a, offset);
        const end = newline === -1 ? chunk.length : newline;
        const fragment = chunk.subarray(offset, end);
        if (pending.length + fragment.length > maxBytes) throw toolError('input_too_large', `MCP line exceeds the bounded ${maxBytes}-byte limit`);
        if (fragment.length > 0) pending = pending.length === 0 ? Buffer.from(fragment) : Buffer.concat([pending, fragment], pending.length + fragment.length);
        if (newline === -1) break;
        await consumeLine(pending);
        pending = Buffer.alloc(0);
        offset = newline + 1;
      }
    }
    if (pending.length > 0) await consumeLine(pending);
  } catch (error) {
    if (typeof input.destroy === 'function') input.destroy();
    throw error;
  }
}

// Compare via realpath so a symlinked invocation path (e.g. macOS /var ->
// /private/var) still matches the module URL node resolves for the entry file.
function isMainModule() {
  if (!process.argv[1]) return false;
  const modulePath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(process.argv[1]) === realpathSync(modulePath);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(modulePath);
  }
}

if (isMainModule() && process.argv.includes('--stdio')) {
  runStdio().catch(() => { process.exitCode = 1; });
}
