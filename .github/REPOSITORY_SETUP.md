# Linmas Repository Setup Guide

This document lists everything that must be reconfigured when creating a new `TanKimGwan/linmas` repository from the clean public source tree.

## 1. Default Branch

- `main` — set as the default branch after first push.

## 2. Branches

- `main` — public-facing default, release-ready only.
- Create short-lived branches from `main`, open pull requests to `main`, and merge after required CI checks pass.

## 3. Branch Protection

Protect `main` with these settings:

| Setting | main |
|---|---|
| Require pull request before merging | ✅ |
| Required status checks — `verify` | ✅ |
| Block force pushes | ✅ |
| Block deletion | ✅ |

Apply via GitHub web UI (Settings → Branches → Add rule) or with `gh`:

```bash
REPO="TanKimGwan/linmas"

gh api repos/$REPO/branches/main/protection \
  --method PUT \
  --field required_status_checks='{"checks":[{"context":"verify"}],"strict":true}' \
  --field enforce_admins=true \
  --field required_pull_request_reviews='{}' \
  --field restrictions=null
```

> **Note:** Branch protection via API may require a GitHub plan that supports it. If the API returns an error, configure manually in the GitHub UI.

### Migrate an existing repository

- Keep `main` as the default branch and require pull requests and CI to protect it from direct pushes.
- Retarget open pull requests from `dev` to `main`, then remove the `dev` protection rule and delete the remote `dev` branch.
- Update required status checks if their names change. The `verify` and `validate-target` job names are preserved, so keep both wherever they are already required.

## 4. Secrets

- npm publishing uses npm trusted publishing with GitHub Actions OIDC; no long-lived npm token is required.
- `CODEX_API_KEY` is required only by the advisory live-evaluation workflow. Local Linmas users continue to authenticate through Codex.
- Set the live model as repository variable `LINMAS_EVAL_MODEL`.
- Never store secret values in the repository. Configure the CI credential and model with:

  ```bash
  gh secret set CODEX_API_KEY --repo TanKimGwan/linmas
  gh variable set LINMAS_EVAL_MODEL --repo TanKimGwan/linmas --body "<account-visible-model>"
  ```

## 5. GitHub Actions

- Workflows are included in `.github/workflows/`.
- Enable Actions in the new repo (Settings → Actions → Allow all actions).
- After the initial push, confirm `ci.yml` runs on pushes to `main` and on pull requests.
- The `verify` status check is required by branch protection — it is the job name in `ci.yml`.
- Confirm the `validate-target` check passes for a pull request to `main`.
- Use the release workflow for publishing releases.

## 6. Repo Metadata

Set via GitHub UI or:

```bash
gh repo edit TanKimGwan/linmas \
  --description "Proof-carrying defensive security reviews for AI-assisted software, with deterministic policy, portable evidence, and human review required." \
  --homepage "https://www.npmjs.com/package/linmas" \
  --add-topic "security" \
  --add-topic "defensive-security" \
  --add-topic "codex" \
  --add-topic "openai" \
  --add-topic "ai-security"
```

## 7. After Setup Checklist

- [ ] Default branch is `main`.
- [ ] `main` branch protection is configured (PR required, `verify` check, no force-push).
- [ ] npm trusted publishing is connected to the release workflow.
- [ ] `CODEX_API_KEY` secret and `LINMAS_EVAL_MODEL` variable are set for live evaluation.
- [ ] GitHub Actions are enabled.
- [ ] First CI run passes on `main`.
- [ ] Repo visibility is set correctly (public / private per maintainer decision).
