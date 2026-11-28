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
| Required status checks — `verify`, `verify-windows`, and `validate-target` | ✅ |
| Block force pushes | ✅ |
| Block deletion | ✅ |

Apply via GitHub web UI (Settings → Branches → Add rule) or with `gh`:

```bash
REPO="TanKimGwan/linmas"

gh api "repos/$REPO/branches/main/protection" --method PUT --input - <<'JSON'
{
  "required_status_checks": {
    "checks": [{"context":"verify"}, {"context":"verify-windows"}, {"context":"validate-target"}],
    "strict": true
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {},
  "restrictions": null
}
JSON
```

> **Note:** Branch protection via API may require a GitHub plan that supports it. If the API returns an error, configure manually in the GitHub UI.

### Migrate an existing repository

- Keep `main` as the default branch and require pull requests and CI to protect it from direct pushes.
- Retarget open pull requests from `dev` to `main`, then remove the `dev` protection rule and delete the remote `dev` branch.
- Update required status checks if their names change. Require `verify`, `verify-windows`, and `validate-target` on `main`.

## 4. Secrets

- Enable secret scanning with push protection and enable Dependabot security updates in the repository settings.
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
- Third-party actions are pinned to full commit SHAs with version comments. Dependabot opens pull requests to keep those pins current.
- After the initial push, confirm `ci.yml` runs on pushes to `main` and on pull requests.
- Confirm the `verify` and `verify-windows` jobs in `ci.yml` and the `validate-target` job in `pr-target-guard.yml` pass for a pull request to `main`.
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
- [ ] `main` branch protection requires a PR and the `verify`, `verify-windows`, and `validate-target` checks, and blocks force pushes.
- [ ] Secret scanning with push protection and Dependabot security updates are enabled.
- [ ] npm trusted publishing is connected to the release workflow.
- [ ] `CODEX_API_KEY` secret and `LINMAS_EVAL_MODEL` variable are set for live evaluation.
- [ ] GitHub Actions are enabled.
- [ ] First CI run passes on `main`.
- [ ] Repo visibility is set correctly (public / private per maintainer decision).
