---
name: pull-request
description: Create, update, illustrate, and hand off pull requests in this repo. Use when opening a PR, pushing a branch for review, writing or revising a PR title/description, embedding a screenshot or image in a PR body, syncing a branch with main, setting a PR to auto-merge and following it to production, or whenever the user mentions "PR", "pull request", "open a PR", "update the PR", "auto-merge", or "attach a screenshot to the PR".
---

# Pull requests

The repo is `meetploy/ploy`; the base branch is `main`.

## Before opening

Run from the repository root, in this order:

```bash
pnpm format                       # always
pnpm build                        # always after finishing a feature
cd apps/ui && pnpm generate       # only if API routes changed — regenerates the OpenAPI types
pnpm test:unit                    # scope to the specs you touched
```

`pnpm generate` matters because CI runs `pnpm build && git diff --exit-code`: a stale generated client fails the build job with a dirty-tree error rather than a useful message.

Never open a PR from `main` — branch first if you are on it.

## Creating the PR

```bash
gh pr create --base main --title "<type>(<scope>): <summary>" --body "$(cat <<'EOF'
...
EOF
)"
```

- Title uses conventional-commit format and is **max 50 characters**. A bot (`.github/workflows/pr.yml`) validates and can rewrite it, but get it right yourself.
- Never write a bracketed skip marker (`[skip ci]`, `[ci skip]`, `[skip deploy]`, …) anywhere in the title or body, not even in backticks. The squash merge copies the PR body into the commit message on `main`, and GitHub Actions then skips every push workflow, so the merge never builds or deploys. Describe the marker in words instead ("the skip-ci marker").
- Always **ready-for-review**, never a draft, unless the user explicitly asks for a draft.
- Always write both a title **and** a description. If later commits change the scope, update both before handing the PR off — a stale description is worse than none.
- A good description states the problem first, then the approach, then anything a reviewer would otherwise have to reverse-engineer (non-obvious constraints, deliberate omissions, verification performed).
- End the body with:

  ```text
  🤖 Generated with [Claude Code](https://claude.com/claude-code)
  ```

## Pushing

- In Conductor workspaces SSH push fails; use the gh credential helper over HTTPS:

  ```bash
  git -c credential.helper='!gh auth git-credential' push -u origin <branch>
  ```

- `gh pr create` needs the branch on the remote first, or an explicit `--head <branch>`.
- When checking out someone else's PR or a remote branch, set upstream so plain `git pull`/`git push` work: `gh pr checkout <n>`, or `git checkout -B <branch> FETCH_HEAD && git branch --set-upstream-to=origin/<branch>`.
- Force-push only on feature branches, never on `main`. Do not `--amend` a commit that is already pushed.
- Check `git remote -v` before pushing — this repo has a second remote (`wip`) alongside `origin`. PRs go to `origin`.

## Syncing a feature branch with main

**Default to a merge commit.** `git fetch origin && git merge origin/main` — it preserves the branch's existing commits and their pushed hashes, so review comments stay anchored, CI results stay valid, and nobody working from the branch has to recover from rewritten history.

Reach for `git rebase origin/main` only when it is required or clearly better, and say why. Legitimate reasons:

- The branch is unpushed and unshared, so nothing can break.
- A maintainer asked for linear history, or the PR is being prepared for a fast-forward merge.
- The branch has accumulated noisy merge commits from repeated syncs and needs tidying before review.
- A merge would produce a tangled conflict that a rebase resolves cleanly commit-by-commit.

Not reasons to rebase: "linear history is nicer", or habit.

After a rebase, force-push with `--force-with-lease` (never plain `--force`) to update the PR — do this automatically, without pausing to confirm. If the local branch name differs from the remote PR branch, push with an explicit `local:remote` refspec.

Two conflict cases have fixed recipes:

- **`pnpm-lock.yaml`**: don't hand-resolve — run `pnpm install` and commit the result.
- **Migrations**: never hand-resolve anything under `packages/db/migrations/`. After merging `main`, run `pnpm migrations:check`; if it fails, delete your branch's migration folder and regenerate with `pnpm migrations --name <same name>` — see the `migrations` skill for the full procedure, including how to preserve adapted SQL.

## Screenshots

Include screenshots for changes to the dashboard UI (`apps/ui`) and the admin UI (`ee/`) — run the app locally, capture the new/changed state, and embed it. For a change to an existing screen, show a before/after pair; for anything with light and dark styling, include both themes.

Do **not** screenshot `apps/docs`, and do not screenshot content-only changes elsewhere (marketing copy, changelog entries, MDX prose). Prose always renders fine, so the screenshot proves nothing and costs a local server run — link the changed file instead.

Screenshots must never contain real user data, tokens, API keys, or third-party email addresses. Use locally seeded accounts and projects only.

### Embedding a screenshot in the PR body

**`meetploy/ploy` is a private repository.** Every image URL in a PR body is fetched by the reviewer's browser, so it has to be one GitHub serves to a logged-in member — and the asset it points at has to stay reachable.

GitHub's drag-and-drop uploader (`user-images.githubusercontent.com`) is browser-session-only and unreachable with an API token, so it cannot be used here. Do **not** commit the image into the PR branch either — that adds a binary to the diff.

Instead push the image as an orphan commit on an `assets/pr-<n>` branch and reference it **by commit SHA**:

```bash
BLOB=$(git hash-object -w shot.png)
TREE=$(printf '100644 blob %s\tshot.png\n' "$BLOB" | git mktree)
COMMIT=$(git commit-tree "$TREE" -m "chore: screenshot asset for PR #<n> [skip deploy]")

# Use the literal SHA here — "$COMMIT:refs/heads/..." mangles the refspec in zsh.
git -c credential.helper='!gh auth git-credential' \
  push origin <COMMIT>:refs/heads/assets/pr-<n>
```

Then put this in the PR body — note the `github.com/<repo>/raw/` form:

```markdown
<img width="1440" alt="<what it shows>" src="https://github.com/meetploy/ploy/raw/<COMMIT>/shot.png" />
```

Why it is shaped this way:

- The plumbing (`hash-object` / `mktree` / `commit-tree`) builds the commit without ever touching the working tree or switching branches, so it is safe to run mid-task on a dirty tree.
- **Use `github.com/meetploy/ploy/raw/<COMMIT>/…`, never `raw.githubusercontent.com/…`.** Because the repo is private, `raw.githubusercontent.com` only serves files with a short-lived `?token=` and returns `404` to a plain `<img>` request — the image renders broken for every reviewer. The `github.com/…/raw/…` URL is authorized with the viewer's GitHub session and redirects to a freshly tokenized raw URL.
- **Keep the `assets/pr-<n>` branch until the PR is merged or closed.** In a private repo an orphan commit that no ref points at is not served, so deleting the branch right after pushing breaks every image in the PR immediately.
- **Pin the URL to the commit SHA, never the branch name**, so a later push to the assets branch can't change what an already-reviewed PR shows.
- Verify with the API — an anonymous `curl` of the image URL always `404`s on a private repo and proves nothing:

  ```bash
  gh api "repos/meetploy/ploy/contents/shot.png?ref=<COMMIT>" --jq .size   # size on success
  ```

- Keep `[skip deploy]` in the commit message. Ploy deploys every pushed branch, and an `assets/*` commit holds only images, so without the marker it shows up as a failed deployment.
- Clean up after yourself: once the PR has merged (or been closed), delete the assets branch — a stray `assets/*` branch left on the remote is litter.

  ```bash
  git -c credential.helper='!gh auth git-credential' push origin --delete assets/pr-<n>
  ```

To capture the screenshot, drive the local dashboard with Playwright MCP (it can only write under the repo's `.playwright-mcp/`, which is gitignored) — see the `knowledge-base` skill for the viewport/dev-chrome recipe.

## Auto-merge means ship it

When the user asks to set a PR to auto-merge, enable it (`gh pr merge <n> --auto --squash`) and own the PR until it runs in production. Merging is not the end of the task.

1. **Checks.** Watch the required checks with a background job (`gh pr checks <n> --watch`), not by polling in the conversation. On a failing check or a merge conflict, push a fix to the PR branch and keep watching. Never bypass checks.
2. **Merge.** With the merge queue on, auto-merge puts the PR into the queue, where `e2e` and the image tests run; a failure there takes it out again. Confirm the PR merged and note the merge commit: `gh pr view <n> --json mergeCommit --jq .mergeCommit.oid`. The image tag is `v0.0.0-<first 7 chars of that SHA>`.
3. **Images.** The `release-images` workflow on `main` builds every image for the merge commit. Its last job, `images / trigger-infra-update`, starts `update-image.yml` in `polarlightsllc/infra`. Watch it with `gh run list --commit <sha>` and `gh run watch <id> --exit-status`. Its first job, `decide`, compares the merge with the last released commit and with every run that is unfinished or ended later, and says in its log whether to build. If nothing but tests or documentation differs (the list is in `.github/image-paths.mts`), the run ends there and the change goes live with the next code release. If a newer push is on its way, follow that run instead. After a failed build nothing is lost: the next push builds everything that was not released yet, whatever it changes. "Re-run all jobs" always builds.
4. **Infra bump.** `update-image` opens an auto-merging PR in `polarlightsllc/infra` titled `chore: <short sha> — <commit title>`. Find it with `gh pr list --repo polarlightsllc/infra --state all --search <short sha>` and confirm it merged. A later image bump also ships the commit, because it contains it.
5. **Deploy.** The merged infra PR triggers the `deploy` workflow on the infra `main` branch (`tf` and `k8s` jobs). Find it with `gh run list --repo polarlightsllc/infra --workflow deploy --event push` and watch it to success.
6. **Rollout.** Check with `kubectl` (context `gke_polar-lights-llc_us-central1_infra--us-central1`, namespace `default`) that every `ploy-*` Deployment and StatefulSet runs the new tag and has finished rolling out:

   ```bash
   kubectl get deploy,sts -n default -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.spec.template.spec.containers[*].image}{"\n"}{end}' | grep meetploy/ploy
   kubectl rollout status deploy/ploy-api -n default --timeout=10m   # repeat per workload
   ```

   `ploy-ui` and `ploy-docs` run at zero replicas, and `ploy-builder` scales with its HPA. A builder pod stuck in `ContainerCreating` while it is scheduled is a scale-up, not a failed rollout.

7. **Report.** Once every workload is on the new tag and rolled out, tell the user it is live.

If the infra bump or the deploy fails for a reason that has nothing to do with the change, report it. Do not change shared infrastructure to get past it.

## CI

Every PR runs `.github/workflows/ci.yml`: one job for build, generated-output check, lint and stack smoke test, one for unit tests and one for the migration conflict check. `.github/workflows/e2e.yml` (4 shards) and the Docker image tests run in the merge queue, and report as skipped on the PR; until the repository variable `MERGE_QUEUE` is `true` they run on the PR too. To test a branch early, run `gh workflow run e2e.yml --ref <branch>`. The label `autofix` starts the formatter and generators on a PR. `docs/ci.md` has the details, the hotfix path and the rules for required checks.

Local e2e runs dirty `examples/*/package.json`, `examples/*/wrangler.json`, and `pnpm-lock.yaml` via the build-worker step. Never commit those diffs — `git restore` them before pushing.
