# Linmas Usage Guide

Linmas is a Codex-first defensive security review toolkit for AI-assisted software. It provides a CLI, eleven namespaced security skills, deterministic policy checks, portable proof evidence, and a native MCP server for Codex. The skills can also be used by other AI coding agents at the compatibility levels documented below. Human review remains required for every result.

## Requirements

- Node.js 24 or newer for the CLI, source checkout, and local MCP runtime.
- Git for the source installation and Codex marketplace installation.
- Codex CLI or Codex desktop/app-server for the Codex plugin path.
- Claude Code only when using the verified Claude managed-skill path.

Linmas does not require an OpenAI API key for subscription-first Codex use. Codex owns provider authentication. Live review is opt-in and requires explicit confirmation before input leaves the machine.

The deterministic offline workflow, declared CLI entrypoint, and isolated Codex launch preparation are tested on Linux and Windows. Scoped managed install and uninstall apply are not available on Windows: Node.js 24 does not expose a handle-relative Windows mutation primitive that can preserve Linmas's anti-substitution invariant. Both return `SAFE_FILESYSTEM_OPERATION_UNAVAILABLE` before filesystem or manifest mutation instead of using an unsafe path-based fallback. Scoped preview, dry-run, doctor, and other read-only commands remain available. This does not establish Windows support for the older unscoped install flow.

## Choose an installation path

| Path | Best for | What it installs |
| --- | --- | --- |
| GitHub source | Contributors, reproducible local development, and the offline demo | The repository and its development scripts |
| npm | Running the Linmas CLI without cloning the repository | The published `linmas` package and CLI |
| Codex marketplace | Using Linmas skills and MCP tools inside Codex | The ready-to-install `linmas@linmas` plugin |
| Claude Code managed skills | Using the eleven Linmas skills inside Claude Code | Skills installed through the Linmas CLI |

The npm package and Codex marketplace are separate distribution paths. Installing the npm package does not register a Codex marketplace, and installing the Codex plugin does not add the package to another Node.js project.

## AI agent compatibility

The [compatibility evidence policy](docs/compatibility/COMPATIBILITY.md) defines the boundaries of operation-level claims. The candidate's [clean content identity](compatibility/evidence/v0.9.0-content-identity.json) will be regenerated for the final content; it is not a clean acceptance by itself. An external acceptance record, not yet created, must bind the final commit SHA, clean Git status, measured package and plugin artifacts, and the evidence disposition. Installation detection is not runtime conformance. This branch is an unreleased 0.9.0 candidate; pinned 0.8.0 installation examples refer to the existing release.

Codex is the primary native integration and the reference path for OpenAI Build Week 2026. Linmas remains compatible with other agents through verified managed installation or portable Markdown instructions:

| AI agent or surface | Compatibility level | Available Linmas surface |
| --- | --- | --- |
| Codex | **Primary / native** | Git marketplace plugin, eleven skills, seven native MCP tools, managed skill directory, and Codex provider-backed review. |
| Claude Code | **Managed installation adapter** | Managed installation of eleven skills with optional MCP registration through the Claude Code CLI from source and in the next release. Claude Code form elicitation remains unverified. |
| Gemini CLI and other coding agents | **Portable / manual** | Import or adapt the relevant `skills/linmas-*/SKILL.md` instructions if the agent supports equivalent project or user instructions. There is no Gemini-specific installer, provider adapter, MCP registration, or verified parity claim yet. |

Automated tests use a simulated Claude CLI. A manual smoke test with Claude Code 2.1.332 on Linux with Node.js 24 used project scope and the symlink runtime layout. It listed seven tools, and uninstall removed the entry, leaving `{"mcpServers": {}}` in `.mcp.json`. Other Claude Code versions, macOS, Windows, and Claude Code form elicitation remain unverified. This release was verified offline and does not establish live provider or production runtime behavior.

Portable compatibility covers the defensive instruction content, not automatic installation or identical runtime behavior. Human review, authorization, and the Linmas safety boundary still apply in every host.

## Install from GitHub

Clone the public repository and run the deterministic offline demo:

```bash
git clone https://github.com/TanKimGwan/linmas.git
cd linmas
npm ci
npm run demo:judge
```

The demo is an offline fixture replay. It makes no model call and needs no provider credentials.

To make the CLI available as `linmas` on the local machine:

```bash
npm link
linmas list
```

To avoid a global link, run the entry point directly:

```bash
node bin/linmas.mjs list
node bin/linmas.mjs review --skill linmas-secure-code-reviewer --input patch.diff
```

## Install from npm

For a global CLI installation:

```bash
npm install --global linmas@0.8.0
linmas list
```

For a one-time invocation without a global install:

```bash
npx --yes linmas@0.8.0 list
npx --yes linmas@0.8.0 review --skill linmas-secure-code-reviewer --input patch.diff
```

For a project-local dependency:

```bash
npm install --save-dev linmas@0.8.0
npx linmas list
```

The npm package includes the canonical runtime, skills, policies, examples, and MCP source. It intentionally does not register a marketplace entry in your Codex configuration. Use the Codex marketplace installation below for that.

## Install as a Codex plugin

Add the public Git marketplace once, then install the plugin:

```bash
codex plugin marketplace add TanKimGwan/linmas --ref main
codex plugin add linmas@linmas
codex plugin list
```

### Important: marketplace visibility is per device

This is a public **GitHub repository marketplace**, not an entry in the global Codex/ChatGPT Plugins Directory. The marketplace configuration is local to each computer, so installing Linmas on one computer does not make it appear automatically on another computer or in global search.

On every computer where you want to use Linmas, run:

```bash
codex plugin marketplace add TanKimGwan/linmas --ref v0.8.0
codex plugin add linmas@linmas
codex plugin list
```

Then restart Codex completely and create a fresh task. If the plugin is still missing, verify Git, Node.js 24+, and GitHub network access on that computer. Publication to the official Plugins Directory is a separate OpenAI submission, review, and approval process; publishing to GitHub and npm does not automatically publish Linmas there.

For a reproducible immutable release, pin the repository ref:

```bash
codex plugin marketplace add TanKimGwan/linmas --ref v0.8.0
codex plugin add linmas@linmas
```

After installation or upgrade, restart the Codex desktop/app-server and start a fresh task. A stale app-server can retain an MCP child process from an older plugin cache.

The plugin exposes eleven skills:

- `linmas-security-domain-router`
- `linmas-secure-code-reviewer`
- `linmas-cloud-hardening-architect`
- `linmas-controls-compliance-reviewer`
- `linmas-detection-rules-engineer`
- `linmas-exploit-validation-specialist`
- `linmas-incident-triage-lead`
- `linmas-secure-systems-architect`
- `linmas-security-operations-lead`
- `linmas-smart-contract-reviewer`
- `linmas-threat-research-analyst`

The native MCP server exposes exactly seven tools:

| Tool | Behavior |
| --- | --- |
| `linmas_review_decide` | Interactive or text-fallback human disposition after findings are available; never an approval. |
| `linmas_review_prepare` | Offline preparation; no provider call and no write. |
| `linmas_review_compare` | Offline comparison of two validated capsules. |
| `linmas_policy_evaluate` | Deterministic local policy evaluation. |
| `linmas_proof_verify` | Offline proof-bundle verification. |
| `linmas_proof_create` | Local write only with `confirm_write=true`. |
| `linmas_review_execute` | Provider transmission only with `confirm_transmission=true`; returns the bound reference needed by `linmas_review_decide`. |

After `linmas_review_execute` returns, pass `reviewReference.handle` as `review_handle` and `reviewReference.capsuleDigest` as `capsule_digest` to `linmas_review_decide`. Do not send a caller-supplied `review_result`; the decision flow uses the bound process-local reference and exact digest.

From this source checkout, `linmas_proof_create` accepts either a capsule file or a sealed Codex Security scan directory as `source_path`. Once it starts writing the bundle, the call can exceed `timeout_ms`. See the [MCP error contract](mcp/ERRORS.md) for its limits and error codes.

To refresh an existing marketplace installation that follows a moving ref such
as `main`, run:

```bash
codex plugin marketplace upgrade linmas
codex plugin add linmas@linmas
codex plugin marketplace list --json
codex plugin list --json
```

`marketplace upgrade` refreshes the configured ref; it does not change an
immutable `v0.7.0` ref, and a second `marketplace add` with `--ref v0.8.0` is
rejected while the old source is registered. For the pinned `v0.7.0` →
`v0.8.0` migration, remove the installed plugin and old marketplace, re-add it
with `--ref v0.8.0`, install the plugin again, and verify the configured ref and
installed version as shown in the [0.8.0 release migration](releases/0.8.0.md#upgrade-070--080).
Always restart Codex and start a fresh task after verification.

To remove it:

```bash
codex plugin remove linmas@linmas
codex plugin marketplace remove linmas
```

This is a Codex plugin marketplace installation. It does not make Linmas appear in the ChatGPT `@` plugin catalog. ChatGPT plugins/apps are a separate surface and would require a separately hosted ChatGPT App or remote MCP integration.

## Install managed skills with Linmas

For skills-only installation with the published 0.9.3 package, run `npx --yes linmas@0.9.3 install` to start the interactive wizard. To select a project scope and method explicitly:

```bash
npx --yes linmas@0.9.3 install --skill linmas-secure-code-reviewer --agent claude --scope project --project "$PWD" --method symlink --yes
```

From this source checkout, the native installer manages Claude Code and Codex skills in a project or your user home. `--project` must name an existing directory. Project scope writes inside that directory; global scope writes under your home and is separate from an npm global executable install.

Preview a project symlink install, then confirm it:

```bash
node bin/linmas.mjs install --skill linmas-secure-code-reviewer --agent claude --scope project --project /path/to/project --method symlink --dry-run
node bin/linmas.mjs install --skill linmas-secure-code-reviewer --agent claude --scope project --project /path/to/project --method symlink --yes
```

Use `--agent codex` or repeat `--agent` to select both hosts. `--all` selects all Linmas skills, not all hosts. `--method copy` makes independent files; `--method symlink` stores one durable payload under `.agents/skills` and attaches Claude with a relative link. Because `.agents` is shared discovery space, another compatible harness may also see that payload.

Check ownership and remove only the selected skill and host:

```bash
node bin/linmas.mjs doctor --scope project --project /path/to/project
node bin/linmas.mjs uninstall --skill linmas-secure-code-reviewer --agent claude --scope project --project /path/to/project --dry-run
node bin/linmas.mjs uninstall --skill linmas-secure-code-reviewer --agent claude --scope project --project /path/to/project --yes
```

Local edits and files without a valid Linmas ownership record are preserved. Replacing modified or unmanaged skills requires interactive backup confirmation. Scoped apply is supported on POSIX systems with the required safe filesystem primitives. Windows fails closed before writing. Install the Codex MCP plugin through the marketplace.

From this source checkout and in the next release, the Claude Code installer previews the stdio command and offers to register `linmas`. Global scope maps to Claude's `user` scope. Project scope uses Claude's `project` scope and adds a machine-specific absolute path to the project's `.mcp.json`. Claude Code may require project approval when you open it. The installer copies the runtime into a private directory under `.agents` in the selected home or project and registers the absolute path to `.agents/linmas-mcp/mcp/server.mjs`.

`--yes` confirms the scoped preview, including MCP. It does not approve replacing modified or unmanaged content. Use the interactive preview and backup confirmation for skill replacements. Use `--no-mcp` for skills only or `--dry-run` to preview without writing. If the registration attempt fails, the command keeps the installed skills. The exit status depends on the failure described below. If an unmanaged `linmas` MCP entry already exists, install preserves it, reports the conflict, and exits nonzero when MCP setup is confirmed. Use `--no-mcp` to install skills without checking the entry.

Rerun `linmas install` to refresh an outdated runtime at the same registered path when Linmas still owns the copy and its content is unchanged. Restart Claude Code sessions after a refresh. Claude Code starts the server with `node` from its PATH. Linmas preserves modified or replaced runtimes and prints recovery steps.

On a first-time setup with unambiguous configuration, install keeps the skills, leaves no MCP runtime or record, and exits 0 when `claude` is absent from PATH or the spawn fails with `ENOENT`, `ENOEXEC`, or `EACCES`. This also applies when `add-json` exits 126 or 127 without registering the entry and a `claude --version` probe also fails to start or exits 126 or 127. Rerun `linmas install` once Claude Code works. If the registration attempt fails with an existing MCP record and intact runtime, install keeps both and exits 0 only when no executable `claude` is on PATH or the spawn fails with `ENOENT`. Other registration failures exit nonzero and retain the record and runtime. Install checks an existing runtime even when `claude` is missing and prints recovery steps if the runtime is modified, replaced, or missing. When install verifies that the runtime and its scoped entry are both gone, it drops the stale record without recovery instructions. Global scope requires unambiguous user configuration.

Linmas looks for alternate Claude user configs (`.config.json` or another `.claude*.json`) in `$CLAUDE_CONFIG_DIR` (or `$HOME` if unset), `$HOME`, and `$HOME/.claude`. A candidate or an unreadable scan directory blocks global MCP setup and cleanup. Linmas reports the paths and keeps existing MCP data. Doctor reports the configuration as unverified and exits 0. Remove or consolidate unused configs, or use `--scope project` or `--no-mcp` for install.

An entry you register independently has no Linmas install ID and stays user-owned. Linmas cleans up its registration and runtime when the last managed Claude skill in the scope is removed. Claude Code removes MCP entries by name, so keep other processes from changing the Claude configuration during uninstall. Use `linmas doctor --scope project|global` to check the entry and runtime.

Registration and runtime are specific to the machine and checkout path. Add `.agents/linmas-mcp` and `.agents/.linmas-mcp-*` to the project's `.gitignore`. Keep the `linmas` entry in `.mcp.json` out of commits. Uninstall before moving a project and reinstall per checkout. After uninstall, Claude Code may leave an empty `mcpServers` object in `.mcp.json`.

For uninstall, use the same checkout and Claude configuration directory. Cleanup after manual removal can finish without the Claude CLI once Linmas verifies absence. If alternate configs block cleanup, check the recorded runtime path and install ID, remove the entry if it belongs to this installation, then back up and remove or consolidate unused configs. Retry the same scoped uninstall or use the scoped command printed by a legacy uninstall.

Uninstall exits nonzero and retains the runtime and record if another entry's `args` contains the exact recorded server path. Linmas checks other top-level entries in the project's `.mcp.json` or the global `.claude.json`, where it also checks entries under `projects.*.mcpServers`. Remove or repoint the named entry and retry. Check Claude profiles in other directories and other projects' `.mcp.json` files before uninstalling. References outside the scan can outlive the runtime.

If a global registration is still pending verification and the primary file has no `linmas` entry, uninstall exits nonzero and keeps the runtime and record. Find the file Claude Code actually used and remove the `linmas` entry if it is yours. Ensure Claude Code uses the primary file, then rerun the same global `linmas install` to re-evaluate the record, or remove the runtime paths Linmas prints manually.

If you need to remove a verified owned entry manually, run `claude mcp remove --scope project linmas` from the project for project scope, or `claude mcp remove --scope user linmas` from your home with the same Claude configuration directory for global scope. For a moved checkout, modified runtime, or directory-based runtime migration, follow the MCP-only backup paths printed by Linmas, remove the entry if it belongs to this checkout, and rerun the original install. Use `linmas doctor` to locate abandoned staging paths and move them aside once they are unused.

The older unscoped install/uninstall commands and version 1 host manifests remain available. For a global Claude migration, the legacy command and managed installer target the same `$CLAUDE_CONFIG_DIR/skills/<skill>` path (default `$HOME/.claude/skills/<skill>`). Archive and verify the legacy directory and manifest, remove the v1 entry, then install the managed global copy; running legacy uninstall after the scoped install can delete the replacement. For Claude Code, create and verify an archive on a POSIX system:

```bash
SKILL=linmas-secure-code-reviewer
LEGACY_ROOT="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
BACKUP_DIR="$(mktemp -d)"
mkdir "$BACKUP_DIR/verify"
tar -cpf "$BACKUP_DIR/legacy.tar" -C "$LEGACY_ROOT" "skills/$SKILL" linmas-manifest.json
tar -xpf "$BACKUP_DIR/legacy.tar" -C "$BACKUP_DIR/verify"
diff -r "$LEGACY_ROOT/skills/$SKILL" "$BACKUP_DIR/verify/skills/$SKILL"
cmp "$LEGACY_ROOT/linmas-manifest.json" "$BACKUP_DIR/verify/linmas-manifest.json"
```

Only after both comparisons succeed, retain the archive and remove the legacy v1 entry by choosing Claude and confirming:

```bash
node bin/linmas.mjs uninstall "$SKILL"
test ! -e "$LEGACY_ROOT/skills/$SKILL"
```

Then install and verify the managed global copy:

```bash
node bin/linmas.mjs install --skill "$SKILL" --agent claude --scope global --method copy --yes
node bin/linmas.mjs doctor --scope global
```

Repeat the archive and verification with the detected legacy host root for Codex. Verifying the destination does not show whether local edits or extra files were copied; the archive is their recovery copy. Do not treat a `skills` CLI lock or marketplace cache as Linmas-managed state.

## Install with the Agent Skills CLI

The ecosystem-managed path has its own lock file and lifecycle. This example pins the CLI version:

```bash
npx --yes skills@1.7.6 add TanKimGwan/linmas --skill linmas-secure-code-reviewer --agent claude-code --copy --yes
npx --yes skills@1.7.6 list --agent claude-code
npx --yes skills@1.7.6 update linmas-secure-code-reviewer --yes
npx --yes skills@1.7.6 remove linmas-secure-code-reviewer --agent claude-code --yes
```

The repository argument follows its default remote ref; the version pin applies to the CLI. This route installs skill files only and does not configure Linmas MCP. Use the Codex marketplace path above for the plugin and MCP tools.

Live Claude provider execution is a separate opt-in surface. It requires `ANTHROPIC_API_KEY`, an explicit model through `LINMAS_EVAL_MODEL` or the CLI, and confirmation before the named input leaves the machine. Installing skills does not transmit review data. In the published 0.9.3 package the Claude provider reports `authMode` as `api-key`, which the capsule validator rejects, so a Claude review that builds a capsule (CLI `--capsule` or MCP `linmas_review_execute`) fails capsule validation after the provider responds. This source checkout reports `apiKey`, which the validator accepts.

## Use Linmas with Gemini or another AI coding agent

Linmas does not currently mutate Gemini or other unregistered agent configuration. If an agent supports persistent Markdown instructions or an Agent Skills-style directory, you can manually import or adapt the relevant canonical file from `skills/linmas-*/SKILL.md`.

Treat this as portable instruction compatibility, not a verified native integration. The agent must preserve Linmas authorization, evidence, consent, and human-review requirements. Native provider execution and the seven Codex MCP tools are not implied by copying a skill file.

## Use Linmas from the CLI

Prepare a local review without sending data to a provider:

```bash
linmas review \
  --skill linmas-secure-code-reviewer \
  --input patch.diff
```

Run the deterministic judge demo:

```bash
npm run demo:judge
```

Compare two local review capsules:

```bash
linmas review compare before.json after.json
```

Create and verify a human-reviewed proof bundle:

```bash
linmas proof create review-capsule.json --bundle proof-bundle
linmas proof verify proof-bundle
```

Provider-backed review is deliberately separate. It requires a configured provider, an explicitly selected model when needed, and `--yes` acknowledgement that the named input leaves the machine:

```bash
linmas review \
  --skill linmas-secure-code-reviewer \
  --input patch.diff \
  --provider codex \
  --model gpt-5.6-sol \
  --policy baseline-appsec \
  --capsule review-capsule.json \
  --yes
```

Do not use live review with secrets or data you are not authorized to transmit.

### Windows managed apply contract

Scoped `linmas install` and `linmas uninstall` dry-run previews remain available on Windows and do not mutate data. Confirmed managed apply for either command fails closed with `SAFE_FILESYSTEM_OPERATION_UNAVAILABLE`; skill files and manifests remain unchanged. Use a supported POSIX environment for these scoped mutations. Do not replace this guard with a `realpath`/`lstat` check followed by path-based rename or deletion. This limitation does not establish Windows support for the older unscoped installer.

## Use Linmas in Codex

After installing the plugin and starting a fresh task, ask Codex for a bounded defensive review. For example:

```text
Use Linmas secure code review to analyze this patch for SQL injection.
Review only the supplied patch, identify evidence and preconditions, and keep the result advisory.
Do not run a provider or transmit data unless I explicitly confirm it.
```

For an architecture question:

```text
Use the Linmas security domain router, then the best specialist, to review this cloud trust boundary.
State assumptions, missing context, and deterministic checks. Human review remains required.
```

The MCP tools keep offline work local. Writes and provider transmission have separate explicit consent gates. Tool output never claims approval, certification, remediation, or proof that software is secure.

Native MCP input accepts canonical specialist IDs and documented legacy aliases. MCP errors include a schema version, safe field/reason metadata, retryability, and transmission state. Provider failures are classified without returning credentials, review input, raw stderr, or provider responses.

## Choose and use each skill

In Codex, call a skill by its full namespaced name, for example `linmas:linmas-secure-code-reviewer`. In Claude Code managed skills, the same skill normally appears without the plugin namespace as `linmas-secure-code-reviewer`. For Gemini or another agent, invocation depends on how that agent loads the manually imported Markdown instructions; native parity is not claimed.

Every beginner prompt should provide four things:

1. the exact skill name;
2. the authorized scope and the material to review;
3. the question or decision you need help with; and
4. the expected output and safety boundary.

Do not paste credentials, tokens, private keys, or data you are not authorized to share. The examples below are advisory and read-only. Replace the bracketed placeholders with your own authorized, sanitized material.

### 1. Security Domain Router

Use `linmas-security-domain-router` when you are unsure which specialist should lead or when a request touches several security domains.

**Example case:** You are adding file upload, object storage, and malware scanning to an API, but you do not know whether to start with code, cloud, or architecture review.

```text
Use `linmas:linmas-security-domain-router`.

Authorized scope: the attached design summary for our new file-upload feature.
Decide which Linmas specialist should review it first. Explain why, name one alternate skill if the scope changes, and list the missing inputs I should provide next.
Do not modify files, execute tests, or call a live provider.
```

**Expected result:** one best-fit skill, a reason, one relevant alternate, and the next context to collect. From this source checkout, the router names at most one lead and one alternate, and when the domain, target, and goal are all unknown it makes no recommendation and asks clarifying questions instead.

### 2. Secure Code Reviewer

Use `linmas-secure-code-reviewer` for application code, APIs, authentication, authorization, input handling, dependencies, and secure remediation guidance.

**Example case:** An Express route builds a SQL query from a request parameter and you want a review before merge.

```text
Use `linmas:linmas-secure-code-reviewer`.

Authorized scope: the attached `user-route.diff` only.
Review the data flow from the HTTP parameter to the database query, including injection, authorization, error handling, and data minimization risks.
Return Scope and assumptions, Findings with evidence and severity, Open questions, Recommended deterministic checks, and Safety boundary. Separate Confirmed finding, Needs validation, and Recommendation. Do not exploit the endpoint or modify the patch.
```

**Expected result:** evidence-linked findings, practical remediation, and tests that can verify the fix.

### 3. Cloud Hardening Architect

Use `linmas-cloud-hardening-architect` for AWS, Azure, or GCP IAM, account boundaries, networking, workload identity, logging, encryption, and cloud guardrails.

**Example case:** A team plans to run an API on AWS ECS behind an ALB with RDS and S3.

```text
Use `linmas:linmas-cloud-hardening-architect`.

Authorized scope: the attached AWS staging architecture. It includes an internet-facing ALB, ECS services, RDS, S3, and the listed IAM roles.
Review identity boundaries, public exposure, segmentation, secrets, logging, encryption, blast radius, rollout, and rollback. Mark assumptions that need account or region evidence.
Return prioritized findings and deterministic validation checks. Do not connect to AWS or change cloud resources.
```

**Expected result:** a prioritized cloud hardening plan with explicit evidence gaps and safe rollout checks.

### 4. Controls Compliance Reviewer

Use `linmas-controls-compliance-reviewer` for SOC 2, ISO 27001, HIPAA, or PCI-DSS control mapping, evidence sufficiency, audit readiness, and gap planning.

**Example case:** You have MFA policy text, a quarterly access-review export, and a backup restore-test record for a SOC 2 readiness review.

```text
Use `linmas:linmas-controls-compliance-reviewer`.

Authorized scope: the attached sanitized evidence index for our SOC 2 readiness period [start date] to [end date].
Map the supplied evidence to the relevant controls, distinguish a missing document from a failed control, identify the evidence owner and verification method, and create a prioritized gap list.
Do not claim certification or compliance. Do not invent or alter evidence.
```

**Expected result:** an evidence-based control map and honest gaps, not an audit approval.

### 5. Detection Rules Engineer

Use `linmas-detection-rules-engineer` for SIEM rules, telemetry requirements, ATT&CK mapping, threat hunts, alert tuning, false positives, and detection-as-code design.

**Example case:** You want to detect repeated failed sign-ins followed by a successful sign-in from a new location.

```text
Use `linmas:linmas-detection-rules-engineer`.

Authorized scope: the attached sanitized authentication-event schema and five sample events from our staging SIEM.
Design a vendor-neutral detection for repeated failures followed by success from a new location. State telemetry prerequisites, ATT&CK mapping, rule logic, likely benign cases, tuning fields, a validation fixture, alert owner, and response path.
Do not claim coverage without evidence and do not deploy the rule.
```

**Expected result:** testable detection logic with known blind spots and a promotion checklist.

### 6. Exploit Validation Specialist

Use `linmas-exploit-validation-specialist` only for an explicitly authorized lab, staging, CTF, or research environment where a suspected weakness needs bounded validation.

**Example case:** An internal review suspects SSRF in an isolated staging service and the owner wants the least harmful validation plan.

```text
Use `linmas:linmas-exploit-validation-specialist`.

Authorized scope: isolated staging service `staging.example.invalid`, owned by our team, during the approved window [time]. The suspected issue is SSRF in the URL-preview feature.
Produce a non-destructive validation plan that states the hypothesis, minimum proof threshold, preconditions, evidence to capture, stop conditions, remediation, and retest criteria.
Do not send requests, provide persistence or stealth guidance, access credentials, or execute a payload.
```

**Expected result:** a bounded validation plan; no target interaction occurs unless separately authorized and executed by a human-controlled process.

### 7. Incident Triage Lead

Use `linmas-incident-triage-lead` for active security-event classification, evidence preservation, containment planning, investigation coordination, recovery, and post-incident follow-up.

**Example case:** A repository scanner reports that a GitHub token may have been committed.

```text
Use `linmas:linmas-incident-triage-lead`.

Authorized scope: the attached redacted alert, commit timestamps, and access-log summary for our repository. Treat the credential value itself as secret and never reproduce it.
Create an initial severity assessment, fact-versus-hypothesis timeline, volatile evidence checklist, containment options with operational trade-offs, owners, communication cadence, and next validation steps.
Do not revoke credentials, delete history, contact external parties, or alter evidence.
```

**Expected result:** a calm, evidence-preserving triage plan with explicit owners and decision points.

### 8. Secure Systems Architect

Use `linmas-secure-systems-architect` for cross-system trust boundaries, identity and authorization models, data flows, multi-tenancy, control placement, and secure failure modes.

**Example case:** You are designing a multi-tenant SaaS with an API, background workers, PostgreSQL, and object storage.

```text
Use `linmas:linmas-secure-systems-architect`.

Authorized scope: the attached pre-implementation architecture for our multi-tenant SaaS.
Map trust zones, identities, tenant context, sensitive data flows, privileged paths, external integrations, and failure modes. Identify architecture risks and the controls that must exist in code, infrastructure, and monitoring, with downstream owners and deterministic checks.
Keep the result at design-review level; do not implement or deploy changes.
```

**Expected result:** an architecture threat model that turns trust assumptions into testable control decisions.

### 9. Security Operations Lead

Use `linmas-security-operations-lead` for monitoring plans, operational hardening, alert ownership, escalation paths, runbooks, telemetry health, and vulnerability-management workflows.

**Example case:** A new payment service needs an operational security plan before production.

```text
Use `linmas:linmas-security-operations-lead`.

Authorized scope: the attached deployment and operations plan for our new payment service.
Design the minimum monitoring, log-retention, hardening, escalation, and recovery runbook. For every proposed alert, name the signal, threshold, owner, response action, evidence requirement, and rollback-safe operational step.
Do not change infrastructure, enable alerts, or claim monitoring coverage that has not been tested.
```

**Expected result:** an actionable SecOps runbook whose alerts have owners and response paths.

### 10. Smart Contract Reviewer

Use `linmas-smart-contract-reviewer` for authorized Solidity or Web3 code review, asset-flow analysis, protocol invariants, access control, external calls, oracle assumptions, and upgrade safety.

**Example case:** A local Solidity vault has a withdrawal function and an upgradeable admin path that need pre-deployment review.

```text
Use `linmas:linmas-smart-contract-reviewer`.

Authorized scope: commit [hash] of the attached Solidity contracts in a local test project; no deployed or live-network contracts are in scope.
Review asset flows, withdrawal state transitions, reentrancy, privileged roles, initialization, upgrades, external calls, and protocol invariants. Return evidence-linked findings, safe regression or invariant tests, remediation, and assumptions that need chain-state validation.
Do not submit transactions, deploy exploit code, or interact with a live network.
```

**Expected result:** a read-only protocol-risk review with safe validation tests and no on-chain action.

### 11. Threat Research Analyst

Use `linmas-threat-research-analyst` for supplied IOC analysis, campaign hypotheses, ATT&CK mapping, source confidence, intelligence briefs, and detection-oriented handoff.

**Example case:** Your SOC has a sanitized list of domains, file hashes, and phishing-email observations from an internal case.

```text
Use `linmas:linmas-threat-research-analyst`.

Authorized scope: the attached sanitized IOC list and source notes from our internal phishing case.
Normalize the indicators, separate observations from hypotheses, assess source confidence and indicator age, map supported behavior to ATT&CK, identify benign lookalikes, and produce bounded hunt leads plus a handoff to detection engineering.
Do not query external services, interact with infrastructure, identify victims, or make high-confidence attribution from a single signal.
```

**Expected result:** a confidence-scored defensive intelligence brief with actionable but bounded next steps.

## Verification after installation

Check the plugin and version:

```bash
codex plugin list
```

Expected plugin entry:

```text
linmas@linmas  installed, enabled  0.8.0
```

If a new installation is not discovered in a current task, restart the Codex desktop/app-server and create a new task. Then ask Codex to list the Linmas skills or MCP tools.

## Troubleshooting

### `linmas@linmas` is not found

The GitHub marketplace must be added separately on each computer. If it is not
configured yet, add a moving-ref source and install the plugin:

```bash
codex plugin marketplace add TanKimGwan/linmas --ref main
codex plugin add linmas@linmas
```

If `linmas` is already configured, use `codex plugin marketplace upgrade linmas`
instead of adding it a second time. If it is pinned to `v0.7.0`, follow the
[pinned migration](releases/0.8.0.md#upgrade-070--080) so the old source is
removed before it is re-added with `--ref v0.8.0`.

If you were searching the Codex Plugins Directory, Linmas may not appear there yet because the public GitHub marketplace and the official global directory are separate distribution channels.

### The plugin is installed but skills or MCP tools are missing

Restart the Codex desktop/app-server and create a fresh task. Existing app-server child processes can retain an older cache.

### npm reports an unsupported engine

Install Node.js 24 or newer and verify it:

```bash
node --version
```

### Windows managed install or uninstall reports `SAFE_FILESYSTEM_OPERATION_UNAVAILABLE`

This is the expected fail-closed security contract for scoped managed apply. Linmas will not write, delete, or rename by lexical path when Node cannot bind the mutation to an authenticated Windows filesystem handle. Dry-run previews, other non-destructive commands, and offline review remain available.

### ChatGPT cannot find Linmas in its plugin catalog

That is expected for this release. Linmas is currently a Codex Git marketplace plugin. A ChatGPT integration would require a separate hosted ChatGPT App or remote MCP deployment.

## Related documentation

- [Panduan Penggunaan Linmas — Bahasa Indonesia](PANDUAN-PENGGUNAAN.md)
- [README](README.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](.github/SECURITY.md)
