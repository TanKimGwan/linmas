# Contributing to Linmas

Create a short-lived branch from `main` and open a pull request to `main`.
`main` is the protected, public-facing default branch. Do not push directly to it.
Merge only after the required CI checks pass. CI cancels superseded runs for the same pull request.
Pin new third-party GitHub Actions to full commit SHAs with version comments such as `# vX.Y.Z`.

## 1. Contribution Scope

Linmas accepts contributions that improve:

- defensive security skill quality
- authorized-use safety boundaries
- skill consistency
- validator coverage
- npm packaging safety
- documentation clarity
- public release readiness

Do not contribute content that enables unauthorized access, credential theft, stealth, persistence, evasion, malware, or harm.

## 2. Local Setup

```bash
npm install
npm run validate
npm run pack:dry-run
```

The project currently uses minimal dependencies. Do not add dependencies unless there is a clear need.

## 3. Skill Changes

Each skill must live at:

```txt
skills/<skill-name>/SKILL.md
```

Before changing a skill, read:

- `SKILL_STANDARD.md`
- `SECURITY_AND_AUTHORIZED_USE.md`

### New installation hosts

Do not name or scaffold another installation host speculatively. Before an adapter file is created, an approved proposal must document:

- the concrete host ID and a user-demand evidence reference;
- the installation root, manifest location, and conflict semantics;
- parity for detection, doctor, onboarding, install, and uninstall behavior;
- the credential boundary: credentials remain in provider-native configuration and must never be written to Linmas manifests;
- a named maintenance owner; and
- fake home tests covering absent, detected, writable, unwritable, conflict, manifest, and removal cases.

Installation hosts and review execution providers are independent extension points. Supporting one does not imply support for the other.

## 4. Validation

Run:

```bash
npm run validate
npm run pack:dry-run
```

Run secret-pattern scan before submitting changes:

```bash
grep -RInE "(sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9_]{20,}|github_pat_|AKIA[0-9A-Z]{16}|BEGIN (RSA|OPENSSH|EC|DSA) PRIVATE KEY|password=|token=|api[_-]?key=|apikey=)" \
  README.md package.json scripts docs skills .gitignore AGENTS.md CLAUDE.md || true
```

## 5. Git Hygiene

Do not use:

```bash
git add .
```

Stage exact files only.

Before commit:

```bash
git status --short --untracked-files=all
git diff --stat
git diff --cached --name-only
```

## 6. Pull Request Checklist

- [ ] Scope is clear.
- [ ] Only relevant files changed.
- [ ] `npm run validate` passes.
- [ ] `npm run pack:dry-run` passes.
- [ ] No secrets included.
- [ ] No unsafe security content added.
- [ ] README/docs updated if behavior changed.

## 7. Release Contributions

Release-related changes must also pass `PUBLIC_RELEASE_CHECKLIST.md`.
Publish releases only through the release workflow.
